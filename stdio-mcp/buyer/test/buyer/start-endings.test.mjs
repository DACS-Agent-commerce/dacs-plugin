// How a purchase start ends on a seller refusal or declined anchor page, and issued or unknown anchor states that keep both stages held.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { OUTWARD_REFUSALS } from '../../src/seller-output.mjs';
import { anchorPages, assertHeld, assertReleased, assertSaysKept, assertUnsent, atDispatch, BOTH, coded, finished, NOTHING, ONE_CREATE, REFUSAL, refuseRelease, runStart, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';

const { OperationError, SellerTlsUnusableError } = await import('@kynesyslabs/dacs-client'), { createStartResume } = await import('../../src/start-resume.mjs');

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

test('the answer of an ended Start names a kept amount by what the ledger still has reserved', async t => {
  const LOST = 'journal_io_error', loseLastSave = world => world.on('lane.releaseUnsentStart', async run => { await run(); throw coded(LOST); });
  const cancelEarly = world => { let asks = 0; world.on('anchorPermit.obtainPaidWritePermit', async run => { if (++asks === 1) await world.service.cancel({ accountId: world.accountId, operationId: world.newest().id }); return run(); }); };
  await each(t, {
    async 'a declined page: both stages are free and the last save of the release is lost'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before: loseLastSave });
      assert.deepEqual([run.view.outcome.code, run.view.diagnostics.reservation, run.saved.held], ['approval_declined', LOST, []]);
      assert.doesNotMatch(run.view.message, /still counts/);
    },
    async 'a purchase that another caller cancelled: both stages are free and the last save of the release is lost'(t) {
      const run = await runStart(t, { before(world) { cancelEarly(world); loseLastSave(world); } });
      assert.deepEqual([run.operation.status, run.view.diagnostics.reservation, run.saved.held], ['cancelled', LOST, []]);
      assert.doesNotMatch(run.view.message ?? '', /still counts/);
    },
    async 'a declined page: only the first stage is free'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before({ ledger }) {
        const { settle } = ledger;
        let settles = 0;
        ledger.settle = (...given) => { if (++settles === 2) throw coded(LOST); return settle.apply(ledger, given); };
      } });
      assert.deepEqual([run.view.outcome.code, run.saved.held], ['approval_declined', ['payment']]);
      assertSaysKept(run.view);
    },
    async 'a declined page: the ledger cannot be read after the release'(t) {
      let world = null;
      const ports = ({ ledger }) => ({ ledger: { checkPurchase: (...given) => ledger.checkPurchase(...given), keyedAll() { if (world?.count('lane.releaseUnsentStart')) throw coded('ledger_unreadable'); return ledger.keyedAll(); } } });
      const run = await runStart(t, { ports, onAnchor: () => 'deny', before(given) { world = given; } });
      assert.deepEqual([run.view.outcome.code, run.view.diagnostics.reservation, run.saved.held], ['approval_declined', 'released', []]);
      assertSaysKept(run.view);
      assert.doesNotMatch(JSON.stringify(run.view), /ledger_unreadable/);
    },
  });
});

test('an order record that may be out names the kept amount, also when the spending ledger cannot be read afterwards', async t => {
  const hidden = { program: { success: false }, getTransactionStatus: { state: 'unknown' }, searchStoragePrograms: [], getTxByHash: null };
  for (const isReadable of [true, false]) {
    await t.test(isReadable ? 'the ledger can be read' : 'the ledger cannot be read', async t => {
      let world = null, reads = 0;
      const ports = ({ ledger }) => ({ ledger: {
        checkPurchase: (...given) => ledger.checkPurchase(...given),
        keyedAll() {
          if (!world?.node.included.length) return ledger.keyedAll();
          reads++;
          if (!isReadable) throw coded('ledger_unreadable');
          return ledger.keyedAll();
        },
      } });
      const run = await runStart(t, { ports, before(given) {
        world = given;
        world.node.mode = 'lost';
        world.node.changeRead = (name, answer) => name in hidden ? hidden[name] : answer;
        world.on('guard.beginStep', run => { const step = run(); return { ...step, end() { step.end(); throw coded('step_close_failed'); } }; });
      } });
      assertHeld(run);
      assert.deepEqual([sentOf(run.effects), world.node.included.length, reads], [ONE_CREATE, 1, 1]);
      assert.doesNotMatch(JSON.stringify(run.view), /ledger_unreadable/);
    });
  }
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
    async 'a CREATE that was claimed and never sent'(t) {
      const run = await runStart(t, { before(world) { unmatched(world); atDispatch(world, () => { throw coded('approval_declined'); }); } });
      assertHold(run);
      assert.equal(run.saved.writeState, 'unsent');
    },
    async 'a step that fails while it closes'(t) {
      const run = await runStart(t, { before(world) { unmatched(world); world.on('guard.beginStep', run => { const step = run(); return { ...step, end() { step.end(); throw coded('step_close_failed'); } }; }); } });
      assertHold(run);
    },
  });
});

const CLOSED = 'keystore_unlock_failed', closedWallet = (code = CLOSED) => () => { throw new OperationError(code, code); };
/** Nothing of a wallet or a seller was touched, and the person saw the first page only. */
const assertOnlyApproved = ({ world, effects }) => assert.deepEqual([effects.messages, effects.sellerRequests, sentOf(effects), world.pages.length], [0, 0, NOTHING, 1]);
/** The Start that sent nothing stays as it is: the view has no next step and names the kept amount. */
function assertWaits(run, code, counts) {
  assert.deepEqual([run.answer.code, run.view?.outcome.code, run.view?.outcome.retry, run.view?.next, run.saved.held], [null, code, 'none', 'none', BOTH], run.answer.message);
  assertSaysKept(run.view);
  assertOnlyApproved(run);
  assert.deepEqual(['service.cancel', 'guard.closeBinding', 'lane.releaseUnsentStart'].map(run.world.count), counts);
}

test('a wallet that does not open after the first approval ends the Start and frees both reserved stages', async t => {
  const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet()); } }), { world, view, id, saved } = run;
  assertUnsent(run, CLOSED, { attempted: false });
  assertOnlyApproved(run);
  assert.deepEqual([view.purchaseId, view.outcome.retry, view.outcome.transportInvoked, world.count('adapter.walletFor')], [id, 'explicit-new', false, 1]);
  assert.ok(saved.debits.length === 2 && saved.debits.every(row => row.released && row.settlements.length === 1));
  assert.deepEqual(world.names('service.cancel', 'guard.closeBinding', 'lane.releaseUnsentStart'), ['service.cancel', 'guard.closeBinding', 'lane.releaseUnsentStart']);

  await t.test('the same buy again shows the ended purchase, and a new purchase starts', async () => {
    const again = await world.buy();
    assert.deepEqual([again.value?.purchaseId, again.value?.outcome.code, again.value?.status, again.value?.next], [id, 'cancelled_unpaid', 'cancelled', 'none'], again.message);
    assert.doesNotMatch(again.value.message, /still counts/);
    assert.deepEqual([world.pages.length, world.count('adapter.walletFor'), world.count('lane.releaseUnsentStart')], [1, 1, 1], 'nobody is asked and nothing is freed again');
    world.on('adapter.walletFor', null);
    const next = await finished(world, await world.buy(undefined, { newPurchase: true }));
    assert.deepEqual([next.view?.status, next.id === id, next.saved.held], ['awaiting_approval', false, BOTH], next.answer.message);
  });
});

test('a wallet that does not open keeps both reserved stages when the Start may not be ended, and the view says so', async t => {
  await each(t, {
    async 'a stop while the wallet opens'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', run => { world.stop('kill'); return run(); }); } });
      assertWaits(run, 'writes_stopped', [0, 0, 0]);
      assert.deepEqual([run.operation.status, run.saved.approval1.closed === true], ['agreement_pending', false]);
    },
    async 'a stop while the wallet fails for another reason'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', () => { world.stop('kill'); return closedWallet()(); }); } });
      assertWaits(run, CLOSED, [0, 0, 0]);
      assert.deepEqual([run.operation.status, run.saved.approval1.closed === true], ['agreement_pending', false]);
    },
    async 'a stop that is over when the step ends'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet('writes_stopped')); } });
      assertWaits(run, 'writes_stopped', [0, 0, 0]);
    },
    async 'a failure without a code'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', () => { throw new Error('private words'); }); } });
      assertWaits(run, 'buyer_operation_refused', [0, 0, 0]);
      assert.ok(!JSON.stringify(run.view).includes('private words'));
    },
    async 'the first proof fails'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet()); world.on('journal.approvalView', (run, owner) => { const view = run(owner); return { ...view, useIntents: { [world.newest().id]: { '1:anchor-create': { writeState: 'issued' } } } }; }); } });
      assertWaits(run, CLOSED, [0, 0, 0]);
      assert.equal(run.view.diagnostics.reservation, 'purchase_release_unproven');
    },
    async 'the second proof fails'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet()); world.on('journal.approvalView', (run, owner) => { const view = run(owner); return world.count('service.cancel') ? { ...view, useIntents: { [world.newest().id]: { '1:anchor-create': { writeState: 'issued' } } } } : view; }); } });
      assertWaits(run, 'cancelled_unpaid', [1, 0, 0]);
      assert.equal(run.view.diagnostics.reservation, 'purchase_release_unproven');
    },
    async 'the cancel is not saved'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet()); world.on('service.cancel', () => { throw coded('store_busy'); }); } });
      assertWaits(run, CLOSED, [1, 0, 0]);
      assert.equal(run.operation.status, 'agreement_pending');
    },
    async 'the close of Approval 1 is not saved'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet()); world.on('guard.closeBinding', () => { throw coded('purchase_journal_commit_uncertain'); }); } });
      assertWaits(run, 'cancelled_unpaid', [1, 1, 0]);
    },
    async 'the step fails while it closes'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet()); world.on('guard.beginStep', run => { const step = run(); return { ...step, end() { step.end(); throw coded('step_close_failed'); } }; }); } });
      assertWaits(run, CLOSED, [0, 0, 0]);
    },
    async 'the records do not match'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet()); world.on('reconciliation.heldStep', () => 'unmatched-reservation'); } });
      assert.deepEqual([run.view?.outcome.code, run.view?.next, run.view?.message, run.saved.held, run.world.count('service.cancel')], ['purchase_held_unmatched', 'none', OUTWARD_REFUSALS.purchase_held_unmatched, BOTH, 0], run.answer.message);
    },
    async 'the release is not saved'(t) {
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', closedWallet()); world.on('lane.releaseUnsentStart', () => { throw coded('purchase_journal_commit_uncertain'); }); } });
      assert.deepEqual([run.view?.outcome.code, run.view?.next, run.view?.diagnostics.reservation, run.operation.status, run.saved.held], [CLOSED, 'none', 'purchase_journal_commit_uncertain', 'cancelled', BOTH], run.answer.message);
      assertSaysKept(run.view);
      // The saved purchase is over, and its amount is not free yet.
      const again = await run.world.buy();
      assert.deepEqual([again.value?.outcome.code, again.value?.next], ['cancelled_unpaid', 'none'], again.message);
      assertSaysKept(again.value);
    },
  });
});

test('a process that ends between the cancel and the release frees both stages once when the ending is repeated', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-endings-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { signal, log } = await startChild(t, { home, walletCode: CLOSED, killAt: { name: 'lane.releaseUnsentStart', when: 'before' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  rmSync(join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith('.purchase-lock'))));

  const world = await createStartWorld(t, { home, startAt: START + HOUR / 60, realReconciliation: true }), { id, status } = world.newest(), before = await world.saved(id);
  // The start frees the order record of a cancelled purchase by its own proof. The payment stays reserved until the ending is repeated.
  assert.deepEqual([status, before.approval1.closed, before.held], ['cancelled', true, ['payment']]);
  const shown = await world.buy();
  assert.deepEqual([shown.value?.purchaseId, shown.value?.outcome.code, shown.value?.next], [id, 'cancelled_unpaid', 'none'], shown.message);
  assertSaysKept(shown.value);

  const finish = createStartResume(lastStartResumeParts()), scope = { purchaseId: id, operationId: id, stage: 'cleanup' };
  world.advance(HOUR);
  for (const time of ['once', 'again']) {
    const ended = await finish(scope), { held, debits } = await world.saved(id);
    assert.deepEqual([ended.diagnostics.reservation, held, debits.map(row => row.settlements.length)], ['released', [], [1, 1]], time);
  }
  const last = await world.buy();
  assert.deepEqual([last.value?.outcome.code, last.value?.next], ['cancelled_unpaid', 'none'], last.message);
  assert.doesNotMatch(last.value.message, /still counts/);
  assertOnlyApproved({ world: { pages: [null] }, effects: world.effects() });
});

test('a Start whose anchor CREATE was claimed keeps both reserved stages held, and ends once its first request can never start', async t => {
  await each(t, {
    async 'claimed, and the wallet never asked'(t) {
      const run = await runStart(t, { before(world) { atDispatch(world, () => { throw coded('approval_declined'); }); } });
      assertReleased(run, { code: 'buyer_operation_refused' });
      assert.equal(run.operation.state.protocol.walletAnchor, null);
    },
    async 'issued, because its first request failed'(t) {
      const run = await runStart(t, { before(world) { world.node.onCall = ({ extra }) => { if (extra === 'broadcastTx') throw new TypeError('fetch failed'); }; } });
      assertHeld(run);
      assert.equal(run.operation.state.protocol.walletAnchor.jobId, run.operation.terms.protocol.jobId);
    },
    async 'not known, because the slot cannot be read'(t) {
      const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('journal.approvalView', () => { throw coded('purchase_journal_commit_uncertain'); }); } });
      assertHeld(run, { writeState: null });
    },
  });
});

test('an open Start whose first contact fails keeps both holds and offers nothing, while an ended Start answers explicit-new', async t => {
  const answer = (answerClass, code = 'seller_not_ready') => Object.assign(new OperationError(code, code), { answerClass });
  const assertOpenHold = async (run, expectedOutcome, { stopped = false, diagnostics } = {}) => {
    const { world, id, view, saved } = run;
    assert.deepEqual([run.answer.code, view?.status, view?.outcome, view?.next], [null, 'agreement_pending', expectedOutcome, 'none']);
    assert.deepEqual(view?.diagnostics, diagnostics);
    assert.deepEqual([saved.held, saved.approval1?.closed === true, saved.entry, saved.record], [BOTH, false, null, null]);
    assert.deepEqual([world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], [0, 0]);
    if (stopped) {
      assert.equal((await world.buy()).code, 'writes_stopped');
      world.stop(null);
    }
    const repeat = await world.buy();
    assert.deepEqual([repeat.code, repeat.value?.purchaseId, repeat.value?.status, repeat.value?.outcome.retry, repeat.value?.next, world.newest().id],
      [null, id, 'agreement_pending', 'none', 'none', id]);
    assert.deepEqual((await world.saved(id)).held, BOTH);
  };
  await each(t, {
    async 'not-sent on first contact'(t) {
      const run = await runStart(t, { before(world) { world.on('service.agreementBeginAccept', async () => { throw new SellerTlsUnusableError('private'); }); } });
      await assertOpenHold(run, { class: 'not-started', code: 'seller_tls_unusable', cause: 'tls', retry: 'none', transportInvoked: false });
      assert.equal(run.world.count('service.cancel'), 0);
    },
    async 'not-started on first contact'(t) {
      const run = await runStart(t, { before(world) { world.on('service.agreementBeginAccept', async () => { throw answer('not-started'); }); } });
      await assertOpenHold(run, { class: 'not-started', code: 'seller_not_ready', retry: 'none', transportInvoked: true });
      assert.equal(run.world.count('service.cancel'), 0);
    },
    async 'failed-bootstrap with a stop file'(t) {
      const run = await runStart(t, { before(world) {
        world.on('service.agreementBeginAccept', async () => { world.stop('kill'); throw answer('failed-bootstrap'); });
      } });
      await assertOpenHold(run, { class: 'refused', code: 'seller_not_ready', retry: 'none', transportInvoked: true }, { stopped: true });
      assert.equal(run.world.count('service.cancel'), 0);
    },
    async 'ending the Start fails'(t) {
      const run = await runStart(t, { before(world) {
        world.on('service.agreementBeginAccept', async () => { throw answer('failed-bootstrap'); });
        world.on('service.cancel', async () => { throw coded('cancel_failed'); });
      } });
      await assertOpenHold(run, { class: 'unknown', code: 'seller_not_ready', retry: 'none', transportInvoked: null },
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
