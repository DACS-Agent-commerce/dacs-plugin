// How a purchase start ends without sending its CREATE: seller refusals, declined pages, closed pages, page timeouts, and issued or unknown
// anchor states that keep both reserved stages held.
import assert from 'node:assert/strict';
import test from 'node:test';
import { anchorPages, assertHeld, assertUnsent, atDispatch, BOTH, coded, finished, NOTHING, REFUSAL, runStart, sentOf } from '../helpers/start-checks.mjs';

const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };
/** The seller does not take up the first request, so the start ends right after its reservation. */
const refuseBegin = world => { world.seller.refuse('begin', REFUSAL); };
const PAID = world => world.names('guard.recordPreparedWrite', 'guard.claimPreparedWrite', 'bridgeWallet');

test('a seller refusal at begin accept or a declined anchor page ends Start with nothing sent and closes Approval 1, and frees both reserved stages when no CREATE was asked for', async t => {
  const ENDS = ['service.cancel', 'service.retireUnsentAgreementPlan', 'guard.closeBinding', 'lane.releaseUnsentStart'], endsOf = world => world.names(...ENDS);
  await each(t, {
    async 'a seller refusal'(t) {
      const run = await runStart(t, { before: refuseBegin });
      assertUnsent(run, 'context_generated_at', { attempted: false });
      assert.deepEqual([endsOf(run.world), Object.hasOwn(run.operation.state.protocol, 'walletAnchor')], [['service.cancel', 'guard.closeBinding', 'lane.releaseUnsentStart'], false]);
      const [[, closed]] = run.world.argsOf('guard.closeBinding'), [[, freed]] = run.world.argsOf('lane.releaseUnsentStart');
      assert.deepEqual([closed, freed], [{ purchaseId: run.id, approval: 1 }, { purchaseId: run.id, operationId: run.id, bindingClosedRevision: run.saved.approval1.closedRevision }]);
    },
    async 'a seller refusal of a purchase whose anchor intent is saved as null'(t) {
      const run = await runStart(t, { before(world) { refuseBegin(world); world.on('service.cancel', run => { world.changeSaved(protocol => { protocol.walletAnchor = null; }); return run(); }); } });
      assertUnsent(run, 'context_generated_at', { attempted: false });
      assert.equal(run.operation.state.protocol.walletAnchor, null);
    },
    async 'a declined page'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny' });
      assertUnsent(run, 'approval_declined');
      assert.deepEqual(endsOf(run.world), ENDS);
      assert.match(run.view.message, /declined.*not sent.*Nothing was paid/s);
      // The wallet's plan is gone, so another purchase of this wallet reaches its own page.
      const next = await finished(run.world, await run.world.buy('another-report'));
      assert.deepEqual([next.view?.outcome.code, anchorPages(run.world).length], ['approval_declined', 2]);
    },
    async 'a declined page, and the plan cannot be retired'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('service.retireUnsentAgreementPlan', () => { throw coded('agreement_plan_busy'); }); } });
      assert.deepEqual([run.view?.outcome.code, run.view?.diagnostics.plan, endsOf(run.world), run.saved.approval1.closed], ['approval_declined', 'agreement_plan_busy', ENDS, true]);
    },
    async 'another caller cancels the purchase before its page opens'(t) {
      const run = await runStart(t, { before(world) {
        let asks = 0;
        world.on('anchorPermit.obtainPaidWritePermit', async run => { if (++asks === 1) await world.service.cancel({ accountId: world.accountId, operationId: world.newest().id }); return run(); });
      } });
      assert.deepEqual([run.operation.status, anchorPages(run.world).length, sentOf(run.effects), run.saved.approval1.closed], ['cancelled', 0, NOTHING, true]);
      assert.deepEqual(endsOf(run.world), ENDS);
      assert.equal(run.world.history(run.id).filter(type => type === 'protocol_wallet_anchor_not_issued').length, 1);
    },
  });
});

test('an anchor page that ends because the client left or the page closed changes nothing', async t => {
  for (const [name, end] of [['the client left', (world, page) => page.handle.cancel()], ['the page closed', world => { world.closePages(); }]]) await t.test(name, async t => {
    const run = await runStart(t, { onAnchor(world, page) { end(world, page); return 'leave'; } });
    assertHeld(run, { code: 'buyer_operation_refused', writeState: null });
    assert.deepEqual([run.view.outcome.class, run.operation.status, PAID(run.world), sentOf(run.effects)], ['unknown', 'agreement_pending', ['bridgeWallet.preparePaidWrite'], NOTHING]);
    assert.match(run.view.message, /not sent/);
  });
});

test('an anchor page that times out exactly at the purchase deadline ends the Start as expired and closes Approval 1 in the same call', async t => {
  /** Open the page one minute before the purchase ends, and let time pass until `early` ms before that end. */
  const timeOut = (t, early, before = () => {}) => runStart(t, { before(world) {
    before(world);
    const left = () => Date.parse(world.newest().expiresAt) - world.clock.now();
    world.on('bridgeWallet.preparePaidWrite', run => { world.advance(left() - 60_000); return run(); });
    world.passUntil = ms => world.advance(left() - ms);
  }, onAnchor(world) { world.passUntil(early); return 'leave'; } });
  await each(t, {
    async 'at the deadline'(t) {
      const run = await timeOut(t, 0), { world, id } = run;
      assertUnsent(run, 'approval_expired', { status: 'expired' });
      assert.deepEqual([world.pages.at(-1).expiresAt, world.history(id).includes('expired')], [Date.parse(run.operation.expiresAt), true]);
    },
    async 'the cancel fails for another reason'(t) {
      const run = await timeOut(t, 0, world => world.on('service.cancel', async () => { throw coded('store_busy'); }));
      assert.deepEqual([run.world.count('guard.closeBinding'), run.world.count('lane.releaseUnsentStart'), run.saved.held, run.saved.approval1.closed === true], [0, 0, BOTH, false]);
    },
    async 'the cancel is refused over a purchase that goes on'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('service.cancel', async () => { throw coded('invalid_state'); }); } });
      assert.deepEqual([run.operation.status, run.world.count('guard.closeBinding'), run.world.count('lane.releaseUnsentStart'), run.saved.held], ['agreement_pending', 0, 0, BOTH]);
      assert.equal(run.view.outcome.class, 'unknown');
    },
  });
  await t.test('a page that ends before the purchase does', async t => {
    // A page lives five minutes at most, and the purchase longer.
    const run = await runStart(t, { onAnchor(world) { world.advance(300_001); return 'leave'; } });
    assertUnsent(run, 'approval_expired');
  });
});

test('a Start whose anchor CREATE was issued or may have been keeps both reserved stages held', async t => {
  await each(t, {
    async 'issued, and the wallet never asked'(t) {
      const run = await runStart(t, { before(world) { atDispatch(world, () => { throw coded('approval_declined'); }); } });
      assertHeld(run);
      assert.equal(run.operation.state.protocol.walletAnchor.jobId, run.operation.terms.protocol.jobId);
    },
    async 'not known, because the slot cannot be read'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('journal.approvalView', () => { throw coded('purchase_journal_commit_uncertain'); }); } });
      assertHeld(run, { writeState: null });
    },
  });
});
