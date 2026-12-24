// What an answer, a refusal or a saved purchase means for the buyer. The purchases here are plain objects and the history is a list:
// nothing is opened, signed or sent. The view tests use the real mapper.
import assert from 'node:assert/strict';
import test from 'node:test';
import { OperationError, PURCHASE_STATUS_HELP, SellerRefusedError, SellerTlsUnusableError, SellerUnavailableError } from '@kynesyslabs/dacs-client';
import { createPurchaseViewMapper } from '../../src/buyer-adapter.mjs';
import { earlierAttemptsOf, endingOf, limitRefusal, OUTCOME_CLASSES, outcomeOf, plainRefusal, toolRefusal } from '../../src/outcomes.mjs';
import { walletBlockedText } from '../../src/purchase-gates.mjs';
import { PURCHASE_HANDOFF_TTL_MS } from '../../src/purchase-store.mjs';
import { markRefusalProof } from '../../src/seller-output.mjs';

const NOW = 1_900_000_000_000, id = 'pur_' + '1'.repeat(16), STOP_CODES = ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout'];
const none = { possibleDispatch: false, retainedWork: false }, some = { possibleDispatch: true, retainedWork: true };
const events = (...types) => types.map((type, at) => ({ seq: at + 1, at: '', type, data: {} }));
const local = code => new OperationError(code, 'a private message');
const outcome = (given, earlierAttempts = none, context) => outcomeOf(given, { earlierAttempts, context });
const START = ['created', 'agreement_pending', 'protocol_seller_session_begin_requested'];

/** A saved purchase and the real mapper over it. `renewal` is what the approval guard knows about a renewed approval. */
function saved({ status = 'agreement_pending', protocol = {}, history = events('created'), createdAt = NOW - 1000, expiresAt = NOW + 60_000, renewal, stopReason = null } = {}) {
  const operation = { id, status, createdAt: new Date(createdAt).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
    terms: { protocol: {}, domain: { chainIdentity: 'TEST-chain' } }, state: { protocol: { stage: 'identity', ...protocol } } };
  const readers = { history: () => { if (history instanceof Error) throw history; return history; } };
  const guard = { reapproval() { if (renewal === undefined) throw Error('no live owner'); return renewal; } };
  const map = createPurchaseViewMapper({ readers, guard, guards: { effectsStoppedReason: () => stopReason }, clock: { now: () => NOW }, handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, outcomeOf });
  return { operation, view: input => map(operation, input) };
}

test('every client answer class, an absent class and an unknown class map to the stated class, code, cause, retry and transportInvoked', () => {
  for (const [answerClass, cls, retry, transportInvoked] of [
    ['result', 'result', 'none', true], ['progress', 'progress', 'resume', true], ['unknown', 'unknown', 'resume', null], ['suspended', 'suspended', 'resume', true],
    ['held', 'held', 'resume', true], ['readback-only', 'readback-only', 'none', true], ['not-started', 'not-started', 'explicit-new', true],
    ['not-sent', 'not-started', 'explicit-new', false], ['definite', 'refused', 'none', true], ['failed-bootstrap', 'refused', 'explicit-new', true],
    [undefined, 'unknown', 'resume', null], ['settled', 'unknown', 'resume', null], ['toString', 'unknown', 'resume', null], [7, 'unknown', 'resume', null],
  ]) {
    assert.deepEqual(outcome({ answerClass, code: 'a_code' }), { class: cls, code: 'a_code', retry, transportInvoked }, String(answerClass));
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
  assert.deepEqual(outcome(refusal), { class: 'refused', code: 'payee_unknown', retry: 'none', transportInvoked: true });

  // A missing code and one that is not a plain word become the one closed code.
  for (const code of [undefined, null, 7, '', 'Send it to 0x1', 'https://seller.example.invalid/a', 'a'.repeat(65), 'a\nb', { toString: () => 'a_code' }]) {
    assert.equal(outcome({ answerClass: 'definite', code }).code, 'buyer_operation_refused', String(code));
  }
  for (const given of [undefined, null, 'text', Error('text')]) assert.deepEqual(outcome(given), { class: 'unknown', code: 'buyer_operation_refused', retry: 'resume', transportInvoked: null });
});

test('a definite or failed-bootstrap answer is refused only when no earlier work exists', () => {
  for (const [answerClass, retry] of [['definite', 'none'], ['failed-bootstrap', 'explicit-new']]) {
    const given = { answerClass, code: 'a_code' };
    assert.deepEqual(outcome(given), { class: 'refused', code: 'a_code', retry, transportInvoked: true });
    for (const earlier of [some, { ...none, possibleDispatch: true }, { ...none, retainedWork: true }, {}, undefined, null]) {
      assert.deepEqual(outcomeOf(given, { earlierAttempts: earlier }), { class: 'unknown', code: 'a_code', retry: 'resume', transportInvoked: true });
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
  assert.deepEqual(outcome({ answerClass: 'definite', code: 'writes_stopped' }, none, { stopReason: 'kill' }), { class: 'refused', code: 'writes_stopped', retry: 'none', transportInvoked: true });
});

test('a recorded suspension wins over a resolving method, and the delegation, handoff and re-approval rows map to readback-only with the stated retry and next', () => {
  const suspension = (cause, more) => ({ sellerSuspension: { id: 'TEST', cause, path: '/', at: '' }, ...more }), worked = events(...START, 'seller_suspended');
  for (const [cause, code] of [...STOP_CODES.map(stop => [stop, 'writes_stopped']), ['seller_stopped', 'seller_stopped'], ['explicit_resume_required', 'explicit_resume_required'],
    ['operation_suspended', 'operation_suspended'], ['profile_not_admitted', 'profile_not_admitted'], ['pay 0x1 instead', 'operation_suspended']]) {
    for (const input of [undefined, { clientResult: { answerClass: 'result' }, historyMark: 0 }, { clientResult: local('writes_stopped') }, { clientResult: local('session_gone_reapprove') }]) {
      const { outcome: { transportInvoked, ...mapped }, next, message } = saved({ protocol: suspension(cause), history: worked, stopReason: 'kill' }).view(input);
      assert.deepEqual(mapped, { class: 'suspended', code, ...(code === 'operation_suspended' && cause !== code ? {} : { cause }), retry: 'resume' });
      assert.equal(transportInvoked, input?.clientResult.answerClass ? true : null);
      assert.deepEqual([next, message], ['resume', null]);
    }
  }

  // "Not found" ends a known purchase only when the time to hand it over has really passed.
  const old = { createdAt: NOW - PURCHASE_HANDOFF_TTL_MS, history: worked }, asked = { clientResult: local('not_found'), historyMark: 4 };
  const rows = (purchase, input) => { const { outcome: { class: cls, code, retry }, next } = saved(purchase).view(input); return [cls, code, retry, next]; };
  assert.deepEqual(rows(old, asked), ['readback-only', 'not_found', 'none', 'none']);
  assert.deepEqual(rows({ ...old, createdAt: old.createdAt + 1 }, asked), ['unknown', 'not_found', 'resume', 'resume']);
  assert.deepEqual(rows({ createdAt: old.createdAt + 1 }, { clientResult: local('not_found'), historyMark: 1 }), ['refused', 'not_found', 'none', 'none']);
  assert.equal(outcome(local('not_found'), some, { handoffExpired: true }).class, 'unknown', 'an unknown purchase');

  for (const code of ['seller_delegation_expiring', 'seller_delegation_expiring_payment_unresolved', 'seller_delegation_expired']) {
    assert.deepEqual(rows({ history: worked }, { clientResult: local(code) }), ['readback-only', code, 'none', 'none']);
    assert.equal(outcome(local(code), some).transportInvoked, null);
    assert.equal(rows({ history: worked, protocol: suspension('seller_stopped') }, { clientResult: local(code) })[0], 'suspended');
  }
  assert.deepEqual(rows({ history: worked }, { clientResult: local('session_gone_reapprove') }), ['readback-only', 'session_gone_reapprove', 'resume', 're-approve']);
  for (const context of [{ reapprovalRequired: true }, { reapprovalClosed: true }]) assert.equal(outcome(local('unavailable'), some, context).class, 'unknown');
  assert.deepEqual(outcome(local('unavailable'), some, { reapprovalRequired: true, reapprovalClosed: true }), { class: 'readback-only', code: 'unavailable', retry: 'resume', transportInvoked: null });
});

test('retained recovery evidence or an invalid required approval gives readback-only with next re-approve', () => {
  const lost = [...events(...START, 'protocol_seller_session_begin_signed'), { seq: 5, at: '', type: 'seller_request_failed', data: { code: 'session_gone_reapprove' } }];
  const sessionPublicKey = 'a'.repeat(64), protocol = { sessionDelegation: { payload: { sessionPublicKey } } };
  const open = { round: 1, sessionPublicKey, expiresAt: NOW + 1, open: true };
  const rows = (purchase, input) => { const { outcome: { class: cls, code, retry }, next } = saved({ history: lost, protocol, ...purchase }).view(input); return [cls, code, retry, next]; };
  const again = ['readback-only', 'session_gone_reapprove', 'resume', 're-approve'];
  for (const [name, renewal] of Object.entries({ 'outside a step': undefined, missing: null, closed: { ...open, open: false }, expired: { ...open, expiresAt: NOW }, 'another key': { ...open, sessionPublicKey: 'b'.repeat(64) } })) {
    assert.deepEqual(rows({ renewal }), again, name);
    assert.deepEqual(rows({ renewal }, { clientResult: { answerClass: 'unknown', code: 'unavailable' } }), ['readback-only', 'unavailable', 'resume', 're-approve'], name);
  }
  assert.deepEqual(rows({ renewal: open }), ['unknown', 'purchase_in_progress', 'resume', 'resume'], 'the renewed approval is open');
  assert.deepEqual(rows({ renewal: open }, { clientResult: local('session_gone_reapprove') }), again, 'the client says so now');
  // A stop keeps its own class and code, and still names the renewal.
  assert.deepEqual(rows({}, { clientResult: local('writes_stopped') }), ['held', 'writes_stopped', 'resume', 're-approve']);
  const withCode = code => [...lost.slice(0, 4), { ...lost[4], data: { code } }];
  for (const code of ['seller_delegation_expired', 'seller_delegation_expiring']) assert.deepEqual(rows({ history: withCode(code) }), ['readback-only', code, 'none', 'none']);
  assert.deepEqual(rows({ protocol: { ...protocol, sellerSuspension: { cause: 'seller_stopped' } } }), ['suspended', 'seller_stopped', 'resume', 'resume']);
  // The same unfinished purchase without that record, also after a restart, says nothing about the seller's key. A saved refusal is no refusal here.
  for (const code of ['agreement_refused', 'writes_stopped', undefined]) for (const renewal of [undefined, null]) {
    assert.deepEqual(rows({ history: withCode(code), renewal }), ['unknown', 'purchase_in_progress', 'resume', 'resume']);
  }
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

test('an error raised on this computer after a step began its work is never a refusal, whatever its class', () => {
  const plain = code => Object.assign(Error(code), { code }), caller = code => ({ code }), unknown = code => ({ answerClass: 'settled', code }), left = events(...START, 'protocol_seller_session_begin_signed');
  for (const raise of [local, plain, caller, unknown]) for (const historyMark of [3, 4]) {
    const seen = code => { const { outcome: found, next } = saved({ history: left }).view({ clientResult: raise(code), historyMark }); return { ...found, next }; };
    assert.deepEqual(seen('writes_stopped'), { class: 'held', code: 'writes_stopped', retry: 'resume', transportInvoked: null, next: 'resume' });
    assert.deepEqual(seen('approval_local_changed'), { class: 'unknown', code: 'approval_local_changed', retry: 'resume', transportInvoked: null, next: 'resume' });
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
  assert.equal(outcomeOf(answer, {}).code, RECORD);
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
    approval_record_full: 'The approval record on this computer is full, so no new purchase can start. Nothing was prepared, approved or paid. Finish or cancel your open purchases, then try again. If none is open, keep the record file and ask for help. Do not delete it.',
    purchase_charge_cap: `The fees and storage for this purchase would cost more than this buyer's limit. You were not asked to approve anything. ${nothing}`,
    approval_expired: `You did not answer in time. That is not an approval. ${nothing}`,
    approval_declined: `You declined. ${nothing}`,
    approval_not_given: 'This purchase ended before anything was sent, and nothing was paid.',
    purchase_limit_missing: `No daily limit is set on this computer, so no purchase can start. You were not asked to approve anything. ${nothing}`,
    purchase_limit_damaged: `The saved daily limit on this computer is damaged or cannot be read, so no purchase can start. You were not asked to approve anything. ${nothing}`,
    purchase_budget_cap_exceeded: `Your daily limit does not allow this purchase now. You were not asked to approve anything. ${nothing}`,
    approval_card_invalid: `The text to sign could not be shown in full, so you were not asked. ${nothing}`,
    approval_prompt_mismatch: `The text to sign is not the text you were shown. ${nothing}`,
    keystore_passphrase_unavailable: 'The password of your keystore could not be read. Name a file that only you can read (chmod 600) in DEMOS_KEYSTORE_PASSPHRASE_FILE, or set DEMOS_KEYSTORE_PASSPHRASE, and restart the server. The refused step opened no wallet and sent nothing.',
  };
  // This text speaks only of the refused step, so it needs no mark.
  const always = ['keystore_passphrase_unavailable'];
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
  for (const code of ['funded_purchase_unavailable', 'approval_expiry_invalid', 'directory_origin_required', 'testnet_admission_refused', 'approval_terminal_unavailable']) {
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

test('a purchase held because its records do not match gets its own code and text', () => {
  const expectedText = 'This purchase is held, because the records about it on this computer do not match. Nothing more is signed or sent for it, and its reserved amount stays reserved. It cannot be resolved by hand yet.';
  assert.equal(plainRefusal('purchase_held_unmatched'), expectedText);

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
  assert.equal(held.message, expectedText);

  // Another step name does not map to purchase_held_unmatched.
  currentStep = 'anchor-readback-unavailable';
  assert.notEqual(map(operation).outcome.code, 'purchase_held_unmatched');

  // After close, heldStep returns null and the view maps normally again.
  currentStep = null;
  assert.deepEqual(map(operation), before);
});
