// What an answer, a refusal or a saved purchase means for the buyer. The purchases here are plain objects and the history is a list:
// nothing is opened, signed or sent. The view tests use the real mapper.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { OperationError, PURCHASE_STATUS_HELP, SellerRefusedError, SellerTlsUnusableError, SellerUnavailableError } from '@kynesyslabs/dacs-client';
import { SpendLedger } from '../../../dist/spend.js';
import { createPurchaseViewMapper, createStepFrame } from '../../src/buyer-adapter.mjs';
import { createPurchaseJournal } from '../../src/journal.mjs';
import { earlierAttemptsOf, endingOf, KEPT, KEPT_AMOUNT_TEXT, limitRefusal, nameKept, OUTCOME_CLASSES, outcomeOf, ownStartTexts, plainRefusal, sayStart, toolRefusal } from '../../src/outcomes.mjs';
import { createPurchaseGates, walletBlockedText } from '../../src/purchase-gates.mjs';
import { PURCHASE_HANDOFF_TTL_MS } from '../../src/purchase-store.mjs';
import { createReconciliation, createSettlementEvidence } from '../../src/reconcile.mjs';
import { createReservationLane } from '../../src/reservation-lane.mjs';
import { markRefusalProof } from '../../src/seller-output.mjs';
import { CLAIMED_TEXT, OPEN_CLAIM_TEXT, unclaimedText, unknownText, unsentText } from '../helpers/start-answers.mjs';

const NOW = 1_900_000_000_000, id = 'pur_' + '1'.repeat(16), STOP_CODES = ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout'];
const none = { possibleDispatch: false, retainedWork: false }, some = { possibleDispatch: true, retainedWork: true };
const events = (...types) => types.map((type, at) => ({ seq: at + 1, at: '', type, data: {} }));
const local = code => new OperationError(code, 'a private message');
const outcome = (given, earlierAttempts = none, context) => outcomeOf(given, { earlierAttempts, context });
const START = ['created', 'agreement_pending', 'protocol_seller_session_begin_requested'];

/** A saved purchase and the real mapper over it. `renewal` is what the approval guard knows about a renewed approval. */
function saved({ status = 'agreement_pending', protocol = {}, history = events('created'), createdAt = NOW - 1000, expiresAt = NOW + 60_000, renewal, stopReason = null, heldStep = () => null } = {}) {
  const operation = { id, status, createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
    terms: { protocol: {}, domain: { chainIdentity: 'TEST-chain' } }, state: { protocol: { stage: 'identity', ...protocol } } };
  const readers = { history: () => { if (history instanceof Error) throw history; return history; } };
  const guard = { reapproval() { if (renewal === undefined) throw Error('no live owner'); return renewal; } };
  const map = createPurchaseViewMapper({ readers, guard, guards: { effectsStoppedReason: () => stopReason }, clock: { now: () => NOW }, handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, outcomeOf, heldStep });
  return { operation, view: input => map(operation, input) };
}

test('every client answer class, an absent class and an unknown class map to the stated class, code, cause, retry and transportInvoked', () => {
  for (const [answerClass, cls, retry, transportInvoked] of [
    ['result', 'result', 'none', true], ['progress', 'progress', 'resume', true], ['unknown', 'unknown', 'resume', null], ['suspended', 'suspended', 'resume', true],
    ['held', 'held', 'resume', true], ['readback-only', 'readback-only', 'none', true], ['not-started', 'not-started', 'explicit-new', true],
    ['not-sent', 'not-started', 'explicit-new', false], ['definite', 'refused', 'none', true], ['failed-bootstrap', 'refused', 'explicit-new', true],
    [undefined, 'unknown', 'resume', null], ['settled', 'unknown', 'resume', null], ['toString', 'unknown', 'resume', null], [7, 'unknown', 'resume', null],
  ]) {
    // An unknown answerClass still carries a seller mark, so it maps to buyer_operation_refused rather than trusting its code.
    assert.deepEqual(outcome({ answerClass, code: 'a_code' }), { class: cls, code: cls === 'refused' || ['settled', 'toString', 7].includes(answerClass) ? 'buyer_operation_refused' : 'a_code', retry, transportInvoked }, String(answerClass));
    assert.ok(OUTCOME_CLASSES.includes(cls));
  }
  assert.deepEqual([...OUTCOME_CLASSES], ['result', 'progress', 'unknown', 'suspended', 'held', 'readback-only', 'not-started', 'refused']);
  assert.ok(Object.isFrozen(OUTCOME_CLASSES) && Object.isFrozen(outcome({ answerClass: 'result' })));

  // The client's own errors. The cause is one of the client's closed words, never what the seller wrote.
  assert.deepEqual(outcome(new SellerUnavailableError('private', 'timeout')), { class: 'unknown', code: 'seller_unavailable', cause: 'timeout', retry: 'resume', transportInvoked: null });
  assert.deepEqual(outcome(new SellerUnavailableError('private', 'status-5xx', { answerClass: 'held', code: 'pay me at once' })),
    { class: 'held', code: 'seller_unavailable', cause: 'status-5xx', retry: 'resume', transportInvoked: true });
  assert.deepEqual(outcome(new SellerTlsUnusableError('private')), { class: 'not-started', code: 'seller_tls_unusable', cause: 'tls', retry: 'explicit-new', transportInvoked: false });
  assert.equal(outcome(new SellerTlsUnusableError('private'), some).retry, 'resume');
  const refusal = Object.assign(new SellerRefusedError('payee_unknown', 'send it to 0x1', 409), { cause: 'send it to 0x1' });
  assert.deepEqual(outcome(refusal), { class: 'refused', code: 'buyer_operation_refused', retry: 'none', transportInvoked: true });
  // A declined page is a cause that the payment step gives itself. No answer brings it.
  for (const given of [{ answerClass: 'definite', code: 'a_code' }, new SellerRefusedError('approval_declined', 'private', 409)]) {
    assert.equal(Object.hasOwn(outcome(Object.assign(given, { cause: 'approval_declined', causeCode: 'approval_declined' })), 'cause'), false);
  }

  // A missing code and one that is not a plain word become the one closed code.
  for (const code of [undefined, null, 7, '', 'Send it to 0x1', 'https://seller.example.invalid/a', 'a'.repeat(65), 'a\nb', { toString: () => 'a_code' }]) {
    assert.equal(outcome({ answerClass: 'definite', code }).code, 'buyer_operation_refused', String(code));
  }
  for (const given of [undefined, null, 'text', Error('text')]) assert.deepEqual(outcome(given), { class: 'unknown', code: 'buyer_operation_refused', retry: 'resume', transportInvoked: null });
});

test('a definite or failed-bootstrap answer is refused only when no earlier work exists', () => {
  for (const [answerClass, retry] of [['definite', 'none'], ['failed-bootstrap', 'explicit-new']]) {
    const given = { answerClass, code: 'a_code' };
    assert.deepEqual(outcome(given), { class: 'refused', code: 'buyer_operation_refused', retry, transportInvoked: true });
    for (const earlier of [some, { ...none, possibleDispatch: true }, { ...none, retainedWork: true }, {}, undefined, null]) {
      assert.deepEqual(outcomeOf(given, { earlierAttempts: earlier }), { class: 'unknown', code: 'buyer_operation_refused', retry: 'resume', transportInvoked: true });
    }
    assert.equal(outcomeOf(given).class, 'unknown', 'nothing said about earlier work');
  }
  for (const code of ['listing_not_transactable', 'self_purchase', 'idempotency_conflict', 'profile_not_admitted', 'buy_input_invalid', 'approval_card_invalid', 'not_found']) {
    assert.deepEqual(outcome(local(code)), { class: 'refused', code, retry: 'none', transportInvoked: false });
    assert.deepEqual(outcome(local(code), some), { class: 'unknown', code, retry: 'resume', transportInvoked: null });
  }
  assert.equal(outcome(Object.assign(Error('x'), { code: 'self_purchase' })).class, 'unknown', "only the client's own error class says that nothing left");
});

test('only created, agreement_pending and the saved text to sign count as before the first byte, and any other history type makes the same refusal unknown', () => {
  const refused = types => outcome({ answerClass: 'definite', code: 'a_code' }, earlierAttemptsOf(events(...types), types.length));
  for (const types of [...START.map(type => [type]), START, []]) assert.equal(refused(types).class, 'refused', String(types));
  for (const type of ['buyer_test_dispatch', 'protocol_seller_session_begin_signed', 'something_new', 'cancelled', 'handoff_reissued', 'cancel_deferred', 'seller_request_failed',
    'protocol_seller_session_requested', 'Created', '', undefined, null]) {
    const mapped = refused([...START, type]);
    assert.deepEqual([mapped.class, mapped.retry], ['unknown', 'resume'], String(type));
  }
});

test('earlierAttemptsOf counts every unproven, missing or invalid history input as earlier work', () => {
  const history = events(...START, 'buyer_test_dispatch');
  assert.deepEqual(earlierAttemptsOf(history, 3), none, 'only later entries');
  assert.deepEqual(earlierAttemptsOf(history, 0), none);
  assert.deepEqual(earlierAttemptsOf(history, 4), some);
  assert.deepEqual(earlierAttemptsOf(history), some, 'without a mark every entry counts');
  assert.deepEqual(earlierAttemptsOf(events(...START)), none);
  for (const mark of [null, -1, 1.5, NaN, '3', 5, Infinity]) assert.deepEqual(earlierAttemptsOf(events(...START), mark), some, String(mark));
  for (const unreadable of [null, undefined, 'created', {}, { length: 0 }]) for (const mark of [undefined, 0]) assert.deepEqual(earlierAttemptsOf(unreadable, mark), some);
  assert.deepEqual(earlierAttemptsOf([null], 1), some);
});

test('a stop refusal maps to writes_stopped with the client code as cause, the current stop reason and a retry that follows earlier work', () => {
  for (const code of STOP_CODES) for (const stopReason of ['kill', 'plugin_held']) {
    const cause = code === 'writes_stopped' ? {} : { cause: code };
    assert.deepEqual(outcome(local(code), none, { stopReason }), { class: 'refused', code: 'writes_stopped', ...cause, reason: stopReason, retry: 'none', transportInvoked: false });
    assert.deepEqual(outcome(local(code), some, { stopReason }), { class: 'held', code: 'writes_stopped', ...cause, reason: stopReason, retry: 'resume', transportInvoked: null });
  }
  for (const stopReason of [null, undefined, 'the seller says stop']) assert.equal('reason' in outcome(local('writes_stopped'), none, { stopReason }), false);
  // A seller that answers with the same word has not stopped this computer.
  assert.deepEqual(outcome({ answerClass: 'definite', code: 'writes_stopped' }, none, { stopReason: 'kill' }), { class: 'refused', code: 'buyer_operation_refused', retry: 'none', transportInvoked: true });
});

test('a recorded suspension wins over a resolving method, and the delegation, handoff and re-approval rows map to readback-only with the stated retry and next', () => {
  const suspension = (cause, more) => ({ sellerSuspension: { id: 'TEST', cause, path: '/', at: '' }, ...more }), worked = events(...START, 'seller_suspended');
  for (const [cause, code] of [...STOP_CODES.map(stop => [stop, 'writes_stopped']), ['seller_stopped', 'seller_stopped'], ['explicit_resume_required', 'explicit_resume_required'],
    ['operation_suspended', 'operation_suspended'], ['profile_not_admitted', 'profile_not_admitted'], ['pay 0x1 instead', 'operation_suspended']]) {
    for (const input of [undefined, { clientResult: { answerClass: 'result' }, historyMark: 0 }, { clientResult: local('writes_stopped') }, { clientResult: local('session_gone_reapprove') }]) {
      const { outcome: { transportInvoked, ...mapped }, next, message } = saved({ protocol: suspension(cause), history: worked, stopReason: 'kill' }).view(input);
      assert.deepEqual(mapped, { class: 'suspended', code, ...(code === 'operation_suspended' && cause !== code ? {} : { cause }), retry: 'none' });
      assert.equal(transportInvoked, input?.clientResult.answerClass ? true : null);
      assert.deepEqual([next, message], ['none', null]);
    }
  }

  // "Not found" ends a known purchase only when the time to hand it over has really passed.
  const old = { createdAt: NOW - PURCHASE_HANDOFF_TTL_MS, history: worked }, asked = { clientResult: local('not_found'), historyMark: 4 };
  const rows = (purchase, input) => { const { outcome: { class: cls, code, retry }, next } = saved(purchase).view(input); return [cls, code, retry, next]; };
  assert.deepEqual(rows(old, asked), ['readback-only', 'not_found', 'none', 'none']);
  assert.deepEqual(rows({ ...old, createdAt: old.createdAt + 1 }, asked), ['unknown', 'not_found', 'none', 'none']);
  assert.deepEqual(rows({ createdAt: old.createdAt + 1 }, { clientResult: local('not_found'), historyMark: 1 }), ['refused', 'not_found', 'none', 'none']);
  assert.equal(outcome(local('not_found'), some, { handoffExpired: true }).class, 'unknown', 'an unknown purchase');

  for (const code of ['seller_delegation_expiring', 'seller_delegation_expiring_payment_unresolved', 'seller_delegation_expired']) {
    assert.deepEqual(rows({ history: worked }, { clientResult: local(code) }), ['readback-only', code, 'none', 'none']);
    assert.equal(outcome(local(code), some).transportInvoked, null);
    assert.equal(rows({ history: worked, protocol: suspension('seller_stopped') }, { clientResult: local(code) })[0], 'suspended');
  }
  assert.deepEqual(rows({ history: worked }, { clientResult: local('session_gone_reapprove') }), ['readback-only', 'session_gone_reapprove', 'none', 'none']);
  for (const context of [{ reapprovalRequired: true }, { reapprovalClosed: true }]) assert.equal(outcome(local('unavailable'), some, context).class, 'unknown');
  assert.deepEqual(outcome(local('unavailable'), some, { reapprovalRequired: true, reapprovalClosed: true }), { class: 'readback-only', code: 'unavailable', retry: 'resume', transportInvoked: null });
});

test('retained recovery evidence or an invalid required approval gives readback-only with no next step', () => {
  const lost = [...events(...START, 'protocol_seller_session_begin_signed'), { seq: 5, at: '', type: 'seller_request_failed', data: { code: 'session_gone_reapprove' } }];
  const sessionPublicKey = 'a'.repeat(64), protocol = { sessionDelegation: { payload: { sessionPublicKey } } };
  const open = { round: 1, sessionPublicKey, expiresAt: NOW + 1, open: true };
  const rows = (purchase, input) => { const { outcome: { class: cls, code, retry }, next } = saved({ history: lost, protocol, ...purchase }).view(input); return [cls, code, retry, next]; };
  const again = ['readback-only', 'session_gone_reapprove', 'none', 'none'];
  for (const [name, renewal] of Object.entries({ 'outside a step': undefined, missing: null, closed: { ...open, open: false }, expired: { ...open, expiresAt: NOW }, 'another key': { ...open, sessionPublicKey: 'b'.repeat(64) } })) {
    assert.deepEqual(rows({ renewal }), again, name);
    assert.deepEqual(rows({ renewal }, { clientResult: { answerClass: 'unknown', code: 'unavailable' } }), ['readback-only', 'unavailable', 'none', 'none'], name);
  }
  assert.deepEqual(rows({ renewal: open }), ['unknown', 'purchase_in_progress', 'none', 'none'], 'the renewed approval is open');
  assert.deepEqual(rows({ renewal: open }, { clientResult: local('session_gone_reapprove') }), again, 'the client says so now');
  // A stop keeps its own class and code.
  assert.deepEqual(rows({}, { clientResult: local('writes_stopped') }), ['held', 'writes_stopped', 'none', 'none']);
  const withCode = code => [...lost.slice(0, 4), { ...lost[4], data: { code } }];
  for (const code of ['seller_delegation_expired', 'seller_delegation_expiring']) assert.deepEqual(rows({ history: withCode(code) }), ['readback-only', code, 'none', 'none']);
  assert.deepEqual(rows({ protocol: { ...protocol, sellerSuspension: { cause: 'seller_stopped' } } }), ['suspended', 'seller_stopped', 'none', 'none']);
  // The same unfinished purchase without that record, also after a restart, says nothing about the seller's key. A saved refusal is no refusal here.
  for (const code of ['agreement_refused', 'writes_stopped', undefined]) for (const renewal of [undefined, null]) {
    assert.deepEqual(rows({ history: withCode(code), renewal }), ['unknown', 'purchase_in_progress', 'none', 'none']);
  }
});

test('no view of a purchase offers to continue it', () => {
  const requested = events(...START), left = events(...START, 'protocol_seller_session_begin_signed');
  const results = [undefined, ...['progress', 'unknown', 'suspended', 'held', 'not-sent'].map(answerClass => ({ answerClass, code: 'a_code' })), ...['session_gone_reapprove', 'writes_stopped', 'a_code'].map(local)];
  for (const status of Object.keys(PURCHASE_STATUS_HELP)) for (const history of [requested, left, Error('unreadable')]) for (const clientResult of results) for (const historyMark of clientResult ? [undefined, 0, 3] : [undefined]) {
    const { outcome: { retry }, next } = saved({ status, history }).view(clientResult && { clientResult, historyMark });
    assert.deepEqual([retry === 'resume', next], [false, 'none'], `${status}, ${clientResult?.answerClass ?? clientResult?.code}`);
  }
});

test('a view offers a new purchase only once this one has ended', () => {
  const classes = ['not-started', 'not-sent', 'failed-bootstrap'], offered = new Set();
  const results = [undefined, new SellerTlsUnusableError('private'), ...[...classes, 'definite', 'progress', 'unknown'].map(answerClass => ({ answerClass, code: 'a_code' })), local('a_code')];
  for (const status of Object.keys(PURCHASE_STATUS_HELP)) for (const clientResult of results) for (const historyMark of clientResult ? [undefined, 0, 3] : [undefined]) {
    const { outcome: { retry } } = saved({ status, history: events(...START) }).view(clientResult && { clientResult, historyMark });
    if (retry === 'explicit-new') offered.add(status);
  }
  // A payment of a superseded or a failed purchase can still land. A cancelled or an expired one shows its own ending here.
  assert.deepEqual([...offered].sort(), ['agreement_rejected', 'terms_changed']);
  // The class and the code of the answer stay as they are.
  const { outcome } = saved({ history: events(...START) }).view({ clientResult: new SellerTlsUnusableError('private'), historyMark: 0 });
  assert.deepEqual(outcome, { class: 'not-started', code: 'seller_tls_unusable', cause: 'tls', retry: 'none', transportInvoked: false });
});

test('an order that was recorded but never paid has its own ending', () => {
  const anchored = { planned: {}, walletAnchor: {}, agreement: { anchorReceipt: {} } }, order = `The order for purchase ${id} was recorded but never paid. This purchase has ended. The seller was not paid. No payment was signed or sent. `
    + 'Only the fee for recording the order was spent. If the seller acts on this order later, the purchase stays ended.';
  for (const status of ['cancelled', 'expired']) {
    const history = events(...START, 'protocol_wallet_anchor', status), ending = (protocol, entries = history) => endingOf(saved({ status, protocol }).operation, entries);
    const before = status === 'cancelled' ? ['cancelled_unpaid', `Purchase ${id} was cancelled before its order was recorded. Nothing was paid.`]
      : ['expired_unpaid', `Purchase ${id} ran out of time and has ended. Nothing was paid.`];
    for (const [protocol, code, text] of [[{}, ...before], [anchored, 'order_recorded_never_paid', order],
      [{ ...anchored, commitment: {} }, 'order_recorded_never_paid', `${order} The seller has acted on this order. The purchase stays ended and you owe no payment here.`],
      ...[{ planned: {} }, { walletAnchor: {} }, { planned: {}, agreement: {} }].map(kept =>
        [kept, 'ended_record_unknown', `Purchase ${id} has ended. The seller was not paid. This computer cannot tell whether the order was recorded.`])]) {
      assert.deepEqual(ending(protocol), { code, text });
      assert.equal(/Nothing was paid/.test(text), code.endsWith('_unpaid'));
      const purchase = { status, protocol, history }, view = saved(purchase).view();
      assert.deepEqual(view.outcome, { class: 'readback-only', code, retry: 'none', transportInvoked: null });
      assert.deepEqual([view.next, view.message], ['none', text]);
      assert.deepEqual(saved(purchase).view(), view, 'the same after a restart');
      const isOrder = code === 'order_recorded_never_paid';
      assert.deepEqual([view.status, view.labels.status], isOrder ? [code, text] : [status, PURCHASE_STATUS_HELP[status]]);
      if (isOrder) assert.doesNotMatch(JSON.stringify([view.status, view.labels.status, view.message]), /cancelled|refunded|failed/i);
      // A stop that happens now is said first. Every other late answer leaves the ending as it is.
      assert.equal(saved(purchase).view({ clientResult: local('writes_stopped') }).outcome.code, 'writes_stopped');
      assert.equal(saved(purchase).view({ clientResult: { answerClass: 'definite', code: 'a_code' }, historyMark: 0 }).outcome.code, code);
    }
    // Each sign of a payment alone, and a history that cannot be read, end that claim.
    for (const type of ['protocol_native_wallet_guard_issued', 'protocol_native_transfer_observed', 'broadcast_reported', 'payment_uncertain']) {
      for (const protocol of [{}, anchored]) assert.equal(ending(protocol, [...history, ...events(type)]), null, type);
    }
    assert.equal(ending({ ...anchored, nativePaymentLaneIssued: true }), null);
    for (const unreadable of [null, undefined, {}]) assert.equal(endingOf(saved({ status, protocol: anchored }).operation, unreadable), null);
    assert.equal(ending({ agreement: {} }), null);
    const unread = saved({ status, protocol: anchored, history: Error('unreadable') }).view();
    assert.deepEqual([unread.outcome.class, unread.outcome.code, unread.outcome.transportInvoked, unread.message, unread.status], ['readback-only', status, null, null, status]);
    assert.equal(endingOf({ id, status, state: {} }, history), null, 'a purchase without an Agreement');
  }
  for (const status of ['agreement_pending', 'settled_verified', 'payment_failed', 'payment_mismatch', 'payment_uncertain', 'superseded']) assert.equal(endingOf(saved({ status, protocol: anchored }).operation, events(...START)), null);
});

test('the view of every ending names a kept amount once, also when its text names the amount itself', () => {
  const anchored = { planned: {}, walletAnchor: {}, agreement: { anchorReceipt: {} } }, codes = new Set(), timesNamed = text => text.match(/amount reserved|reserved amount/g)?.length ?? 0;
  for (const [status, protocol] of [['cancelled', {}], ['expired', {}], ...['cancelled', 'expired'].flatMap(end => [anchored, { ...anchored, commitment: {} }, { planned: {} }].map(kept => [end, kept]))]) {
    const view = saved({ status, protocol, history: events(...START, status) }).view(), ending = view.message;
    codes.add(view.outcome.code);
    assert.equal(timesNamed(ending), 0);
    assert.equal(nameKept(view, false), view);
    for (const [message, shown] of [[ending, `${ending} ${KEPT}`], [`${ending} ${KEPT_AMOUNT_TEXT}`, `${ending} ${KEPT_AMOUNT_TEXT}`]]) {
      const named = nameKept({ ...view, message }, true);
      assert.deepEqual(named, { ...view, message: shown });
      assert.equal(timesNamed(named.message), 1);
    }
  }
  assert.deepEqual([...codes].sort(), ['cancelled_unpaid', 'ended_record_unknown', 'expired_unpaid', 'order_recorded_never_paid']);
  // The sentence counts only as the end of a text, and a view without a text gets the one about the day.
  assert.equal(nameKept({ status: 'cancelled', message: `${KEPT_AMOUNT_TEXT} And more.` }, true).message, `${KEPT_AMOUNT_TEXT} And more. ${KEPT}`);
  assert.equal(nameKept({ status: 'cancelled', message: null }, true).message, KEPT);
});

test('an error raised on this computer after a step began its work is never a refusal, whatever its class', () => {
  const plain = code => Object.assign(Error(code), { code }), caller = code => ({ code }), unknown = code => ({ answerClass: 'settled', code }), left = events(...START, 'protocol_seller_session_begin_signed');
  for (const raise of [local, plain, caller]) for (const historyMark of [3, 4]) {
    const seen = code => { const { outcome: found, next } = saved({ history: left }).view({ clientResult: raise(code), historyMark }); return { ...found, next }; };
    assert.deepEqual(seen('writes_stopped'), { class: 'held', code: 'writes_stopped', retry: 'none', transportInvoked: null, next: 'none' });
    assert.deepEqual(seen('approval_local_changed'), { class: 'unknown', code: 'approval_local_changed', retry: 'none', transportInvoked: null, next: 'none' });
  }
  // An unknown answerClass carries a seller mark, so its code is never read as our own stop or local fault.
  for (const historyMark of [3, 4]) {
    const seen = code => { const { outcome: found, next } = saved({ history: left }).view({ clientResult: unknown(code), historyMark }); return { ...found, next }; };
    assert.deepEqual(seen('writes_stopped'), { class: 'unknown', code: 'buyer_operation_refused', retry: 'none', transportInvoked: null, next: 'none' });
    assert.deepEqual(seen('approval_local_changed'), { class: 'unknown', code: 'buyer_operation_refused', retry: 'none', transportInvoked: null, next: 'none' });
  }
  for (const nothing of [null, 'writes_stopped', 7]) assert.notEqual(saved({ history: left }).view({ clientResult: nothing, historyMark: 3 }).outcome.class, 'refused');
  // With nothing after the first request in the history, a stop is a refusal.
  for (const raise of [local, plain, caller]) assert.equal(saved({ history: events(...START) }).view({ clientResult: raise('writes_stopped'), historyMark: 3 }).outcome.class, 'refused');
  // The seller's own answer to this step is judged by the work before the step alone.
  assert.equal(saved({ history: left }).view({ clientResult: { answerClass: 'definite', code: 'seller_said_no' }, historyMark: 3 }).outcome.class, 'refused');
});

test('only a missing or older ledger is called outdated: its code and its step together, and never a seller\'s words', () => {
  const RECORD = 'purchase_budget_reconciliation_required', OUTDATED = 'purchase_ledger_outdated', fault = (code, step, Kind = Error) => Object.assign(Reflect.construct(Kind, [code, 'private']), { code, step });
  assert.equal(plainRefusal(OUTDATED), 'The spend ledger of this wallet is missing or older than its purchase journal, so nothing new can be reserved. Keep every file and put the current ledger file back. The buyer guide says how, under "Limits and cost".');
  for (const [code, step, told] of [[RECORD, 'spend-ledger', RECORD], [RECORD, undefined, RECORD], ['purchase_in_progress', 'older-ledger', 'purchase_in_progress']]) {
    for (const error of [fault(code, step), fault(code, step, OperationError)]) {
      assert.deepEqual([toolRefusal(error), limitRefusal(error), outcomeOf(error, {}).code], [{ code: told }, told, told], `${code} ${step}`);
    }
  }
  const answer = Object.assign(new SellerRefusedError(RECORD, 'private', 409), { step: 'older-ledger' });
  assert.equal(outcomeOf(answer, {}).code, 'buyer_operation_refused');
  assert.deepEqual(toolRefusal(answer), { code: 'buyer_operation_refused' });
  for (const [code, step, told] of [[RECORD, 'older-ledger', OUTDATED]]) {
    for (const error of [fault(code, step), fault(code, step, OperationError)]) {
      assert.deepEqual(toolRefusal(error), { code: told, message: plainRefusal(OUTDATED) });
    }
  }
  assert.deepEqual(toolRefusal(new OperationError(OUTDATED, 'raw')), { code: 'buyer_operation_refused' });
  assert.equal(outcomeOf(new OperationError(OUTDATED, 'raw'), {}).code, 'buyer_operation_refused');
});

test('each plain refusal has its text and no raw error', () => {
  const nothing = 'Nothing was signed or paid.', texts = {
    approval_record_full: 'The approval record on this computer is full, so no new purchase can start. Nothing was prepared, approved or paid. Nothing was lost. Finish your open purchases, then try again. A purchase that ended before its order record was sent makes room once the day of its reservation is over (UTC). If none is open, keep the record file and ask for help. Do not delete it.',
    purchase_charge_cap: `The fees and storage for this purchase would cost more than this buyer's limit. You were not asked to approve anything. ${nothing}`,
    approval_expired: `The time to answer ran out. That is not an approval. ${nothing}`,
    approval_declined: `You declined. ${nothing}`,
    approval_not_given: 'This purchase ended before anything was sent, and nothing was paid.',
    purchase_limit_missing: `No daily limit is set on this computer, so no purchase can start. In the plugin, demos_onboard_set_limit opens a page where you set it. With the separate buyer server, save your daily amount in the file limits.json in the state folder (DEMOS_STATE_DIR), as the buyer guide shows under "Set the daily limit". A limit approves no payment. You were not asked to approve anything. ${nothing}`,
    purchase_limit_damaged: `The saved daily limit on this computer is damaged or cannot be read, so no purchase can start. Move the file limits.json out of the state folder (DEMOS_STATE_DIR) and set the limit again: in the plugin on the page that demos_onboard_set_limit opens, with the separate buyer server as the buyer guide shows under "Set the daily limit". You were not asked to approve anything. ${nothing}`,
    purchase_budget_cap_exceeded: `Your daily limit does not allow this purchase now. A purchase first holds its price and up to about 39 DEM more. Try again on the next UTC day, or raise the limit that is too low: DEMOS_DAILY_CAP_DEM, which needs a restart, or the saved amount. In the plugin, demos_onboard_set_limit opens a page for the saved amount. With the separate buyer server, change it in limits.json. Raising a limit approves no payment. You were not asked to approve anything. ${nothing}`,
    approval_card_invalid: `The text to sign could not be shown in full, so you were not asked. ${nothing}`,
    seller_not_admitted: `This seller is not admitted on the test network yet, so no purchase can start. You were not asked to approve anything. ${nothing}`,
    seller_check_unavailable: `The seller could not be checked, so no purchase was started. You can try again. You were not asked to approve anything. ${nothing}`,
    approval_prompt_mismatch: `The text to sign is not the text you were shown. ${nothing}`,
    keystore_passphrase_unavailable: 'The password of your keystore could not be read. Name a file that only you can read (chmod 600) in DEMOS_KEYSTORE_PASSPHRASE_FILE, or set DEMOS_KEYSTORE_PASSPHRASE, and restart the server. The refused step opened no wallet and sent nothing.',
    approval_terminal_unavailable: 'The approval link could not be shown, because this server has no terminal. Start the app that runs it from a terminal window and try again. Without your approval nothing is paid.',
    keystore_address_unavailable: 'Your keystore could not be found or read, or it shows no public address. Check the path in DEMOS_KEYSTORE, or make a wallet first if you have not set it, and restart the server. The refused step opened no wallet and sent nothing.',
  };
  // These texts speak only of the refused step, so they need no mark.
  const always = ['approval_terminal_unavailable', 'keystore_address_unavailable', 'keystore_passphrase_unavailable'];
  for (const [code, text] of Object.entries(texts)) assert.equal(plainRefusal(code), text);
  for (const code of ['another_code', 'toString', '__proto__', '', undefined, null, {}]) assert.equal(plainRefusal(code), null);

  // Only a refusal with the explicit local proof mark says that nothing was signed or that nothing was asked. A later page answers with the same codes.
  const marked = code => markRefusalProof(new OperationError(code, 'the seller wrote this'), 'before-approval');
  for (const [code, text] of Object.entries(texts)) {
    assert.deepEqual(toolRefusal(marked(code)), { code, message: text });
    assert.deepEqual(toolRefusal(local(code)), always.includes(code) ? { code, message: text } : { code }, code);
    const purchase = saved({ history: events(...START) }).view({ clientResult: local(code), historyMark: 3 });
    assert.deepEqual([purchase.outcome.code, purchase.message], [code, always.includes(code) ? text : null]);
    // Even a marked refusal says nothing about a purchase whose history shows more or whose Approval 1 was given.
    assert.equal(saved({ history: events(...START, 'protocol_seller_session_begin_signed') }).view({ clientResult: marked(code), historyMark: 3 }).message, null);
    assert.equal(saved({ history: events(...START), protocol: { planned: {} } }).view({ clientResult: marked(code), historyMark: 3 }).message, null);
  }
  assert.equal(saved({ history: events(...START) }).view({ clientResult: marked('approval_declined'), historyMark: 3 }).message, texts.approval_declined);

  assert.deepEqual(toolRefusal(new OperationError('another_code', 'the seller wrote this')), { code: 'another_code' });
  for (const code of ['funded_purchase_unavailable', 'approval_expiry_invalid', 'directory_origin_required', 'testnet_admission_refused']) {
    assert.deepEqual(toolRefusal(Object.assign(Error('the seller wrote this'), { code })), { code });
  }
  assert.deepEqual(toolRefusal(Object.assign(Error('the seller wrote this'), { code: 'keystore_passphrase_unavailable' })), { code: 'keystore_passphrase_unavailable', message: texts.keystore_passphrase_unavailable });
  const hostile = { get code() { throw Error('the seller wrote this'); } }, seller = new SellerRefusedError('seller_unlisted', 'the seller wrote this', 409);
  for (const thrown of [Error('approval_declined'), 'approval_declined', undefined, null, 7, seller, Object.assign(Error('x'), { code: 'unlisted_plain_code' }),
    new OperationError('Not a code', 'x'), new OperationError(undefined, 'x'), hostile]) assert.deepEqual(toolRefusal(thrown), { code: 'buyer_operation_refused' });
  assert.deepEqual(toolRefusal(Object.assign(Error('x'), { code: 'purchase_wallet_blocked', details: { blockingPurchaseId: id, stage: 'payment', paying: false } })),
    { code: 'purchase_wallet_blocked', message: walletBlockedText(id, 'payment', false), blockingPurchaseId: id });
  // A seller's 409 carrying a listed outward code leaves as buyer_operation_refused, never as our local refusal.
  assert.deepEqual(toolRefusal(new SellerRefusedError('approval_declined', 'the seller wrote this', 409)), { code: 'buyer_operation_refused' });

  const blocked = { blockingPurchaseId: id, stage: 'payment', paying: false }, fields = [{ field: 'seller', problem: 'missing' }];
  assert.deepEqual(toolRefusal(new OperationError('purchase_wallet_blocked', 'x', { ...blocked, url: 'x' })), { code: 'purchase_wallet_blocked', message: walletBlockedText(id, 'payment', false), blockingPurchaseId: id });
  assert.deepEqual(toolRefusal(new OperationError('purchase_wallet_blocked', 'x', { ...blocked, blockingPurchaseId: 'https://example.invalid' })), { code: 'purchase_wallet_blocked', message: plainRefusal('purchase_wallet_blocked') });
  assert.deepEqual(toolRefusal(new OperationError('buy_input_invalid', 'x', { fields })), { code: 'buy_input_invalid', message: 'seller is missing. Nothing was signed or paid.', fields });
  assert.deepEqual(toolRefusal(new OperationError('buy_input_invalid', 'x', { fields: [{ field: 'the seller wrote this', problem: 'wrong' }] })), { code: 'buy_input_invalid' });
  // The words a caller hands over are shown as they are. An error's own words never are.
  assert.equal(saved().view({ clientResult: { code: 'unavailable', message: 'A fixed text.' } }).message, 'A fixed text.');
  assert.equal(saved().view({ clientResult: Object.assign(seller, { message: 'the seller wrote this' }) }).message, null);
});

const HELD_TEXT = 'This purchase is held, because the records about it on this computer do not match. '
  + 'Nothing more is signed or sent for it, and any amount still reserved for it stays reserved. Keep the records and see "Limits and cost" in the buyer guide. Do not buy it again.';
const GATE_STEPS = ['run-incomplete', 'orphan-settlement', 'unmatched-reservation', 'retry-exhausted',
  'payment-readback-unavailable', 'anchor-readback-unavailable', 'purchase-id-invalid'];

/** Kill a child right after it writes an open payment settlement row for `purchaseId` and before the ledger call. */
async function killOpenSettlement(t, { keystorePath, budgetDir, stateDir, purchaseId, nowMs = NOW }) {
  const source = `
    import { SpendLedger } from ${JSON.stringify(new URL('../../../dist/spend.js', import.meta.url).href)};
    import { createPurchaseJournal } from ${JSON.stringify(new URL('../../src/journal.mjs', import.meta.url).href)};
    import { createReservationLane } from ${JSON.stringify(new URL('../../src/reservation-lane.mjs', import.meta.url).href)};
    const [keystorePath, budgetDir, stateDir, purchaseId, time] = process.argv.slice(1);
    const clock = () => new Date(Number(time)), journal = createPurchaseJournal({ keystorePath });
    const ledger = new SpendLedger(budgetDir, 1000n * 1_000_000_000n, clock, stateDir);
    let stopped = false;
    const lane = createReservationLane({ ledger, clock, stopCheck: () => false, currentHistorySeq: () => 5, isVerifiedEvidence: () => true,
      journal: { ...journal, async updateUnderOwner(owner, mutator) {
        const result = await journal.updateUnderOwner(owner, mutator);
        if (!stopped) { stopped = true; process.stdout.write('written\\n'); await new Promise(resolve => setTimeout(resolve, 60_000)); }
        return result;
      } } });
    await journal.withLock(owner => lane.settleStage(owner, { purchaseId, stage: 'payment', settlementId: 'paid-' + purchaseId,
      outcome: { kind: 'executed', feeOs: 1_000_000_000n }, historySeq: 5, expectedRevision: journal.liveView().revision }));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, keystorePath, budgetDir, stateDir, purchaseId, String(nowMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const ended = once(child, 'exit');
  const [line] = await Promise.race([once(createInterface(child.stdout), 'line'), ended.then(() => { throw Error('the settlement child ended before writing'); })]);
  assert.equal(line, 'written');
  child.kill('SIGKILL');
  assert.deepEqual(await ended, [null, 'SIGKILL']);
  unlinkSync(keystorePath + '.purchase-lock');
}

test('a purchase held because its records do not match gets its own code and text', async t => {
  const heldRow = { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null };
  assert.equal(plainRefusal('purchase_held_unmatched'), HELD_TEXT);
  assert.doesNotMatch(HELD_TEXT, /nothing was (signed or )?paid/i);

  const gateError = (step, message = 'the seller wrote unmatched-reservation') => Object.assign(new Error(message), { code: 'purchase_reconciliation_incomplete', step });
  for (const step of GATE_STEPS) {
    const error = gateError(step);
    for (const earlier of [none, some]) {
      assert.deepEqual(outcomeOf(error, { earlierAttempts: earlier }),
        step === 'unmatched-reservation' ? heldRow : { class: 'unknown', code: 'purchase_reconciliation_incomplete', retry: 'resume', transportInvoked: null }, step);
    }
    assert.deepEqual(toolRefusal(error), step === 'unmatched-reservation' ? { code: 'purchase_held_unmatched', message: HELD_TEXT } : { code: 'purchase_reconciliation_incomplete' }, step);
  }
  assert.ok(Object.isFrozen(outcomeOf(gateError('unmatched-reservation'), { earlierAttempts: none })));

  // Another code with the same step, a message naming the step alone, and a hostile step getter are not mapped.
  for (const unmapped of [
    Object.assign(new Error('x'), { code: 'another_code', step: 'unmatched-reservation' }),
    Object.assign(new OperationError('another_code', 'x'), { step: 'unmatched-reservation' }),
    Object.assign(new Error('unmatched-reservation'), { code: 'purchase_reconciliation_incomplete' }),
    new Error('purchase_reconciliation_incomplete unmatched-reservation'),
  ]) {
    assert.notEqual(outcomeOf(unmapped, { earlierAttempts: none }).code, 'purchase_held_unmatched');
    assert.notEqual(outcomeOf(unmapped, { earlierAttempts: some }).code, 'purchase_held_unmatched');
    assert.notEqual(toolRefusal(unmapped).code, 'purchase_held_unmatched');
  }
  const hostile = { code: 'purchase_reconciliation_incomplete', get step() { throw Error('hostile'); } };
  assert.deepEqual(toolRefusal(hostile), { code: 'buyer_operation_refused' });

  // The hold wins over a recorded suspension, stop reason and closed re-approval.
  const suspended = { recordedSuspension: { id: 'TEST', cause: 'seller_stopped', path: '/', at: '' }, stopReason: 'kill', reapprovalRequired: true, reapprovalClosed: true };
  assert.deepEqual(outcomeOf(gateError('unmatched-reservation'), { earlierAttempts: some, context: suspended }), heldRow);
  const view = saved({ protocol: { sellerSuspension: suspended.recordedSuspension }, history: events(...START, 'seller_suspended') }).view({ clientResult: gateError('unmatched-reservation') });
  assert.deepEqual([view.outcome, view.next, view.message], [heldRow, 'none', HELD_TEXT]);

  // A held purchase with retained session_gone_reapprove has no next step, also not re-approve.
  const lost = [...events(...START, 'protocol_seller_session_begin_signed'), { seq: 5, at: '', type: 'seller_request_failed', data: { code: 'session_gone_reapprove' } }];
  for (const [label, heldStep, input] of [
    ['durable held view with session_gone_reapprove', () => 'unmatched-reservation', undefined],
    ['held gate refusal with session_gone_reapprove', () => null, { clientResult: gateError('unmatched-reservation') }],
  ]) {
    const heldView = saved({ history: lost, heldStep }).view(input);
    assert.deepEqual([heldView.outcome, heldView.next, heldView.message], [heldRow, 'none', HELD_TEXT], label);
  }

  // A hold takes precedence over the step and its message.
  const heldDurable = saved({ heldStep: () => 'unmatched-reservation' });
  const stepOk = heldDurable.view({ clientResult: { answerClass: 'result' }, historyMark: 0 });
  assert.deepEqual([stepOk.outcome, stepOk.next, stepOk.message], [heldRow, 'none', HELD_TEXT]);
  const stepCaller = heldDurable.view({ clientResult: { code: 'unavailable', message: 'A fixed text.' } });
  assert.deepEqual([stepCaller.outcome, stepCaller.next, stepCaller.message], [heldRow, 'none', HELD_TEXT]);
  const stepStopped = heldDurable.view({ clientResult: local('writes_stopped') });
  assert.deepEqual([stepStopped.outcome, stepStopped.next, stepStopped.message], [heldRow, 'none', HELD_TEXT]);

  // Words of a seller never make a hold: not the code and step of the gate, and not the code of the hold itself.
  const sellers = Object.assign(new SellerRefusedError('purchase_reconciliation_incomplete', 'the seller wrote this', 409), { step: 'unmatched-reservation' });
  assert.deepEqual([outcomeOf(sellers, { earlierAttempts: none }).code, toolRefusal(sellers)], ['buyer_operation_refused', { code: 'buyer_operation_refused' }]);
  const claimed = saved().view({ clientResult: { answerClass: 'held', code: 'purchase_held_unmatched' }, historyMark: 1 });
  assert.deepEqual([claimed.outcome.transportInvoked, claimed.message], [true, null]);

  // A seller's held answer with the same code has transportInvoked: true and never gets the local held text or overrides a saved ending.
  const sellerHeld = saved().view({ clientResult: { answerClass: 'held', code: 'purchase_held_unmatched' } });
  assert.deepEqual(sellerHeld.outcome, { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: true });
  assert.equal(sellerHeld.message, null);
  const sellerHeldEnded = saved({ status: 'cancelled' }).view({ clientResult: { answerClass: 'held', code: 'purchase_held_unmatched' } });
  assert.deepEqual(sellerHeldEnded.outcome, { class: 'readback-only', code: 'cancelled_unpaid', retry: 'none', transportInvoked: false });
  assert.equal(sellerHeldEnded.next, 'none');
  assert.notEqual(sellerHeldEnded.message, HELD_TEXT);

  // Real reconciliation after a full run on killed A and matched B, through a real step frame.
  const DEM = 1_000_000_000n, dir = mkdtempSync(join(tmpdir(), 'outcomes-held-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keystorePath = join(dir, 'wallet'), budgetDir = keystorePath + '.purchase-budget', stateDir = join(dir, 'state');
  writeFileSync(keystorePath, 'fixture');
  mkdirSync(budgetDir);
  mkdirSync(stateDir);
  const clock = () => new Date(NOW), A = 'pur_' + 'a'.repeat(16), B = 'pur_' + 'b'.repeat(16), payee = '0x' + 'a'.repeat(64);
  new SpendLedger(stateDir, 1000n * DEM, clock).setUserLimit(1000n * DEM);
  const setupJournal = createPurchaseJournal({ keystorePath });
  await setupJournal.open();
  const setupLedger = new SpendLedger(budgetDir, 1000n * DEM, clock, stateDir);
  const setupLane = createReservationLane({ ledger: setupLedger, journal: setupJournal, clock, stopCheck: () => false, currentHistorySeq: () => 5, isVerifiedEvidence: () => true });
  await setupJournal.withLock(async owner => {
    for (const pid of [A, B]) {
      await setupLane.reserveForPurchase(owner, { purchaseId: pid, priceOs: DEM, storageReserveOs: 2n * DEM });
      await setupLane.bindReservedWrite(owner, { purchaseId: pid, stage: 'anchor', operationId: pid, reservedWriteId: 'a'.repeat(64) });
      await setupLane.bindReservedWrite(owner, { purchaseId: pid, stage: 'payment', operationId: pid, reservedWriteId: `dem-transfer:${pid}:7` });
    }
  });
  const ledgerBefore = readFileSync(join(budgetDir, 'spend-ledger.json'));
  await killOpenSettlement(t, { keystorePath, budgetDir, stateDir, purchaseId: A });
  assert.deepEqual(readFileSync(join(budgetDir, 'spend-ledger.json')), ledgerBefore);

  const journal = createPurchaseJournal({ keystorePath }), ledger = new SpendLedger(budgetDir, 1000n * DEM, clock, stateDir);
  const opOf = pid => ({ id: pid, status: 'awaiting_approval', createdAt: new Date(NOW - 1000).toISOString(), expiresAt: new Date(NOW + 60_000).toISOString(),
    terms: { protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1' }, seller: { payee }, price: { amount: '1', amountOs: String(DEM) }, domain: { chainIdentity: 'TEST-chain' } },
    state: { protocol: { stage: 'payment' } } });
  const recReaders = { operation: opOf, history: () => events(...START), withEffectHistory: async (_, __, work) => work({ readChecked: async () => [] }),
    passiveVerification: async () => { throw Error('node read'); } };
  const settlementEvidence = createSettlementEvidence({ readers: recReaders, journal, ledger });
  const lane = createReservationLane({ ledger, journal, clock, stopCheck: () => false,
    currentHistorySeq: settlementEvidence.currentHistorySeq, isVerifiedEvidence: settlementEvidence.isVerifiedEvidence });
  const reconciliation = createReconciliation({ journal, ledger, lane, readers: recReaders, settlementEvidence, clock: { now: () => NOW } });
  await journal.withLock(owner => reconciliation.run(owner));
  assert.deepEqual([reconciliation.heldStep(A), reconciliation.heldStep(B)], ['unmatched-reservation', null]);

  const trace = [], counts = { pages: 0, keys: 0, signatures: 0, sends: 0 };
  const runStep = createStepFrame({
    journal, clock: { now: () => NOW },
    gates: createPurchaseGates({ service: { prepare() {}, cancel() {} }, journal, assertPayeeAllowed: () => {} }),
    reconciliation: { requireReconciled(pid) { trace.push(['reconcile', pid]); return reconciliation.requireReconciled(pid); } },
    readers: { operation: opOf, history(pid) { trace.push(['history', pid]); return events(...START); }, token: () => 'token' },
    lane: { coverage(input) { trace.push(['coverage', input.stage]); return lane.coverage(input); },
      registerStep(owner, input) { trace.push(['register', input.purchaseId]); return lane.registerStep(owner, input); } },
    guard: { beginStep() { trace.push(['guard']); return { end() { trace.push(['end']); } }; } },
    async walletFor() { counts.keys++; trace.push(['wallet']); return { close() { trace.push(['close']); } }; },
  });
  const stepFor = pid => ({
    purchaseId: pid, operationId: `step-${pid}`, priceOs: DEM, stages: ['payment'], deadlineAt: NOW + 60_000, approval: 2,
    preflight({ deadlineAt }) { trace.push(['preflight', pid]); return { deadlineAt }; },
    async record({ operation }) { trace.push(['record', pid]); return { operation }; },
    async work() { counts.pages++; counts.signatures++; counts.sends++; trace.push(['work', pid]); return 'worked'; },
  });

  let caught;
  try { await runStep(stepFor(A)); } catch (error) { caught = error; }
  assert.ok(caught, 'held purchase A must be refused by the step frame');
  assert.deepEqual(trace, [['reconcile', A]]);
  assert.deepEqual(counts, { pages: 0, keys: 0, signatures: 0, sends: 0 });
  assert.deepEqual(outcomeOf(caught, { earlierAttempts: none }), heldRow);
  assert.deepEqual(outcomeOf(caught, { earlierAttempts: some }), heldRow);
  assert.deepEqual(toolRefusal(caught), { code: 'purchase_held_unmatched', message: HELD_TEXT });

  // Matched B passes the gate and reaches the history mark and work.
  trace.length = 0;
  assert.equal(await runStep(stepFor(B)), 'worked');
  assert.deepEqual(trace.slice(0, 4), [['reconcile', B], ['history', B], ['preflight', B], ['record', B]]);

  // Direct outcomeOf check.
  assert.deepEqual(
    outcomeOf({ code: 'agreement_pending' }, { earlierAttempts: { possibleDispatch: false, retainedWork: false }, context: { heldStep: 'unmatched-reservation' } }),
    { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null },
  );

  // Live heldStep lookup in createPurchaseViewMapper: before hold -> held -> after close.
  let currentStep = null;
  const operation = {
    id, status: 'awaiting_approval', createdAt: new Date(10_000).toISOString(), expiresAt: new Date(60_000).toISOString(),
    terms: { domain: { chainIdentity: 'b'.repeat(64) } }, state: { protocol: { stage: 'agreement-anchored', planned: {} } },
  };
  const map = createPurchaseViewMapper({
    readers: { operation: () => operation, history: () => [{ seq: 1, type: 'created', data: {} }] },
    guard: {}, guards: { effectsStoppedReason: () => null }, clock: { now: () => 20_000 },
    handoffTtlMs: 86_400_000, outcomeOf, heldStep: asked => (asked === id ? currentStep : null),
  });
  const before = map(operation);
  assert.notEqual(before.outcome.code, 'purchase_held_unmatched');
  assert.equal(before.message, null);

  currentStep = 'unmatched-reservation';
  const held = map(operation);
  assert.deepEqual(held.outcome, { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null });
  assert.equal(held.next, 'none');
  assert.equal(held.message, HELD_TEXT);

  // Another step name does not map to purchase_held_unmatched.
  currentStep = 'anchor-readback-unavailable';
  assert.notEqual(map(operation).outcome.code, 'purchase_held_unmatched');

  // After close, heldStep returns null and the view maps normally again.
  currentStep = null;
  assert.deepEqual(map(operation), before);
});

test('an open purchase never answers retry explicit-new, and its view offers no continuation', () => {
  const cases = [
    ['not-sent', new SellerTlsUnusableError('private'), { class: 'not-started', code: 'seller_tls_unusable', cause: 'tls', transportInvoked: false }],
    ['not-started', { answerClass: 'not-started', code: 'seller_not_ready' }, { class: 'not-started', code: 'seller_not_ready', transportInvoked: true }],
    ['failed-bootstrap', { answerClass: 'failed-bootstrap', code: 'seller_not_ready' }, { class: 'refused', code: 'buyer_operation_refused', transportInvoked: true }],
  ];
  for (const [name, given, expected] of cases) {
    assert.deepEqual(outcome(given, none, { purchaseEnded: false }), { ...expected, retry: 'resume' }, `${name} open in outcomeOf`);
    assert.deepEqual(outcome(given, none, { purchaseEnded: true }), { ...expected, retry: 'explicit-new' }, `${name} ended in outcomeOf`);
    const openView = saved({ status: 'agreement_pending', history: events(...START) }).view({ clientResult: given, historyMark: 3 });
    assert.deepEqual([openView.outcome, openView.next], [{ ...expected, retry: 'none' }, 'none'], `${name} open view`);
    const endedView = saved({ status: 'agreement_rejected', history: events(...START) }).view({ clientResult: given, historyMark: 3 });
    assert.deepEqual([endedView.outcome, endedView.next], [{ ...expected, retry: 'explicit-new' }, 'none'], `${name} ended view`);
  }
  const later = { answerClass: 'not-started', code: 'seller_not_ready' };
  for (const [purchaseEnded, retry] of [[undefined, 'resume'], [false, 'resume'], [true, 'explicit-new']]) assert.equal(outcome(later, some, { purchaseEnded }).retry, retry, `earlier work, ended ${purchaseEnded}`);
});

test('an ended purchase with a recorded suspension shows its end and offers no resume', () => {
  const protocol = { sellerSuspension: { id: 'TEST', cause: 'seller_stopped', path: '/', at: '' } }, history = events(...START, 'seller_suspended');
  const shown = purchase => {
    const { outcome: { class: cls, code, retry }, next } = saved({ history, ...purchase, protocol: { ...protocol, ...purchase.protocol } }).view();
    return [cls, code, retry, next];
  };
  for (const status of ['payment_failed', 'payment_mismatch', 'terms_changed', 'superseded', 'agreement_rejected']) assert.deepEqual(shown({ status }), ['readback-only', status, 'none', 'none']);
  assert.deepEqual(shown({ status: 'settled_verified', protocol: { stage: 'delivery-rejected' } }), ['readback-only', 'settled_verified', 'none', 'none']);
  for (const status of ['agreement_pending', 'awaiting_approval', 'payment_uncertain']) assert.deepEqual(shown({ status }), ['suspended', 'seller_stopped', 'none', 'none']);
});

const RECORD = '1:anchor-create', PAY = '2:payment', LATER = NOW + 60_000;
/** The answer about a purchase after `change` changed one of its saved records. */
async function told(given, records, change = () => {}, view = saved(given).view()) {
  const { operation } = saved(given), read = { operation, heldStep: null, history: given.history, snapshot: structuredClone(records) };
  change(read, read.snapshot, operation.state.protocol);
  const answer = await sayStart(view, async () => { if (read.isLost) throw local('purchase_journal_unreadable'); return read; });
  assert.deepEqual([{ ...answer, message: view.message }, ownStartTexts(answer), ownStartTexts({ ...answer })], [view, answer === view ? [] : [answer.message], []]);
  return answer.message;
}
test('an unfinished Start says that nobody was paid only while no saved record shows a payment, and names a time only while its order record was never claimed', async () => {
  const given = { history: events(...START) }, view = nameKept(saved(given).view(), true);
  const records = { entries: { [id]: { agreementAnchor: 'approved', payment: 'approved' } }, approvals: { [id]: { 1: {} } }, useIntents: { [id]: { [RECORD]: { writeState: 'approved' } } } };
  const after = change => told(given, records, change, view), clear = snapshot => { for (const name of Object.keys(snapshot)) delete snapshot[name]; };
  assert.equal(view.message, KEPT);
  assert.equal(await after(), unclaimedText(LATER));
  assert.equal(await after((_read, snapshot) => clear(snapshot)), unclaimedText(LATER));
  for (const [name, change, expected = CLAIMED_TEXT] of [
    ['the client has the record as claimed', (_read, _snapshot, protocol) => { protocol.walletAnchorClaimed = true; }],
    ['the client has an Agreement', (_read, _snapshot, protocol) => { protocol.agreement = {}; }],
    ['the journal has the record as issued', (_read, { useIntents }) => { useIntents[id][RECORD].writeState = 'issued'; }, OPEN_CLAIM_TEXT],
    ['the entry has the record as issued', (_read, { entries }) => { entries[id].agreementAnchor = 'issued'; }],
    ['the saved end is no whole time', ({ operation }) => { operation.expiresAt = 'soon'; }],
    ['the saved end has another form', ({ operation }) => { operation.expiresAt = operation.expiresAt.replace('Z', '+00:00'); }],
  ]) assert.equal(await after(change), expected, name);
  const withEvent = type => read => { read.history = [...read.history, ...events(type)]; };
  for (const [name, change] of Object.entries({
    'the client has issued a payment': (_read, _snapshot, protocol) => { protocol.nativePaymentLaneIssued = true; },
    'the payment has an approval': (_read, { approvals }) => { approvals[id][2] = {}; },
    'the payment has a slot': (_read, { useIntents }) => { useIntents[id][PAY] = { writeState: 'approved' }; },
    ...Object.fromEntries(['issued', 'done', 'failed'].map(payment => [`the entry has the payment as ${payment}`, (_read, { entries }) => { entries[id].payment = payment; }])),
    ...Object.fromEntries(['payment_handoff', 'protocol_native_wallet_guard_issued', 'protocol_native_transfer_observed', 'broadcast_reported', 'payment_uncertain'].map(type => [type, withEvent(type)])),
    'another saved status': ({ operation }) => { operation.status = 'awaiting_approval'; },
    'no history': read => { read.history = []; }, 'an unreadable history': read => { read.history = null; }, 'unreadable records': read => { read.isLost = true; },
  })) assert.equal(await after(change), KEPT, name);
  const stopped = { ...view, outcome: { ...view.outcome, code: 'writes_stopped' } };
  assert.equal(await told(given, records, () => {}, stopped), KEPT, 'a stop');
});

test('an ended purchase says that its order record was not sent only when both amounts were freed on the proof of that', async () => {
  const given = { status: 'cancelled', protocol: { walletAnchor: {} }, history: events(...START, 'cancelled') };
  const records = { settlementIntents: ['anchor', 'payment'].map(stage => ({ purchaseId: id, stage, state: 'done', release: true, settlementId: `unsent:${stage}:7` })) };
  assert.equal(await told(given, records), unsentText(id));
  for (const [name, change] of Object.entries({
    'the client has the record as claimed': (_read, _snapshot, protocol) => { protocol.walletAnchorClaimed = true; },
    'only one amount': (_read, { settlementIntents }) => { settlementIntents.pop(); },
    'a release that is not finished': (_read, { settlementIntents }) => { settlementIntents[0].state = 'open'; },
    'a settlement that frees nothing': (_read, { settlementIntents }) => { settlementIntents[1].release = false; },
    'a release for another reason': (_read, { settlementIntents }) => { settlementIntents[1].settlementId = 'closed:payment:7'; },
    'the release of another purchase': (_read, { settlementIntents }) => { settlementIntents[0].purchaseId = 'pur_' + '2'.repeat(16); },
    'unreadable records': read => { read.isLost = true; },
  })) assert.equal(await told(given, records, change), unknownText(id), name);
});

test('an ended purchase whose claimed order record the journal has as never sent says so, with and without an amount that stays reserved', async () => {
  const given = { status: 'cancelled', protocol: { walletAnchor: {}, walletAnchorClaimed: true }, history: events(...START, 'cancelled') };
  const records = { useIntents: { [id]: { [RECORD]: { writeState: 'unsent', closed: false } } } }, kept = nameKept(saved(given).view(), true);
  const both = async change => [await told(given, records, change), await told(given, records, change, kept)];
  assert.equal(kept.message, `${unknownText(id)} ${KEPT}`);
  assert.deepEqual(await both(), [unsentText(id), `${unsentText(id)} ${KEPT}`]);
  assert.deepEqual(await both((_read, { useIntents }) => { useIntents[id][RECORD].closed = true; }), [unsentText(id), `${unsentText(id)} ${KEPT}`]);
  const blocked = `Purchase ${id} has ended. The seller was not paid. It is not known whether its order record was sent to the network. If its dacs_buy call is still running, wait for it. If the purchase is still open after that, restart this server and call dacs_buy with its purchase ID. If the answer stays unknown, the wallet stays blocked. You can buy with another wallet.`;
  for (const change of [
    (_read, { useIntents }) => { useIntents[id][RECORD].writeState = 'claimed'; },
    (read, { useIntents }) => { useIntents[id][RECORD].closed = true; read.heldStep = 'anchor-readback-unavailable'; },
    read => { read.isUnchecked = true; },
  ]) assert.deepEqual(await both(change), [blocked, `${blocked} ${KEPT}`]);
  for (const [name, change] of Object.entries({
    ...Object.fromEntries(['approved', 'issued', undefined].map(state => [`the record as ${state}`, (_read, { useIntents }) => { useIntents[id][RECORD].writeState = state; }])),
    'no record': (_read, { useIntents }) => { delete useIntents[id]; },
    'the record of another purchase': (_read, { useIntents }) => { useIntents['pur_' + '2'.repeat(16)] = useIntents[id]; delete useIntents[id]; },
    'the client has an Agreement': (_read, _snapshot, protocol) => { protocol.agreement = {}; },
    'the client has a receipt of the record': (_read, _snapshot, protocol) => { protocol.walletAnchorReceipt = {}; },
    'unreadable records': read => { read.isLost = true; },
  })) assert.deepEqual(await both(change), [unknownText(id), `${unknownText(id)} ${KEPT}`], name);
});

test('a purchase that ended as agreement_rejected says on the same two proofs that its order record was not sent, and otherwise keeps its answer', async () => {
  const given = { status: 'agreement_rejected', protocol: { walletAnchor: {}, walletAnchorClaimed: true }, history: events(...START) };
  const unsent = { useIntents: { [id]: { [RECORD]: { writeState: 'unsent', closed: true } } } }, plain = saved(given).view(), kept = nameKept(plain, true);
  const freed = { settlementIntents: ['anchor', 'payment'].map(stage => ({ purchaseId: id, stage, state: 'done', release: true, settlementId: `unsent:${stage}:7` })) };
  const both = async (change, records = unsent) => [await told(given, records, change), await told(given, records, change, kept)], said = [unsentText(id), `${unsentText(id)} ${KEPT}`];
  assert.deepEqual([plain.message, kept.message], [null, KEPT]);
  assert.deepEqual(await both(), said);
  assert.deepEqual(await both((_read, _snapshot, protocol) => { delete protocol.walletAnchorClaimed; }, freed), said);
  const withEvent = type => read => { read.history = [...read.history, ...events(type)]; };
  const blocked = `Purchase ${id} has ended. The seller was not paid. It is not known whether its order record was sent to the network. If its dacs_buy call is still running, wait for it. If the purchase is still open after that, restart this server and call dacs_buy with its purchase ID. If the answer stays unknown, the wallet stays blocked. You can buy with another wallet.`;
  for (const change of [
    (_read, { useIntents }) => { useIntents[id][RECORD].writeState = 'claimed'; },
    (read, { useIntents }) => { useIntents[id][RECORD].closed = true; read.heldStep = 'anchor-readback-unavailable'; },
    read => { read.isUnchecked = true; },
  ]) assert.deepEqual(await both(change), [blocked, `${blocked} ${KEPT}`]);
  for (const [name, change] of Object.entries({
    ...Object.fromEntries(['approved', 'issued', undefined].map(state => [`the record as ${state}`, (_read, { useIntents }) => { useIntents[id][RECORD].writeState = state; }])),
    'no record': (_read, { useIntents }) => { delete useIntents[id]; },
    'the client has no order record': (_read, _snapshot, protocol) => { delete protocol.walletAnchor; },
    'the client has an Agreement': (_read, _snapshot, protocol) => { protocol.agreement = {}; },
    'the client has a receipt of the record': (_read, _snapshot, protocol) => { protocol.walletAnchorReceipt = {}; },
    'the client has issued a payment': (_read, _snapshot, protocol) => { protocol.nativePaymentLaneIssued = true; },
    ...Object.fromEntries(['protocol_native_wallet_guard_issued', 'broadcast_reported', 'payment_uncertain'].map(type => [type, withEvent(type)])),
    'an unreadable history': read => { read.history = null; }, 'unreadable records': read => { read.isLost = true; },
  })) assert.deepEqual(await both(change), [null, KEPT], name);
  const other = { ...plain, message: 'another text' }, stopped = { ...kept, outcome: { ...kept.outcome, code: 'writes_stopped' } };
  assert.deepEqual([await told(given, unsent, () => {}, other), await told(given, unsent, () => {}, stopped)], ['another text', KEPT]);
});

test('a definite seller refusal uses the general code before interpreting local states', () => {
  for (const code of ['writes_stopped', 'seller_delegation_expired', 'session_gone_reapprove', 'not_found']) {
    const context = { knownPurchase: true, handoffExpired: true };
    assert.deepEqual(outcome({ answerClass: 'definite', code }, none, context),
      { class: 'refused', code: 'buyer_operation_refused', retry: 'none', transportInvoked: true });
    assert.deepEqual(outcome({ answerClass: 'definite', code }, some, context),
      { class: 'unknown', code: 'buyer_operation_refused', retry: 'resume', transportInvoked: true });
  }
});
