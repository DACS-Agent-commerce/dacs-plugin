// How a purchase start ends on a seller refusal or declined anchor page, and issued or unknown anchor states that keep both stages held.
import assert from 'node:assert/strict';
import test from 'node:test';
import { OUTWARD_REFUSALS } from '../../src/seller-output.mjs';
import { anchorPages, assertHeld, assertSaysKept, assertUnsent, atDispatch, BOTH, coded, finished, NOTHING, REFUSAL, refuseRelease, runStart, sentOf } from '../helpers/start-checks.mjs';

const { OperationError, SellerTlsUnusableError } = await import('@kynesyslabs/dacs-client');

const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };
/** The seller does not take up the first request, so the start ends right after its reservation. */
const refuseBegin = world => { world.seller.refuse('begin', REFUSAL); };

test('a seller refusal at begin accept or a declined anchor page ends Start, closes Approval 1 and releases both reserved stages with nothing sent', async t => {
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
      // The plan that stays in the wallet says nothing about the amounts. The client's own record does.
      assert.deepEqual([run.view.diagnostics.reservation, run.saved.held], ['released', []]);
    },
    async 'a declined page, and the lane refuses the release'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before: refuseRelease });
      assertUnsent(run, 'approval_declined', { isKept: true });
      assert.deepEqual(endsOf(run.world), ENDS);
    },
    async 'another caller cancels the purchase before its page opens'(t) {
      const run = await runStart(t, { before(world) {
        let asks = 0;
        world.on('anchorPermit.obtainPaidWritePermit', async run => { if (++asks === 1) await world.service.cancel({ accountId: world.accountId, operationId: world.newest().id }); return run(); });
      } });
      assert.deepEqual([run.operation.status, anchorPages(run.world).length, sentOf(run.effects), run.saved.approval1.closed], ['cancelled', 0, NOTHING, true]);
      assert.deepEqual(endsOf(run.world), ENDS);
      assert.equal(run.world.history(run.id).filter(type => type === 'protocol_wallet_anchor_not_issued').length, 1);
      assert.deepEqual([run.view.diagnostics.reservation, run.saved.held], ['released', []]);
      assert.doesNotMatch(run.view.message ?? '', /still counts/);
    },
    async 'yes on the CREATE page at the last moment when the client saves expiry before the claim'(t) {
      const run = await runStart(t, {
        before(world) {
          const left = () => Date.parse(world.newest().expiresAt) - world.clock.now();
          world.on('bridgeWallet.preparePaidWrite', run => { world.advance(left() - 60_000); return run(); });
          world.on('guard.recordPreparedWrite', async run => {
            const res = await run();
            world.advance(60_001);
            return res;
          });
        },
        onAnchor: () => 'approve',
      });
      assert.deepEqual([run.operation.status, sentOf(run.effects), run.saved.approval1.closed], ['expired', NOTHING, true]);
      assert.deepEqual([run.view.diagnostics.reservation, run.saved.held], ['released', []]);
      assert.doesNotMatch(run.view.message ?? '', /still counts/);
    },
  });
});

test('a step that fails while it closes says that the amount is kept, and only when it is', async t => {
  await each(t, {
    async 'both stages stay reserved'(t) {
      const run = await runStart(t, { before(world) { world.on('guard.beginStep', run => { const step = run(); return { ...step, end() { step.end(); throw coded('step_close_failed'); } }; }); } });
      assert.deepEqual([run.answer.code, run.view?.outcome.class, run.saved.held], [null, 'unknown', BOTH], run.answer.message);
      assertSaysKept(run.view);
    },
    async 'both stages were freed before the failure'(t) {
      const run = await runStart(t, { before(world) { refuseBegin(world); world.on('journal.withLock', async run => { const result = await run(); if (world.count('lane.releaseUnsentStart')) throw coded('lock_close_failed'); return result; }); } });
      assert.deepEqual([run.answer.code, run.saved.held], [null, []], run.answer.message);
      assert.doesNotMatch(run.view.message ?? '', /still counts/);
    },
  });
});

test('a purchase whose records do not match is shown as held at each end of its Start, and both reserved stages stay held', async t => {
  const unmatched = world => world.on('reconciliation.heldStep', () => 'unmatched-reservation');
  const assertHold = ({ answer, view, id, saved }) => {
    assert.deepEqual([answer.code, view?.outcome, view?.next, view?.message], [null, { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null }, 'none', OUTWARD_REFUSALS.purchase_held_unmatched], answer.message);
    assert.deepEqual([view.purchaseId, saved.held], [id, BOTH]);
  };
  await each(t, {
    async 'a declined page, with both amounts kept'(t) {
      // The lane frees nothing while the journal and the ledger do not match.
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { unmatched(world); refuseRelease(world); } });
      assertHold(run);
      assert.deepEqual([run.view.diagnostics, sentOf(run.effects)], [{ ended: true, plan: 'retired', reservation: 'purchase_release_unproven' }, NOTHING]);
    },
    async 'a seller refusal, which ends and frees nothing here'(t) {
      const run = await runStart(t, { before(world) { refuseBegin(world); unmatched(world); } });
      assertHold(run);
      assert.deepEqual([run.world.count('service.cancel'), run.world.count('guard.closeBinding'), run.world.count('lane.releaseUnsentStart'), run.saved.approval1.closed === true, sentOf(run.effects)], [0, 0, 0, false, NOTHING]);
    },
    async 'a CREATE that was issued'(t) {
      const run = await runStart(t, { before(world) { unmatched(world); atDispatch(world, () => { throw coded('approval_declined'); }); } });
      assertHold(run);
      assert.equal(run.saved.writeState, 'issued');
    },
    async 'a step that fails while it closes'(t) {
      const run = await runStart(t, { before(world) { unmatched(world); world.on('guard.beginStep', run => { const step = run(); return { ...step, end() { step.end(); throw coded('step_close_failed'); } }; }); } });
      assertHold(run);
    },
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

test('an open Start whose first contact fails keeps both holds and answers retry resume and next resume, while an ended Start answers explicit-new', async t => {
  const answer = (answerClass, code = 'seller_not_ready') => Object.assign(new OperationError(code, code), { answerClass });
  const assertOpenHold = async (run, expectedOutcome, { stopped = false, diagnostics } = {}) => {
    const { world, id, view, saved } = run;
    assert.deepEqual([run.answer.code, view?.status, view?.outcome, view?.next], [null, 'agreement_pending', expectedOutcome, 'resume']);
    assert.deepEqual(view?.diagnostics, diagnostics);
    assert.deepEqual([saved.held, saved.approval1?.closed === true, saved.entry, saved.record], [BOTH, false, null, null]);
    assert.deepEqual([world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], [0, 0]);
    if (stopped) {
      assert.equal((await world.buy()).code, 'writes_stopped');
      world.stop(null);
    }
    const repeat = await world.buy();
    assert.deepEqual([repeat.code, repeat.value?.purchaseId, repeat.value?.status, repeat.value?.outcome.retry, repeat.value?.next, world.newest().id],
      [null, id, 'agreement_pending', 'resume', 'resume', id]);
    assert.deepEqual((await world.saved(id)).held, BOTH);
  };
  await each(t, {
    async 'not-sent on first contact'(t) {
      const run = await runStart(t, { before(world) { world.on('service.agreementBeginAccept', async () => { throw new SellerTlsUnusableError('private'); }); } });
      await assertOpenHold(run, { class: 'not-started', code: 'seller_tls_unusable', cause: 'tls', retry: 'resume', transportInvoked: false });
      assert.equal(run.world.count('service.cancel'), 0);
    },
    async 'not-started on first contact'(t) {
      const run = await runStart(t, { before(world) { world.on('service.agreementBeginAccept', async () => { throw answer('not-started'); }); } });
      await assertOpenHold(run, { class: 'not-started', code: 'seller_not_ready', retry: 'resume', transportInvoked: true });
      assert.equal(run.world.count('service.cancel'), 0);
    },
    async 'failed-bootstrap with a stop file'(t) {
      const run = await runStart(t, { before(world) {
        world.on('service.agreementBeginAccept', async () => { world.stop('kill'); throw answer('failed-bootstrap'); });
      } });
      await assertOpenHold(run, { class: 'refused', code: 'seller_not_ready', retry: 'resume', transportInvoked: true }, { stopped: true });
      assert.equal(run.world.count('service.cancel'), 0);
    },
    async 'ending the Start fails'(t) {
      const run = await runStart(t, { before(world) {
        world.on('service.agreementBeginAccept', async () => { throw answer('failed-bootstrap'); });
        world.on('service.cancel', async () => { throw coded('cancel_failed'); });
      } });
      await assertOpenHold(run, { class: 'unknown', code: 'seller_not_ready', retry: 'resume', transportInvoked: null },
        { diagnostics: { ended: false, plan: 'none', reservation: 'cancel_failed' } });
      assert.equal(run.world.count('service.cancel'), 1);
    },
    async 'ended failed-bootstrap still answers explicit-new'(t) {
      const run = await runStart(t, { before(world) { world.on('service.agreementBeginAccept', async () => { throw answer('failed-bootstrap'); }); } });
      assertUnsent(run, 'seller_not_ready', { attempted: false });
      assert.deepEqual(run.view.outcome, { class: 'refused', code: 'seller_not_ready', retry: 'explicit-new', transportInvoked: true });
    },
  });
});
