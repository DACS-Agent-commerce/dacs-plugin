// What an answer, a refusal or a saved purchase means for the buyer. Nothing here sends, signs, saves or releases anything, and no words
// of an error or a seller are passed on.
import { expiredLaneSession, needsWalletProof, walletEndShown } from './wallet-ending.mjs';
import { WireError } from '@kynesyslabs/dacs/wire';
import { OperationError, PURCHASE_STATUS_HELP } from '@kynesyslabs/dacs-client';
import { gateRefusalText, OPEN_ORDER_WAIT_TEXT, retiredOrder } from './purchase-gates.mjs';
import { isClaimRefusal, SEPARATE_FOLDERS } from './claim-mark.mjs';
import { isReserved, withheldOrder } from './journal.mjs';
import { canReadIssuance, recordedEnd, HOST_STOPS as STOPS } from './purchase-store.mjs';
import { isEntryIssued, UNSENT } from './reservation-lane.mjs';
import { blockedWalletDetails, carryRefusalProof, fixedRefusalText, isPaymentHash, isPaymentRetry, isSellerAnswer, markPaymentRetry, OUTWARD_REFUSALS, WIRE_CHECK_CODES } from './seller-output.mjs';

/** Every class an outcome can have. */
export const OUTCOME_CLASSES = Object.freeze(['result', 'progress', 'unknown', 'suspended', 'held', 'readback-only', 'not-started', 'refused']);
/** The client's ten answer classes: the class here, the retry, and whether the request reached the seller (null when that is not known). */
const ANSWERS = Object.freeze({
  result: ['result', 'none', true], progress: ['progress', 'resume', true], unknown: ['unknown', 'resume', null], suspended: ['suspended', 'resume', true],
  held: ['held', 'resume', true], 'readback-only': ['readback-only', 'none', true], 'not-started': ['not-started', 'explicit-new', true],
  'not-sent': ['not-started', 'explicit-new', false], definite: ['refused', 'none', true], 'failed-bootstrap': ['refused', 'explicit-new', true],
});
/** Whether `given` carries one of the client's ten answer classes. An error, a caller's words and an unknown class do not. */
export function isClientAnswer(given) {
  try { return typeof given?.answerClass === 'string' && Object.hasOwn(ANSWERS, given.answerClass); } catch { return false; }
}
/** Whether the client's own check of what a seller sent raised this error. It has a status as a seller's answer has, but its code is the check's own. */
export function isOwnCheck(error) {
  try { return error instanceof WireError && error.answerClass === undefined && WIRE_CHECK_CODES.includes(error.code); } catch { return false; }
}
const REFUSED = 'buyer_operation_refused', STOPPED = 'writes_stopped', REAPPROVE = 'session_gone_reapprove', HELD_UNMATCHED = 'purchase_held_unmatched';
const isHeldUnmatched = given => !isSellerAnswer(given) && given?.code === 'purchase_reconciliation_incomplete' && given?.step === 'unmatched-reservation';
const DELEGATION_ENDS = ['seller_delegation_expiring', 'seller_delegation_expiring_payment_unresolved', 'seller_delegation_expired'];
// The client's own words for why an answer is missing or a purchase is suspended. No other word becomes a cause.
const CAUSES = [...STOPS, 'seller_stopped', 'explicit_resume_required', 'operation_suspended', 'profile_not_admitted',
  'tls', 'network', 'response-auth', 'status-4xx', 'status-5xx', 'client-sign', 'timeout', 'address', 'redirect', 'oversized', 'other'];
const isCode = value => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value);
/** The closed code of an error. Every fault of a ledger has one code; only a missing or older ledger file, that code and its step together, has its own. */
function codeOf(error) {
  const { code, step } = Object(error);
  if (!isCode(code) || code === 'purchase_ledger_outdated') return REFUSED;
  return code === 'purchase_budget_reconciliation_required' && step === 'older-ledger' && !isSellerAnswer(error) ? 'purchase_ledger_outdated' : code;
}

// Saved before the first byte can leave. Every other entry of a purchase's history, an unknown one too, may stand for a request that left.
const BEFORE_FIRST_BYTE = ['created', 'agreement_pending', 'protocol_seller_session_begin_requested'];
/**
 * Whether the saved history shows earlier work: `{possibleDispatch, retainedWork}`, always the same value. With `historyMark` only the
 * entries before it count, without it every entry does. An unreadable history and a mark that does not fit it count as earlier work.
 */
export function earlierAttemptsOf(history, historyMark) {
  const isReadable = Array.isArray(history) && (historyMark === undefined || (Number.isSafeInteger(historyMark) && historyMark >= 0 && historyMark <= history.length));
  const found = !isReadable || history.slice(0, historyMark).some(entry => !BEFORE_FIRST_BYTE.includes(entry?.type));
  return Object.freeze({ possibleDispatch: found, retainedWork: found });
}

/**
 * The outcome `{class, code, cause?, reason?, retry, transportInvoked}` of a client answer or error. Without proof that there was no
 * earlier work, nothing is refused. `context` holds saved or current facts: knownPurchase, purchaseEnded, handoffExpired,
 * recordedSuspension (the client's record), reapprovalRequired, reapprovalClosed and stopReason.
 */
export function outcomeOf(given, { earlierAttempts, context } = {}) {
  const hasEarlier = earlierAttempts?.possibleDispatch !== false || earlierAttempts.retainedWork !== false;
  const { knownPurchase, purchaseEnded, handoffExpired, recordedSuspension, reapprovalRequired, reapprovalClosed, stopReason, heldStep } = context ?? {};
  const answer = isClientAnswer(given) ? ANSWERS[given.answerClass] : null;
  // The client's own refusal, without a class, was raised on this computer.
  const isUnsent = given instanceof OperationError && given.answerClass === undefined && !hasEarlier;
  const said = answer?.[0] === 'refused' || (!answer && isSellerAnswer(given) && !isOwnCheck(given)) ? REFUSED : codeOf(answer ? { code: given.code } : given), transportInvoked = answer ? answer[2] : isUnsent ? false : null;
  // Only this computer says these two about a recorded order. The same word in an answer from outside says nothing about one.
  const code = ['purchase_release_unproven', 'approval_binding_missing'].includes(said) && isSellerAnswer(given) ? REFUSED : said;
  const outcome = (cls, itsCode, retry, more) => Object.freeze({ class: cls, code: itsCode, ...more, retry, transportInvoked });

  if (heldStep === 'unmatched-reservation' || isHeldUnmatched(given)) return Object.freeze({ class: 'held', code: HELD_UNMATCHED, retry: 'none', transportInvoked: null });
  if (recordedSuspension) {
    const cause = CAUSES.find(known => known === recordedSuspension.cause);
    return outcome('suspended', STOPS.includes(cause) ? STOPPED : cause ?? 'operation_suspended', 'resume', cause && { cause });
  }
  if (!answer && STOPS.includes(code)) {
    const more = { ...(code !== STOPPED && { cause: code }), ...(['kill', 'plugin_held'].includes(stopReason) && { reason: stopReason }) };
    return hasEarlier ? outcome('held', STOPPED, 'resume', more) : outcome('refused', STOPPED, 'none', more);
  }
  if (DELEGATION_ENDS.includes(code) || (code === 'not_found' && knownPurchase && handoffExpired)) return outcome('readback-only', code, 'none');
  if (code === REAPPROVE || (reapprovalRequired && reapprovalClosed)) return outcome('readback-only', code === REFUSED ? REAPPROVE : code, 'resume');

  const cause = CAUSES.find(known => known === given?.causeCode), more = cause && { cause };
  if (isUnsent) return outcome('refused', code, 'none', more);
  if (!answer || (hasEarlier && answer[0] === 'refused')) return outcome('unknown', code, 'resume', more);
  const retry = answer[1] === 'explicit-new' && purchaseEnded !== true && (hasEarlier || purchaseEnded === false) ? 'resume' : answer[1];
  return outcome(answer[0], code, retry, more);
}

const PAYMENT_TRACES = ['protocol_native_wallet_guard_issued', 'protocol_native_transfer_observed', 'broadcast_reported', 'payment_uncertain'];
const ORDER_ENDED = id => `The order for purchase ${id} was recorded but never paid. This purchase has ended. The seller was not paid. `
  + 'No payment was signed or sent. Only the fee for recording the order was spent. If the seller acts on this order later, the purchase stays ended.';
/** What a person reads when a payment ended before its signature, with proof, and none of the ending texts fits. */
export const CLOCK_HELD_TEXT = 'This purchase is held because the payment clock is unavailable. This call paid nothing to the seller. You can call dacs_buy again with this purchaseId alone on the same server.';
export const SHORT_WINDOW = 'payment_time_too_short';
export const UNCONFIRMED = Object.freeze(['commitment_unverified', 'agreement_unverified']);
const RECHECK_STAGE = new Map([['awaiting_approval', 'pre-approval'], ['approved', 'handoff'], ['payment_handoff', 'wallet-native-lane-read']]);
export const isRecheckStage = status => RECHECK_STAGE.has(status);
/** A time refusal says nothing about the order. Use the last order check only if its stage still applies. */
export function recheckReason(operation, history) {
  const stage = RECHECK_STAGE.get(operation.status);
  if (operation.status === 'payment_handoff' && expiredLaneSession(operation, history.at(-1))) return 'session_key_expired';
  const check = history.findLast(row => row.type === 'commitment_recheck_refused' && row.data?.reason !== SHORT_WINDOW)?.data;
  return stage && check?.stage === stage && UNCONFIRMED.includes(check.reason) ? check.reason : null;
}

export const ORDER_HOLD_LABEL = 'The recorded order is on hold.';
export function sayOrderHold(view, expiresAt) {
  const end = Date.parse(expiresAt);
  const window = Number.isSafeInteger(end) && new Date(end).toISOString() === expiresAt ? `From ${expiresAt} (UTC), it` : 'It';
  const wallet = view.status === 'payment_handoff';
  const message = wallet
    ? `The recorded order is on hold at the wallet check. ${window} can end only with proof that the seller was not paid. You can ask again with this purchaseId. You can buy with another wallet.`
    : `The recorded order is unconfirmed. ${window} can end only with proof that payment is impossible.`;
  const action = wallet ? { outcome: Object.freeze({ ...view.outcome, retry: 'resume' }), next: 'resume' } : {};
  return telling(Object.freeze({ ...view, ...action, message, labels: Object.freeze({ ...view.labels, status: ORDER_HOLD_LABEL }) }), message);
}
const PAYMENT_RETRY_TEXT = 'The payment was not signed. Nothing was paid to the seller. Call dacs_buy again now with this purchaseId alone.';
export function sayPaymentRetry(view) {
  const outcome = Object.freeze({ ...view.outcome, retry: 'resume' });
  markPaymentRetry(outcome);
  const approvals = Object.freeze({ ...view.approvals, 2: 'open' });
  return Object.freeze({ ...view, outcome, approvals, next: 'resume', message: PAYMENT_RETRY_TEXT });
}
export const UNSIGNED_PAYMENT_TEXT = 'The payment was not signed or sent.';
/** Shown with the result of a payment whose signing time ended. */
export const PAYMENT_EXPIRED_TEXT = 'The time to sign the payment ran out.';
export const NEW_LINK = ' Ask again for a new link.';
export const expiredPaymentText = (text, ending) =>
  `${PAYMENT_EXPIRED_TEXT} ${text}${ending === 'order_recorded_never_paid' ? NEW_LINK : ''}`;
/** The network fee kept changing: the purchase ended, or it could not be ended yet. */
const FEE_CHANGED_REASON = 'The network fee changed three times before the payment was sent.';
export const FEE_CHANGED_TEXT = `${FEE_CHANGED_REASON} ${UNSIGNED_PAYMENT_TEXT}`;
export const FEE_CHANGED_OPEN_TEXT = `${FEE_CHANGED_TEXT} This purchase is still open. A new purchase (new_purchase: true) ends it first if it can.`;
/** The block height was too old three times: the purchase ended, or it could not be ended yet. */
export const HEIGHT_REFUSED_TEXT = `The block height was too old three times before the payment was sent. ${UNSIGNED_PAYMENT_TEXT}`;
export const HEIGHT_REFUSED_OPEN_TEXT = `${HEIGHT_REFUSED_TEXT} This purchase is still open. A new purchase (new_purchase: true) ends it first if it can.`;
/** Follows an ending text when the payment page was not approved, until the day of the reservation is over. */
export const KEPT_AMOUNT_TEXT = 'The amount reserved for this payment counts toward your daily limit until midnight UTC.';
const savedCancellation = id => `Purchase ${id} has a saved cancellation awaiting verification.`;
/** Fixed texts for an ending or a saved cancellation of one purchase. */
export const endingTexts = id => Object.freeze([
  ORDER_ENDED(id),
  `${ORDER_ENDED(id)} The seller has acted on this order. The purchase stays ended and you owe no payment here.`,
  `Purchase ${id} has ended. The seller was not paid. This computer cannot tell whether the order was recorded.`,
  `Purchase ${id} was cancelled before its order was recorded. Nothing was paid.`,
  `Purchase ${id} ran out of time and has ended. Nothing was paid.`,
  savedCancellation(id),
]);
/** Every other text that a payment which was not made can show for one purchase ID. */
export const unpaidTexts = (id, view) => [UNSIGNED_PAYMENT_TEXT, FEE_CHANGED_TEXT, FEE_CHANGED_OPEN_TEXT, HEIGHT_REFUSED_TEXT, HEIGHT_REFUSED_OPEN_TEXT, ...endingTexts(id).map(text => `${text} ${KEPT_AMOUNT_TEXT}`),
  ...(view?.cause === 'approval_expired' ? (view.ending === 'order_recorded_never_paid' ? endingTexts(id).slice(0, 2) : [UNSIGNED_PAYMENT_TEXT])
    .map(text => expiredPaymentText(text, view.ending)).flatMap(text => [text, `${text} ${KEPT}`]) : [])];
/**
 * Whether a view offers to continue its purchase. It would then offer it for every open step, also for a paid purchase whose delivery is not
 * complete and for a Start that did not finish and still has time. Payment retries and wallet checks offer their own repeat by purchase ID.
 */
export const CAN_CONTINUE = false;
/** What the view of a Start says about its order record, and last about an amount that stays reserved. */
export const ORDER_RECORDED = 'The order is recorded on the network. The seller has not been paid yet; the order record has its own DEM fee. The payment needs your approval on a page of its own.';
/** The same while the seller has not confirmed the recorded order, by a refusal or without an answer. */
export const ORDER_UNCONFIRMED = 'The order is recorded on the network, but the seller has not confirmed it. This purchase cannot go on to its payment. The seller has not been paid; the order record has its own DEM fee.';
export const PAGE_ENDED = `The page ended without an answer. The order record was not sent. Nothing was paid.${CAN_CONTINUE ? '' : ' Resuming this purchase is not available yet.'}`;
export const KEPT = 'The reserved amount still counts toward the daily limit of the day it is counted for.';
/** How a Start that sent nothing ended, by the code of the refusal on this computer that ended it, and for every other reason. */
export const UNSENT_TEXTS = Object.freeze({ approval_declined: 'You declined the order record. It was not sent to the network. Nothing was paid.',
  open_paid_order: OUTWARD_REFUSALS.open_paid_order,
  approval_expired: 'The time to answer ran out, so the order record was not sent to the network. Nothing was paid.',
  keystore_unlock_failed: 'The keystore password did not open the wallet, so this purchase has ended. Its order record was not sent to the network. Nothing was paid.' });
export const UNSENT_ENDED = 'This purchase could not go on and has ended. Its order record was not sent to the network. Nothing was paid.';
export const DELIVERY_LINK_ENDED = 'The time in which this buyer can ask the seller is over.';
export const DELIVERY_REFUSED = 'The seller will not deliver this order.';
export const DELIVERY_REQUEST_REFUSED = 'The seller refused this delivery request.';
export const PAID_CALL_STOPPED = 'This order is paid. This call stopped. Do not pay again.';
export const PAID_CALL_FAILED = 'This order is paid. This call could not finish. Do not pay again.';
/** Contact details for the seller depend on the saved payment. */
export const deliveryAdvice = (reason, hash) => `This order is paid. ${reason} Contact the seller with the purchase ID${isPaymentHash(hash) ? ' and transaction hash' : ''}. Do not pay again.`;
/** Fixed messages for a paid delivery or a reserved amount. The sentences of a Start are in `startOwnTexts`. */
export const keptTexts = (id, code, source) => [KEPT,
  ...(source?.status === 'settled_verified' ? [code === STOPPED ? PAID_CALL_STOPPED : PAID_CALL_FAILED] : []),
  ...(source?.status === 'settled_verified' && code === 'buyer_operation_refused' ? [deliveryAdvice(DELIVERY_REFUSED, source.transactionHash)] : []),
  ...(source?.status === 'settled_verified' && code === 'settled_verified' ? [DELIVERY_LINK_ENDED, DELIVERY_REQUEST_REFUSED].map(reason => deliveryAdvice(reason, source.transactionHash)) : []),
  ...[...endingTexts(id), UNSIGNED_PAYMENT_TEXT, FEE_CHANGED_TEXT, FEE_CHANGED_OPEN_TEXT, HEIGHT_REFUSED_TEXT, HEIGHT_REFUSED_OPEN_TEXT,
  code === 'unavailable' && CLOCK_HELD_TEXT, isPaymentRetry(source?.outcome) && PAYMENT_RETRY_TEXT, fixedRefusalText(code, source)].flatMap(text => text ? [text, `${text} ${KEPT}`] : [])];
/** What a person reads when a cancelled purchase has a saved payment handoff and no linked payment binding. */
export const HELD_HANDOFF_TEXT = "This purchase was cancelled. The saved records don't show whether it was paid. The amount stays reserved for that day. Check your wallet history before buying again.";
/** The same while the saved records cannot be read, so that they show nothing about the payment or the reserved amount. */
export const HELD_HANDOFF_UNREADABLE_TEXT = "This purchase was cancelled. The saved records cannot be read right now, so this computer cannot show whether it was paid or whether the amount stays reserved. Check your wallet history before buying again.";
/** Whether a journal snapshot holds a linked payment binding for `purchaseId`. */
export const hasPaymentBinding = (snapshot, purchaseId) =>
  Array.isArray(snapshot?.reservations)
    ? snapshot.reservations.some(row => row?.purchaseId === purchaseId && row.stage === 'payment' && row.state === 'linked' && Boolean(row.binding))
    : snapshot?.reservations === undefined && snapshot !== null && typeof snapshot === 'object' ? false : undefined;
/** Whether a message names the reserved amount itself: the fixed text of a held purchase, a held handoff, and an ending text of a payment page that was not approved. */
const namesAmount = message => message === plainRefusal(HELD_UNMATCHED) || message === HELD_HANDOFF_TEXT || message === HELD_HANDOFF_UNREADABLE_TEXT || message.endsWith(` ${KEPT_AMOUNT_TEXT}`);
/** A view whose message says last that an amount stays reserved, once. */
export function withKept(view) {
  const message = !view.message ? KEPT : namesAmount(view.message) ? view.message : `${view.message} ${KEPT}`;
  const shown = carryRefusalProof(Object.freeze({ ...view, message }), view);
  return startTexts.has(view) ? telling(shown, message) : shown;
}
/** The same view while `isReserved`. The amount of a paid purchase is spent and not reserved. */
export function nameKept(view, isReserved) {
  const kept = isReserved && view.status !== 'settled_verified' ? withKept(view) : view;
  if (!recordedOrders.has(view)) return kept;
  return telling(kept, kept.message);
}
/** How a cancelled or expired purchase ended, `{code, text}`, or null without proof that no payment was signed or sent. */
export function endingOf({ id, status, state }, history, checkingHold = false) {
  const { nativePaymentLaneIssued, planned, walletAnchor, agreement, commitment } = state?.protocol ?? { nativePaymentLaneIssued: true };
  if (!['cancelled', 'expired'].includes(status) || nativePaymentLaneIssued === true || !Array.isArray(history)
    || (!checkingHold && needsWalletProof({ status }, history))
    || history.some(entry => PAYMENT_TRACES.includes(entry?.type))) return null;
  const [order, orderActed, unknown, cancelled, expired] = endingTexts(id);
  if (agreement?.anchorReceipt) return { code: 'order_recorded_never_paid', text: commitment ? orderActed : order };
  if (planned || walletAnchor) return { code: 'ended_record_unknown', text: unknown };
  if (agreement) return null;
  return status === 'cancelled' ? { code: 'cancelled_unpaid', text: cancelled } : { code: 'expired_unpaid', text: expired };
}

const NOT_FINISHED = 'has not finished its start', RECORD_SLOT = '1:anchor-create', PAY_SLOT = '2:payment';
/** The saved wallet requests of one purchase, by slot. */
const slotsOf = (useIntents, id) => useIntents[id] ?? {};
const freeFrom = endsAt => `From ${endsAt} (UTC) on, it does not block a new purchase.`;
/** The answers that carry a text about one Start, each with exactly that text, and the refusals of the client that name an open Start. */
const startTexts = new WeakMap(), openStarts = new WeakMap(), openDecisions = new WeakSet();
/** A refusal about the local purchase which must be resolved first. */
export function orderOnHold(id) {
  const refusal = new OperationError('unresolved_payment', 'unresolved_payment', { operationId: id });
  openStarts.set(refusal, { id, message: `Purchase ${id} is on hold. Check its saved status before starting another purchase.` });
  return refusal;
}
/** The own text of this very answer, as a list. A copy of the answer has none, so neither a changed answer nor a seller's one has. */
export const ownStartTexts = answer => startTexts.has(answer) ? [startTexts.get(answer)] : [];
const telling = (answer, message) => { startTexts.set(answer, message); return answer; };
/** A first decision that left its purchase open. Only the saved, canonical end can be named. */
export function sayOpenDecision(view, { id, expiresAt }, declined, now) {
  const end = Date.parse(expiresAt);
  if (!Number.isSafeInteger(end) || new Date(end).toISOString() !== expiresAt || !Number.isFinite(now)) return view;
  const decision = declined ? `You declined purchase ${id}.` : `Purchase ${id} did not start.`;
  const window = now < end ? `It stays open until ${expiresAt} (UTC).` : `Its saved end of ${expiresAt} (UTC) has passed.`;
  const message = `${decision} ${window} You will not be asked again for this purchase.`;
  const answer = telling(Object.freeze({ ...view, message }), message);
  openDecisions.add(answer);
  return answer;
}
const wholeTime = value => { const end = Date.parse(value); return !Number.isNaN(end) && new Date(end).toISOString() === value ? end : null; };
/** Recorded-order views after restart whose own message was assigned here, while their payment remains held. */
const recordedOrders = new WeakSet();
const RECORDED_ORDER_TEXT = 'The order was recorded. The seller was not paid. After the deadline, a request for the same Listing can end this purchase.';
const isHeldRecorded = view => view.status === 'awaiting_approval' && view.outcome.class === 'unknown';
const passedText = expiresAt => `Its deadline (${expiresAt} (UTC)) has passed. A request for the same Listing can end this purchase.`;
export function recordedOrderView(view, expiresAt, now) {
  if (!isHeldRecorded(view)) return view;
  const end = wholeTime(expiresAt);
  const message = end !== null && end <= now ? `The order was recorded. The seller was not paid. ${passedText(expiresAt)}` : RECORDED_ORDER_TEXT;
  const recorded = telling(Object.freeze({ ...view, message }), message);
  recordedOrders.add(recorded);
  return recorded;
}
/** When finishing a recorded order after restart fails, tell the buyer what is held, why, until when, and what to do. */
export function recordedOrderHeldView(view, expiresAt, now, { copyMismatch = true } = {}) {
  if (!isHeldRecorded(view)) return view;
  const end = wholeTime(expiresAt);
  const reason = copyMismatch ? 'the saved copy of its order record is missing or does not match' : 'this purchase could not be updated from the saved records';
  const when = end === null ? `are held because ${reason}. The seller was not paid. After the deadline, a request for the same Listing can end this purchase.`
    : end <= now ? `are held because ${reason}. The seller was not paid. ${passedText(expiresAt)}`
      : `stay held until ${expiresAt} (UTC) because ${reason}. The seller was not paid. After that, a request for the same Listing can end this purchase.`;
  const message = `This purchase and its reserved amount ${when}`;
  const held = telling(Object.freeze({ ...view, message }), message);
  recordedOrders.add(held);
  return held;
}
/**
 * What the saved records prove about a Start that has not finished, `{endsAt}`, or null while a payment can exist. `snapshot` is the wallet's
 * purchase journal, read after the purchase and its history. No payment can exist while the client has the purchase as agreement_pending and
 * neither its state and history nor the journal shows anything of a payment. `endsAt` is the saved end of its time. It is null once the order
 * record was claimed or recorded, because a record that may have been sent can block the wallet for longer.
 */
function unfinishedStart({ id, status, expiresAt, state }, history, { entries = {}, approvals = {}, useIntents = {} }) {
  const { nativePaymentLaneIssued, walletAnchorClaimed, agreement } = state?.protocol ?? { nativePaymentLaneIssued: true }, slots = slotsOf(useIntents, id), record = slots[RECORD_SLOT];
  if (status !== 'agreement_pending' || nativePaymentLaneIssued === true || approvals[id]?.[2] || slots[PAY_SLOT] || ![undefined, 'approved'].includes(entries[id]?.payment)
    || !Array.isArray(history) || !history.length || history.some(entry => ['payment_handoff', ...PAYMENT_TRACES].includes(entry?.type))) return null;
  const isUnclaimed = !agreement && walletAnchorClaimed !== true && (!record || record.writeState === 'approved') && !isEntryIssued({ entries }, id);
  const end = Date.parse(expiresAt), isWhole = !Number.isNaN(end) && new Date(end).toISOString() === expiresAt;
  return { endsAt: isUnclaimed && isWhole ? expiresAt : null };
}
/** Whether both amounts of a purchase were freed by the release of a Start that sent nothing, which is saved only on the proof of that. */
const isFreedUnsent = ({ id, state }, { settlementIntents = [] }) => state.protocol.walletAnchorClaimed !== true && ['anchor', 'payment'].every(stage =>
  settlementIntents.some(row => row.purchaseId === id && row.stage === stage && row.state === 'done' && row.release === true && row.settlementId.startsWith(`${UNSENT}${stage}:`)));
const listLimit = message => message === OUTWARD_REFUSALS.open_paid_order || message === `${OUTWARD_REFUSALS.open_paid_order} ${KEPT}`;
function paymentReason({ outcome: { cause }, message }, forOrderEnd = false) {
  if (cause === 'paid_approval_stale') return (forOrderEnd ? FEE_CHANGED_REASON : FEE_CHANGED_TEXT) + ' ';
  if (cause === 'purchase_charge_cap') return 'Network fees have risen. This payment would exceed the purchase limit for fees, gas and storage. ';
  if (listLimit(message)) return OUTWARD_REFUSALS.open_paid_order + ' ';
  return !forOrderEnd && (message === UNSIGNED_PAYMENT_TEXT || message === `${UNSIGNED_PAYMENT_TEXT} ${KEPT}`) ? UNSIGNED_PAYMENT_TEXT + ' ' : '';
}

function pendingPayment(view, operation, possible = true, ended = false) {
  const stopped = view.outcome.code === STOPPED, status = operation?.status ?? view.status;
  const pendingText = ended
    ? 'This call paid nothing. The purchase has already ended, but closing it is not finished yet. Try again with its purchase ID.'
    : 'This call paid nothing. The purchase could not be ended yet. To try again, call dacs_buy with this purchase ID.';
  const message = (stopped ? 'Purchases are stopped. ' : '') + (possible
    ? 'The payment status is unknown. All reserved amounts stay held.'
    : paymentReason(view) + pendingText);
  const labels = operation ? Object.freeze({ ...view.labels, status: PURCHASE_STATUS_HELP[status] }) : view.labels;
  return telling(Object.freeze({ ...view, status, labels, message, outcome: stopped ? view.outcome
    : Object.freeze({ class: 'unknown', code: 'purchase_release_unproven', retry: 'none', transportInvoked: null }) }), message);
}

const UNKNOWN_DISPATCH = `It is not known whether its order record was sent to the network. ${OPEN_ORDER_WAIT_TEXT}`;
/**
 * The last word on a view: a Start that has not finished says what its saved records prove, and an ended purchase whose order record was
 * provably not sent says that, also one that ended as agreement_rejected. Every other view stays as it is, also one that says a stop, and one
 * whose records cannot be read. The text belongs to the object that this resolves. `read()` gives `{operation, history, snapshot, heldStep,
 * isUnchecked}` and is called only for such a view. `heldStep` is the step that holds the purchase or null. `isUnchecked` is true while nothing
 * has compared the purchase with the wallet's own history yet: then the answer leaves dispatch unknown.
 */
export async function sayStart(view, read) {
  const { purchaseId, message, status, outcome } = view, isPageEnded = message === `${PAGE_ENDED} ${KEPT}`;
  const unknown = endingTexts(purchaseId)[2], isEndedKept = message === `${unknown} ${KEPT}`;
  const isEndedUnknown = outcome.code === 'ended_record_unknown' && (message === unknown || isEndedKept);
  const isRecorded = canReadIssuance && status === 'order_recorded_never_paid';
  // A stop while requesting delivery does not undo a payment already verified by the client.
  const isPending = canReadIssuance && ((outcome.code === STOPPED && status !== 'settled_verified') || (outcome.class === 'unknown' && outcome.code === 'purchase_release_unproven'));
  const isUnfinished = status === 'agreement_pending' && outcome.code !== STOPPED && (message === KEPT || isPageEnded);
  const checkOrder = isRecheckStage(status) && outcome.class === 'unknown' && view.labels?.status !== ORDER_HOLD_LABEL;
  const isRejected = status === 'agreement_rejected' && outcome.code !== STOPPED && (message === null || message === KEPT);
  const cancelled = status === 'cancelled' && outcome.code === 'cancelled';
  const isEndedOrder = ['cancelled', 'expired', 'agreement_rejected'].includes(status)
    && ['ended_record_unknown', 'agreement_rejected', 'cancelled_unpaid', 'expired_unpaid'].includes(outcome.code);
  const recorded = status === 'order_recorded_never_paid';
  const checkPayment = (recorded || ['awaiting_approval', 'approved', 'cancelled', 'expired', 'payment_failed', 'payment_mismatch', 'terms_changed', 'superseded', 'agreement_rejected'].includes(status))
    && ![STOPPED, HELD_UNMATCHED].includes(outcome.code);
  const checkStart = isEndedUnknown || isUnfinished || isRejected || checkOrder || isRecorded || isPending || cancelled || isEndedOrder;
  if (!checkPayment && !checkStart) return listLimit(message) ? telling(view, message) : view;
  try {
    const { operation, history, snapshot, heldStep, isUnchecked, unsentRequest } = await read(), say = text => telling(Object.freeze({ ...view, message: text }), text);
    const payment = snapshot.entries?.[purchaseId]?.payment;
    const untraced = payment === 'approved' && heldStep === 'payment-readback-unavailable'
      && operation.state?.protocol?.agreement?.anchorReceipt && !history.some(row => row.type === 'payment_handoff');
    if (checkPayment && operation.id === purchaseId && (operation.status === status || recorded) && (untraced || payment === 'issued')) {
      const message = 'The payment outcome is unknown. This wallet stays blocked. The reserved amount still counts toward the daily limit. Keep the saved records and check again with dacs_buy and this purchase ID. Do not pay again. You can buy other items with another wallet.';
      const answer = Object.freeze({ ...outcome, class: 'unknown', code: untraced || recorded ? 'purchase_release_unproven' : outcome.code, retry: 'none', transportInvoked: null });
      const saved = recorded ? { status: operation.status, labels: Object.freeze({ ...view.labels, status: PURCHASE_STATUS_HELP[operation.status] }) } : {};
      return telling(Object.freeze({ ...view, ...saved, outcome: answer, next: 'none', message }), message);
    }
    if (!checkStart) return listLimit(message) ? telling(view, message) : view;
    if (cancelled && operation.id === purchaseId && needsWalletProof(operation, history)) {
      const complete = !isUnchecked && heldStep !== 'unmatched-reservation' && walletEndShown(operation, history, snapshot);
      const ending = complete && endingOf(operation, history, true);
      const ended = ending?.code === 'order_recorded_never_paid';
      const message = ended ? ending.text : isUnchecked
        ? 'The saved purchase records have not been checked since this server started. You can ask again with this purchaseId.'
        : 'The payment outcome is unknown. The saved cancellation still needs to be checked. You can ask again with this purchaseId.';
      const retry = ended ? 'none' : 'resume';
      const answer = Object.freeze({ ...outcome, class: ended ? 'readback-only' : 'unknown', code: ended ? ending.code : status, retry });
      const labels = Object.freeze({ ...view.labels, status: ended ? ending.text : savedCancellation(purchaseId) });
      return telling(Object.freeze({ ...view, status: ended ? ending.code : status, outcome: answer, next: retry, labels, message }), message);
    }
    if (checkOrder && recheckReason(operation, history)) {
      const slot = snapshot.useIntents?.[purchaseId]?.['2:payment'];
      if (operation.id !== purchaseId || operation.status !== status
        || endingOf({ ...operation, status: 'cancelled' }, history, status === 'payment_handoff')?.code !== 'order_recorded_never_paid'
        || ['issued', 'done'].includes(snapshot.entries[purchaseId]?.payment) || (slot && slot.writeState !== 'approved')
        || (status === 'payment_handoff' && !history.some(row => row.type === 'payment_handoff'))) return view;
      return nameKept(sayOrderHold(view, operation.expiresAt), message === KEPT);
    }
    if (checkOrder && !isPending) return view;
    // The saved records of a rejected purchase have to show no payment, as those of a cancelled one do.
    if (isRejected && endingOf({ ...operation, status: 'cancelled' }, history)?.code !== 'ended_record_unknown') return view;
    if (isRecorded || (isPending && operation.state?.protocol?.agreement?.anchorReceipt)) {
      const slot = snapshot.useIntents?.[purchaseId]?.[PAY_SLOT], protocol = operation.state.protocol;
      const possible = (slot && slot.writeState !== 'approved') || ['issued', 'done'].includes(snapshot.entries[purchaseId]?.payment)
        || protocol.nativePaymentLaneIssued || protocol.payment?.txHash || protocol.settlement?.txHash
        || !Array.isArray(history) || history.some(({ type, data }) => PAYMENT_TRACES.includes(type) || type === 'reported_hash_replaced' || data?.txHash && ['payment_failed', 'cancelled'].includes(type));
      const ended = recordedEnd(operation, history);
      // Keep the live payment answer and its day-specific reservation notice only while the saved state agrees.
      const refusal = (slot && ['paid_approval_stale', 'paid_approval_height'].includes(outcome.cause))
        || (outcome.cause === 'approval_expired' && message?.startsWith(PAYMENT_EXPIRED_TEXT));
      if (refusal && !possible && operation.id === purchaseId && outcome.code !== STOPPED
        && ((isRecorded && ended) || (isPending && status === 'payment_handoff' && operation.status === status))) return view;
      // A stop does not undo what an answer says about an open recorded order and its reserved amount.
      if (outcome.code === STOPPED && !possible && !ended && operation.id === purchaseId && operation.status === status && message !== KEPT && message?.endsWith(KEPT)) return view;
      if (isPending || possible || !ended) {
        const pending = pendingPayment(view, operation, Boolean(possible), Boolean(ended));
        return nameKept(pending, outcome.code === STOPPED && !possible && !ended && message === KEPT);
      }
      const free = snapshot.settlementIntents?.some(row => row.purchaseId === purchaseId && row.stage === 'payment'
        && row.state === 'done' && row.release === true && row.settlementId.endsWith(':revoked')
        && Object.values(row.retained).every(amount => amount === '0'));
      const ending = endingOf(operation, history);
      const forOrderEnd = ending.code === 'order_recorded_never_paid';
      const text = forOrderEnd && outcome.cause === 'approval_expired' && message?.startsWith(PAYMENT_EXPIRED_TEXT)
        ? expiredPaymentText(ending.text, ending.code) : paymentReason(view, forOrderEnd) + ending.text;
      return say(text + ' The order fee counts toward the daily limit for the day it was reserved. ' + (free
        ? 'The amount reserved for payment is free again. It no longer counts toward the limit for the day it was reserved.'
        : 'The amount reserved for payment still counts toward the limit for the day it was reserved.'));
    }
    if (cancelled && (!message || message === KEPT)) {
      const revoked = operation.id === purchaseId && operation.status === status && operation.state?.protocol?.nativePaymentLaneIssued === true
        && snapshot.settlementIntents?.some(row => row.purchaseId === purchaseId && row.stage === 'payment' && row.state === 'done'
          && row.release === true && row.settlementId === `${purchaseId}:payment:${row.historySeq}:revoked`);
      return revoked ? say(message ? `${UNSIGNED_PAYMENT_TEXT} ${message}` : UNSIGNED_PAYMENT_TEXT) : view;
    }
    if (isEndedOrder && operation?.id === purchaseId && operation.status === status) {
      const protocol = operation.state?.protocol, slot = snapshot.useIntents?.[purchaseId]?.[RECORD_SLOT];
      if (slot?.writeState === 'issued' && protocol?.walletAnchorClaimed === true && !protocol.agreement && !protocol.walletAnchorReceipt
        && !protocol.nativePaymentLaneIssued && !snapshot.approvals?.[purchaseId]?.[2] && !snapshot.useIntents[purchaseId][PAY_SLOT]) {
        const both = ['anchor', 'payment'].every(stage => snapshot.reservations?.some(row =>
          row.purchaseId === purchaseId && row.stage === stage && row.state === 'linked'))
          && !snapshot.settlementIntents?.some(row => row.purchaseId === purchaseId);
        const kept = both ? ' Both reserved amounts still count toward the daily limit for the UTC day they were reserved.' : '';
        if (retiredOrder(snapshot, purchaseId)) return say(`Purchase ${purchaseId} has ended. The seller was not paid. This purchase no longer blocks the wallet.${kept}`);
        const proof = withheldOrder(snapshot, purchaseId, slot);
        if (proof?.contested === false && !isUnchecked && heldStep === null) {
          return say(`Purchase ${purchaseId} has ended. Its order record was not sent to the network. The seller was not paid. This purchase no longer blocks the wallet.${kept}`);
        }
        if (!slot.closed || proof) {
          const unpaid = endingOf({ ...operation, status: 'cancelled' }, history)?.code === 'ended_record_unknown'
            && !snapshot.entries?.[purchaseId]?.payment ? ' The seller was not paid.' : '';
          return say(`Purchase ${purchaseId} has ended.${unpaid} The result of its order record is unknown. The wallet stays blocked. Check again with dacs_buy and this purchase ID. You can buy with another wallet.${kept}`);
        }
      }
      if (!isEndedUnknown && !isRejected) return view;
    }
    if (isEndedUnknown || isRejected) {
      const kept = isEndedKept || message === KEPT ? ` ${KEPT}` : '';
      const protocol = operation.state.protocol;
      const slot = !protocol.agreement && !protocol.walletAnchorReceipt && snapshot.useIntents?.[purchaseId]?.[RECORD_SLOT];
      const write = slot?.writeState;
      if (write === 'unsent' && !slot.closed && !isUnchecked && unsentRequest && unsentRequest === slot.originalRequestHash) {
        return say(`Purchase ${purchaseId} has ended. Its order record was not sent to the network. The seller was not paid. This wallet stays blocked until the client closes the order plan. Check again with dacs_buy and this purchase ID. You can buy with another wallet.${kept}`);
      }
      if (write === 'claimed' || (write === 'unsent' && (heldStep !== null || isUnchecked))) {
        return say(`Purchase ${purchaseId} has ended. The seller was not paid. ${UNKNOWN_DISPATCH} You can buy with another wallet.${kept}`);
      }
      return isFreedUnsent(operation, snapshot) || write === 'unsent'
        ? say(`Purchase ${purchaseId} has ended. Its order record was not sent to the network. The seller was not paid.${kept}`) : view;
    }
    if (outcome.code === STOPPED) return view;
    const start = unfinishedStart(operation, history, snapshot);
    if (!start || (isPageEnded && !start.endsAt)) return view;
    // A stop can leave the first decision open before any amount was reserved.
    if (start.endsAt && openDecisions.has(view) && !isReserved(snapshot, purchaseId)) return view;
    if (isPageEnded) return say(`${PAGE_ENDED} ${freeFrom(start.endsAt)} ${KEPT}`);
    // An order record that may have been sent may have cost its fee, so only the seller is named as not paid.
    const slot = snapshot.useIntents?.[purchaseId]?.[RECORD_SLOT], protocol = operation.state?.protocol;
    const restart = !slot?.closed && ['claimed', 'issued', 'unsent'].includes(slot?.writeState) && !protocol?.agreement && !protocol?.walletAnchorReceipt
      ? ` ${UNKNOWN_DISPATCH}` : '';
    return say(`This purchase ${NOT_FINISHED}. ${start.endsAt ? `Nothing was paid. ${freeFrom(start.endsAt)}` : 'The seller was not paid.'}${restart} ${KEPT}`);
  } catch { return isRecorded || isPending ? pendingPayment(view) : view; }
}
/** What the saved records prove about a recorded order waiting for the seller or for its payment approval, `{endsAt, state}`, or null once payment may have begun. */
function awaitingApproval({ id, status, expiresAt, state }, history, { entries = {}, approvals = {}, useIntents = {} }) {
  const { nativePaymentLaneIssued, agreement } = state?.protocol ?? { nativePaymentLaneIssued: true }, slots = slotsOf(useIntents, id);
  const isUnconfirmed = status === 'agreement_pending' && Boolean(agreement?.anchorReceipt) && entries[id]?.agreementAnchor === 'done';
  if (!(status === 'awaiting_approval' || isUnconfirmed) || !agreement || nativePaymentLaneIssued === true || approvals[id]?.[2] || slots['2:payment']
    || ![undefined, 'approved'].includes(entries[id]?.payment)
    || !Array.isArray(history) || !history.length || history.some(entry => ['payment_handoff', ...PAYMENT_TRACES].includes(entry?.type))) return null;
  const end = Date.parse(expiresAt);
  return Number.isSafeInteger(end) && new Date(end).toISOString() === expiresAt ? { endsAt: expiresAt, state: isUnconfirmed ? 'is recorded and waiting for the seller' : 'is waiting for its payment approval' } : null;
}
/** Note on the client's refusal of a new purchase which open Start or awaiting-approval order it is about. Without the proof for it the refusal stays as it is. */
export function nameOpenStart(refusal, { operation, history, snapshot }) {
  const { id } = operation, { endsAt } = unfinishedStart(operation, history, snapshot) ?? {};
  if (endsAt) {
    openStarts.set(refusal, { id, message: `Purchase ${id} ${NOT_FINISHED}, so no other purchase can start yet. Nothing was paid for it. ${freeFrom(endsAt)}${isReserved(snapshot, id) ? ` ${KEPT}` : ''}` });
    return refusal;
  }
  const waiting = awaitingApproval(operation, history, snapshot);
  if (waiting) openStarts.set(refusal, { id, message: `Purchase ${id} ${waiting.state} until ${waiting.endsAt} (UTC), so no other purchase can start yet. The order record fee was spent, and nothing was paid to the seller. Ordering the same Listing after ${waiting.endsAt} (UTC) ends it.${isReserved(snapshot, id) ? ` ${KEPT}` : ''}` });
  return refusal;
}

/** The fixed text of an outward refusal, or null. */
export const plainRefusal = code => typeof code === 'string' && Object.hasOwn(OUTWARD_REFUSALS, code) ? OUTWARD_REFUSALS[code] : null;

/** Only the local ledger distinguishes missing and damaged limits from an exhausted budget. */
export function limitRefusal(error) {
  if (isSellerAnswer(error)) return REFUSED;
  const code = codeOf(error);
  if (code !== 'purchase_budget_cap_exceeded') return code;
  const { limitCode } = error;
  return limitCode === 'purchase_limit_missing' || limitCode === 'purchase_limit_damaged' ? limitCode : code;
}

const isOutward = code => Object.hasOwn(OUTWARD_REFUSALS, code);
const DUPLICATE_LISTING_TEXT = 'The Listing appears twice in the directory, nothing was bought, try again later.';
const duplicateListings = new WeakSet();
/** Mark a local listing_mismatch caused by two matching directory rows. */
export const markDuplicateListing = error => { duplicateListings.add(error); return error; };
/**
 * The closed answer `{code, message?, blockingPurchaseId?, fields?}` of a tool for anything thrown. Seller answers always leave as
 * `buyer_operation_refused`. Whole-call fixed sentences leave only through the shared proof rule in `fixedRefusalText`.
 */
export function toolRefusal(error) {
  try {
    if (isSellerAnswer(error)) return { code: REFUSED };
    if (isHeldUnmatched(error)) return { code: HELD_UNMATCHED, message: plainRefusal(HELD_UNMATCHED) };
    const open = openStarts.get(error);
    if (open) return telling({ code: 'purchase_in_progress', message: open.message, blockingPurchaseId: open.id }, open.message);
    const code = codeOf(error);
    if (code === 'funded_purchase_unavailable' && isClaimRefusal(error)) return telling({ code, message: SEPARATE_FOLDERS }, SEPARATE_FOLDERS);
    if (code === 'listing_mismatch' && duplicateListings.has(error)) return telling({ code, message: DUPLICATE_LISTING_TEXT }, DUPLICATE_LISTING_TEXT);
    const details = code === 'purchase_wallet_blocked' ? blockedWalletDetails(error) : error.details;
    if (!(error instanceof OperationError || isOutward(code))) return { code: REFUSED };
    const gateText = gateRefusalText({ code, details }), fixed = gateText ? null : fixedRefusalText(code, error), message = gateText ?? fixed;
    const out = { code, ...(message && { message }), ...(gateText && code === 'purchase_wallet_blocked' && { blockingPurchaseId: details.blockingPurchaseId }),
      ...(gateText && code === 'buy_input_invalid' && { fields: details.fields }) };
    return fixed ? carryRefusalProof(out, error) : out;
  } catch { return { code: REFUSED }; }
}
