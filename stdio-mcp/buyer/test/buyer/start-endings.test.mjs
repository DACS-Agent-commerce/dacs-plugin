// How a purchase start ends on a seller refusal or declined anchor page, and issued or unknown anchor states that keep both stages held.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { OUTWARD_REFUSALS, SELLER_DATA_BEGIN, toToolResult } from '../../src/seller-output.mjs';
import { anchorPages, assertHeld, assertReleased, assertSaysKept, assertUnsent, atDispatch, BOTH, coded, finished, KEPT, NOTHING, ONE_CREATE, REFUSAL, refuseRelease, runStart, sentOf } from '../helpers/start-checks.mjs';
import { blockedBy, freeFrom, unclaimedText } from '../helpers/start-answers.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { createStartWorld, HOUR, LISTING_ID, SELLER, START } from '../helpers/start-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { OperationError, SellerTlsUnusableError } = await import('@kynesyslabs/dacs-client'), { createStartResume } = await import('../../src/start-resume.mjs');
const { createBuyerServer } = await import('../../src/server.mjs'), { ownStartTexts, toolRefusal } = await import('../../src/outcomes.mjs');

const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };
/** The seller does not take up the first request, so the start ends right after its reservation. */
const refuseBegin = world => { world.seller.refuse('begin', REFUSAL); };

test('a seller refusal at begin accept or a declined anchor page ends Start, closes Approval 1 and releases both reserved stages with nothing sent', async t => {
  const ENDS = ['service.cancel', 'service.retireUnsentAgreementPlan', 'guard.closeBinding', 'lane.releaseUnsentStart'], endsOf = world => world.names(...ENDS);
  await each(t, {
    async 'a seller refusal'(t) {
      const run = await runStart(t, { before: refuseBegin });
      assertUnsent(run, 'buyer_operation_refused', { attempted: false });
      assert.deepEqual([endsOf(run.world), Object.hasOwn(run.operation.state.protocol, 'walletAnchor')], [['service.cancel', 'guard.closeBinding', 'lane.releaseUnsentStart'], false]);
      const [[, closed]] = run.world.argsOf('guard.closeBinding'), [[, freed]] = run.world.argsOf('lane.releaseUnsentStart');
      assert.deepEqual([closed, freed], [{ purchaseId: run.id, approval: 1 }, { purchaseId: run.id, operationId: run.id, bindingClosedRevision: run.saved.approval1.closedRevision }]);
    },
    async 'a signed seller refusal with the code of a seller that is not ready'(t) {
      const run = await runStart(t, { before(world) { world.seller.refuse('begin', { ...REFUSAL, error: 'seller_not_ready' }); } });
      assert.ok(run.operation.state.protocol.sessionBegin.body.buyerProof.signature);
      assert.ok(run.world.history(run.id).includes('protocol_seller_session_refused'));
      assertUnsent(run, 'buyer_operation_refused', { attempted: false });
      assert.deepEqual(endsOf(run.world), ['service.cancel', 'guard.closeBinding', 'lane.releaseUnsentStart']);
    },
    async 'a seller refusal of a purchase whose anchor intent is saved as null'(t) {
      const run = await runStart(t, { before(world) { refuseBegin(world); world.on('service.cancel', run => { world.changeSaved(protocol => { protocol.walletAnchor = null; }); return run(); }); } });
      assertUnsent(run, 'buyer_operation_refused', { attempted: false });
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

test('a Start that fails after its reservation and before its wallet opens names the kept amount while it is reserved, now and when it is asked for again', async t => {
  const reserved = then => world => world.on('lane.bindReservedWrite', async run => { await run(); then(world); }), fails = name => world => world.on(name, () => { throw coded('step_failed'); });
  await each(t, Object.fromEntries([
    ['a stop', reserved(world => world.stop('kill')), 'writes_stopped'],
    ['an approval that ran out', reserved(world => world.advance(Date.parse(world.newest().expiresAt) - world.clock.now() + 1)), 'approval_expired'],
    ['a coverage check that fails', fails('lane.coverage'), 'step_failed'],
    ['a registration that fails', fails('lane.registerStep'), 'step_failed'],
    ['a guard that does not begin the step', fails('guard.beginStep'), 'step_failed'],
  ].map(([name, before, code]) => [name, async t => {
    const run = await runStart(t, { before });
    assert.deepEqual([run.answer.code, run.view?.outcome.code, run.view?.outcome.retry, run.view?.next, run.view?.message, run.saved.held], [null, code, 'none', 'none', code === 'writes_stopped' ? KEPT : unclaimedText(run.operation.expiresAt), BOTH], run.answer.message);
    assertOnlyApproved(run);
    assert.deepEqual(['adapter.walletFor', 'service.cancel', 'lane.releaseUnsentStart'].map(run.world.count), [0, 0, 0]);
    if (code === 'writes_stopped') return;
    const again = await run.world.buy();
    assert.deepEqual([again.value?.purchaseId, again.value?.next], [run.id, 'none'], again.message);
    if (code !== 'approval_expired') return assertSaysKept(again.value);
    // Its saved time is over, so the repeat ends this Start, which sent nothing, and frees both amounts once.
    assert.deepEqual([again.value.outcome.code, again.value.status, (await run.world.saved(run.id)).held, run.world.count('lane.releaseUnsentStart')], ['expired_unpaid', 'expired', [], 1]);
    assert.doesNotMatch(again.value.message, /still counts/);
  }])));
});

test('a first request that does not start the purchase at the seller leaves it pending, names the kept amount and offers no new purchase', async t => {
  const answered = answerClass => Object.assign(new OperationError('seller_busy', 'seller_busy'), { answerClass });
  await each(t, Object.fromEntries([['the TLS of the seller cannot be used', () => new SellerTlsUnusableError('private words'), 'seller_tls_unusable'], ['the seller says that nothing started', () => answered('not-started'), 'seller_busy']]
    .map(([name, made, code]) => [name, async t => {
      const run = await runStart(t, { before(world) { world.on('service.agreementBeginAccept', () => { throw made(); }); } });
      assert.deepEqual([run.answer.code, run.view?.outcome.class, run.view?.outcome.code, run.view?.outcome.retry, run.view?.next, run.view?.message], [null, 'not-started', code, 'none', 'none', unclaimedText(run.operation.expiresAt)], run.answer.message);
      assert.deepEqual([run.operation.status, run.saved.held, run.world.count('service.cancel'), sentOf(run.effects)], ['agreement_pending', BOTH, 0, NOTHING]);
    }])));
});

test('the fixed texts of a Start and the wallet codes reach the client as our own, and the same words of a seller do not', async t => {
  let answer = null;
  const fail = async () => { throw new Error('not used'); };
  const call = await connectTools(t, createBuyerServer({ buyer: { buy: async () => answer, resume: fail, status: fail }, directoryClient: { search: fail }, getListing: fail, projectListing: fail }));
  /** What the real server hands to the client for a view of the buyer. */
  const shown = async view => {
    answer = view;
    const { isError, structuredContent } = await call('dacs_buy', { listingId: LISTING_ID, version: 1, seller: SELLER.claim });
    assert.equal(isError ?? false, false);
    return structuredContent;
  };
  const isMarked = value => value?.text?.startsWith(SELLER_DATA_BEGIN) === true;
  /** The view leaves with exactly these words. One more character is no fixed text, nor are words that say what became of the order record in its other state. */
  async function assertOwn(view, code, message, { anyState = false } = {}) {
    assert.deepEqual([view?.outcome.code, view?.message], [code, message]);
    const { outcome, message: given } = await shown(view);
    assert.deepEqual([outcome.code, given], [code, message]);
    assert.ok(isMarked((await shown({ ...view, message: `${message}!` })).message));
    // A text with a time is only the text of its own answer, so another time or another state makes it none.
    const [time] = message.match(/\d{4}-\S+Z/) ?? [], isOwnWith = async change => !isMarked((await shown({ ...view, ...change })).message);
    if (time) assert.deepEqual([await isOwnWith({ message: message.replace(time, new Date(Date.parse(time) + 1).toISOString()) }), await isOwnWith({ status: 'cancelled' }), await isOwnWith({ purchaseId: `pur_${'c'.repeat(16)}` })], [false, false, false]);
    assert.equal(isMarked((await shown({ ...view, stage: view.stage === 'agreement-anchored' ? 'identity' : 'agreement-anchored' })).message), !anyState);
  }
  const unopened = (code, more = () => {}) => runStart(t, { before(world) { world.on('adapter.walletFor', () => { more(world); return closedWallet(code)(); }); } });
  const isStuck = world => world.on('service.cancel', () => { throw coded('store_busy'); }), isUnfreed = world => world.on('lane.releaseUnsentStart', () => { throw coded('store_busy'); });
  const ENDED = 'This purchase could not go on and has ended. Its order record was not sent to the network. Nothing was paid.';
  const WRONG_PASSWORD = 'The keystore password did not open the wallet, so this purchase has ended. Its order record was not sent to the network. Nothing was paid.';
  await each(t, {
    async 'a wallet that does not open, by each of its codes'() {
      for (const [code, text] of [[CLOSED, WRONG_PASSWORD], ['keystore_unreadable', ENDED], ['keystore_address_mismatch', ENDED]]) await assertOwn((await unopened(code)).view, code, text);
      await assertOwn((await unopened(CLOSED, isUnfreed)).view, CLOSED, `${WRONG_PASSWORD} ${KEPT}`);
      const stuck = await unopened(CLOSED, isStuck);
      await assertOwn(stuck.view, CLOSED, unclaimedText(stuck.operation.expiresAt));
      const code = 'keystore_passphrase_unavailable';
      await assertOwn((await unopened(code, world => world.stop('kill'))).view, code, `${OUTWARD_REFUSALS[code]} ${KEPT}`, { anyState: true });
    },
    async 'an invalid mnemonic gives the general ending and keeps the keystore contents private'() {
      const code = 'invalid_mnemonic', detail = 'private-keystore-fixture';
      const run = await runStart(t, { before(world) { world.on('adapter.walletFor', () => { throw new OperationError(code, detail); }); } });
      assertOnlyApproved(run);
      assertUnsent(run, code, { attempted: false });
      await assertOwn(run.view, code, ENDED);
      const result = await shown(run.view);
      assert.equal(result.outcome.transportInvoked, false);
      assert.ok(!JSON.stringify(result).includes(detail));
      assert.ok(!JSON.stringify(result).includes(SELLER_DATA_BEGIN));
    },
    async 'a page for the order record that is declined, runs out or closes'() {
      const unsent = 'It was not sent to the network. Nothing was paid.';
      // The release frees both amounts, and only one that is not saved leaves the sentence about them.
      for (const [before, more] of [[undefined, ''], [isUnfreed, ` ${KEPT}`]]) {
        await assertOwn((await runStart(t, { onAnchor: () => 'deny', before })).view, 'approval_declined', `You declined the order record. ${unsent}${more}`);
        await assertOwn((await runStart(t, { onAnchor(world) { world.advance(300_001); return 'leave'; }, before })).view, 'approval_expired', `The time to answer ran out, so the order record was not sent to the network. Nothing was paid.${more || ' Ask again for a new link.'}`);
      }
      const closed = await runStart(t, { onAnchor(world, page) { page.handle.cancel(); return 'leave'; } });
      await assertOwn(closed.view, 'buyer_operation_refused', `The page ended without an answer. The order record was not sent. Nothing was paid. Resuming this purchase is not available yet. ${freeFrom(closed.operation.expiresAt)} ${KEPT}`);
    },
    async 'a recorded order, and an ended purchase that is asked for again'() {
      const recorded = await runStart(t, { before(world) { world.seller.refuse('/dacs/v1/commitments', REFUSAL); } });
      await assertOwn(recorded.view, 'agreement_pending', `The order is recorded on the network, but the seller has not confirmed it. This purchase cannot go on to its payment. The seller has not been paid; the order record has its own DEM fee. ${KEPT}`);
      const { world, id } = await unopened(CLOSED, isUnfreed);
      await assertOwn((await world.buy()).value, 'cancelled_unpaid', `Purchase ${id} was cancelled before its order was recorded. Nothing was paid. ${KEPT}`, { anyState: true });
    },
    async 'a seller that answers with our words'() {
      const { view } = await runStart(t, { before(world) { world.seller.refuse('begin', { status: 409, error: CLOSED, message: ENDED }); } });
      assert.deepEqual([view.outcome.code, view.outcome.transportInvoked, view.message], ['buyer_operation_refused', true, ENDED]);
      const { outcome, message } = await shown(view);
      assert.deepEqual([outcome.code, message], ['buyer_operation_refused', ENDED]);
    },
  });
});

test('an order for a new purchase names the open Start in words that only this server can give', async t => {
  let thrown = null;
  const fail = async () => { throw thrown ?? new Error('not used'); };
  const call = await connectTools(t, createBuyerServer({ buyer: { buy: fail, resume: fail, status: fail }, directoryClient: { search: fail }, getListing: fail, projectListing: fail }));
  const told = async error => { thrown = error; const { isError, structuredContent } = await call('dacs_buy', { listingId: LISTING_ID, version: 1, seller: SELLER.claim }); assert.equal(isError, true); return structuredContent; };
  const { world, id, operation } = await runStart(t, { onAnchor(_world, page) { page.handle.cancel(); return 'leave'; } }), own = blockedBy(id, operation.expiresAt);
  // This world lets several purchases be open, so the client's refusal comes from here.
  world.on('service.prepare', async () => { throw new OperationError('unpaid_purchase_account_limit', 'words of the client'); });
  const pages = world.count('page.prepare'), error = await world.buyer.buy(world.requestOf(LISTING_ID, { newPurchase: true })).then(() => null, refused => refused);
  assert.deepEqual([error.code, world.newest().id, world.count('page.prepare')], ['unpaid_purchase_account_limit', id, pages]);
  assert.deepEqual(await told(error), own);
  // The same code without the look at the saved records, the same words of a seller, and an answer whose time or purchase was changed.
  assert.deepEqual(await told(new OperationError(error.code, own.message)), { code: 'buyer_operation_refused' });
  assert.deepEqual(await told(Object.assign(new OperationError(own.code, own.message, own), own)), { code: own.code });
  assert.deepEqual(await told(Object.assign(new Error(own.message), own, { answerClass: 'definite' })), { code: 'buyer_operation_refused' });
  const project = value => toToolResult('dacs_buy', value, { isError: true, ownTexts: ({ source }) => ownStartTexts(source) }).structuredContent, refusal = toolRefusal(error);
  assert.deepEqual(project(refusal), own);
  for (const changed of [{}, { message: own.message.replace(new Date(operation.expiresAt).toISOString(), new Date(0).toISOString()) }, { blockingPurchaseId: `pur_${'c'.repeat(16)}` }]) assert.deepEqual(project({ ...refusal, ...changed }), { code: own.code });
});

test('a process that ends between the cancel and the release frees both stages once when the ending is repeated', async t => {
  const killed = async (home, job) => {
    const { signal, log } = await startChild(t, { home, ...job }).ended;
    assert.equal(signal, 'SIGKILL', log);
    rmSync(join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith('.purchase-lock'))));
  };
  const REPEAT = { startAt: START + HOUR, realReconciliation: true, resume: { stage: 'cleanup' } }, release = { name: 'lane.releaseUnsentStart', when: 'before' };
  // The step at which the first process ends, whether Approval 1 is closed by then, and the step at which the process of a first repeat ends.
  await each(t, Object.fromEntries([
    ['before the release', release, true], ['before Approval 1 is closed', { name: 'guard.closeBinding', when: 'before' }, false],
    ['and again before the ledger takes the payment', release, true, { name: 'ledger.settle', call: 1, when: 'before' }],
    ['and again after the ledger took the payment', release, true, { name: 'ledger.settle', call: 1, when: 'after' }],
  ].map(([name, killAt, isClosed, again]) => [name, async t => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-endings-')));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    await killed(home, { walletCode: CLOSED, killAt });
    if (again) await killed(home, { ...REPEAT, killAt: again });

    // The restart proves that the order record was never handed over and frees its amount. The payment has no write to prove anything about, so it waits for the repeat.
    // Before the saved time is over a repeat only shows the purchase. After it a repeat ends it, so the clock moves on below.
    const world = await createStartWorld(t, { home, startAt: START + (again ? HOUR : HOUR / 60), realReconciliation: true }), { id, status } = world.newest(), before = await world.saved(id);
    assert.deepEqual([status, before.approval1.closed, before.held], ['cancelled', isClosed, again?.when === 'after' ? [] : ['payment']]);
    assert.equal(world.reconciliation.heldStep(id), again ? 'unmatched-reservation' : null);
    if (!again) {
      const shown = await world.buy();
      assert.deepEqual([shown.value?.purchaseId, shown.value?.outcome.code, shown.value?.next], [id, 'cancelled_unpaid', 'none'], shown.message);
      assertSaysKept(shown.value);
      world.advance(HOUR);
    }

    const finish = createStartResume(lastStartResumeParts()), scope = { purchaseId: id, operationId: id, stage: 'cleanup' };
    for (const time of ['once', 'again']) {
      const ended = await finish(scope), { held, debits } = await world.saved(id);
      assert.deepEqual([ended.diagnostics.reservation, held, debits.map(row => row.settlements.length)], ['released', [], [1, 1]], time);
    }
    const last = await world.buy();
    assert.deepEqual([last.value?.outcome.code, last.value?.next], ['cancelled_unpaid', 'none'], last.message);
    assert.doesNotMatch(last.value.message, /still counts/);
    assertOnlyApproved({ world: { pages: [null] }, effects: world.effects() });
    // The next start finds nothing to do and holds nothing.
    await world.close();
    const next = await createStartWorld(t, { home, startAt: START + 2 * HOUR, realReconciliation: true });
    assert.deepEqual([next.reconciliation.heldStep(id), (await next.saved(id)).debits.map(row => row.settlements.length)], [null, [1, 1]]);
  }])));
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
      await assertOpenHold(run, { class: 'refused', code: 'buyer_operation_refused', retry: 'none', transportInvoked: true }, { stopped: true });
      assert.equal(run.world.count('service.cancel'), 0);
    },
    async 'ending the Start fails'(t) {
      const run = await runStart(t, { before(world) {
        world.on('service.agreementBeginAccept', async () => { throw answer('failed-bootstrap'); });
        world.on('service.cancel', async () => { throw coded('cancel_failed'); });
      } });
      await assertOpenHold(run, { class: 'unknown', code: 'buyer_operation_refused', retry: 'none', transportInvoked: null },
        { diagnostics: { ended: false, plan: 'none', reservation: 'cancel_failed' } });
      assert.equal(run.world.count('service.cancel'), 1);
    },
    async 'ended failed-bootstrap still answers explicit-new'(t) {
      const run = await runStart(t, { before(world) { world.on('service.agreementBeginAccept', async () => { throw answer('failed-bootstrap'); }); } });
      assertUnsent(run, 'buyer_operation_refused', { attempted: false });
      assert.deepEqual(run.view.outcome, { class: 'refused', code: 'buyer_operation_refused', retry: 'explicit-new', transportInvoked: true });
    },
  });
});
