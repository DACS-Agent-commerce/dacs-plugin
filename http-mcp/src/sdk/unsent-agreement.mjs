// Frees a buyer wallet whose planned Agreement CREATE never reached it or is proven spent, and ends a purchase whose request no
// wallet fetched.
//
// A wallet is freed only on the client's own `{ retired: true }`; every other answer leaves it locked. The delivery record is read
// first: a fetched request that is not retired, or a record that cannot be read, is never asked about. Nothing here signs or sends.
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { transaction } from '../store/database.mjs';

const ANCHOR_INTENT = 'protocol_wallet_anchor_intent', ANCHOR_NOT_ISSUED = 'protocol_wallet_anchor_not_issued', FENCED = 'wallet-fenced';
const retiringClaims = new WeakMap();
const NOTHING_HELD = 'agreement_plan_missing';
const ENDED = new Set(['cancelled', 'expired', 'agreement_rejected']);
const PAYMENT_OPEN = new Set(['payment_handoff', 'broadcast_reported', 'payment_uncertain']);
const TERMINAL = new Set(['settled_verified', 'payment_failed', 'payment_mismatch', 'cancelled', 'agreement_rejected', 'terms_changed', 'superseded']);
// The release state of each refusal of the client; any other one is uncertain.
const REFUSED = new Map([['agreement_handoff_issued', 'may-have-been-sent'], ['agreement_signed_record_present', 'may-have-been-sent'],
  ['agreement_anchor_unproven', 'may-have-been-sent'], ['agreement_delivery_unproven', 'record-unreadable'], ['agreement_handoff_unproven', 'cannot-be-proven'],
  ['recovery_binding_changed', 'binding-changed'],
  ['agreement_lane_held', 'held-by-another'], ['journal-busy', 'try-again'], ['journal-reentrant', 'try-again'],
  // The stop is asked before a release starts.
  ['writes_stopped', 'try-again'], ['stop_check_failed', 'try-again'], ['stop_check_invalid', 'try-again'], ['stop_check_timeout', 'try-again']]);

const isPast = ({ expiresAt }, now) => Date.parse(expiresAt) <= Math.max(now(), Date.now());
const elapsed = (operation, now) => operation.status === 'agreement_pending' && isPast(operation, now);
/** Whether a purchase is saved as ended unpaid. */
export const hasEnded = ({ status }) => ENDED.has(status);
/** Whether a purchase has ended unpaid, or its time has passed and nobody saved that yet. */
export const hasRunOut = (operation, now) => hasEnded(operation) || elapsed(operation, now);
const isAnchored = operation => Boolean(operation.state.protocol?.agreement);
// A paid purchase's stages with nothing more to ask the seller for; the client's own text stands for them.
const DELIVERY_OVER = new Set(['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed']);
// A signed answer can still mean the payment command got no result (client refusedWithoutResult).
export function paymentRefused(protocol) {
  const [last] = Object.values(protocol?.delegatedCommandHandoffs ?? {}).filter(entry => entry.route === DACS_SELLER_HTTP_PATHS.payments)
    .sort((a, b) => b.revision - a.revision);
  if (protocol?.nativeEvidence?.sellerStatus === 'rejected' || last?.answer?.result?.answer?.status === 'rejected') return true;
  if (!last?.refusal) return false;
  const { status, error } = last.refusal;
  if (status === 409 && ['peer_request_replayed', 'context_session_terminal', 'context_job_closed'].includes(error)) return false;
  return last.answerClass ? last.answerClass === 'definite' : status >= 400 && status < 500 && ![408, 429].includes(status);
}
export const sellerReview = (protocol, attempt = protocol?.attempts?.at(-1)) =>
  attempt?.step === 'native-evidence' && attempt.retryLateReport === 'seller-review';
export const deliveryOpen = ({ status, terms, state: { protocol } }) => status === 'settled_verified' && Boolean(terms.protocol)
  && !protocol?.sellerSuspension && !DELIVERY_OVER.has(protocol?.stage) && !/-(rejected|failed)$/.test(protocol?.stage ?? '');
/** Returns the last wallet anchor event of a purchase, or undefined. */
export const lastAnchorEvent = (ops, id) => ops.history(id).findLast(({ type }) => type === ANCHOR_INTENT || type === ANCHOR_NOT_ISSUED);
/** Whether the last anchor event says that another purchase held the wallet, so this one made no plan. */
export const stoppedByLock = event => event?.type === ANCHOR_NOT_ISSUED && event.data.reason === FENCED;
/** Whether the last anchor event is an intent that no later event took back. */
export const anchorStands = event => event?.type === ANCHOR_INTENT;

// The wallet's purchases that may hold it, newest anchor event first (unanchored first on a tie). One the lock itself stopped made no plan.
function plannedPurchases({ ops, accountId, wallet }) {
  const planned = [];
  for (const operation of ops.listPurchasesOfWallet(accountId, wallet)) {
    const event = lastAnchorEvent(ops, operation.id);
    if (event && !stoppedByLock(event)) planned.push({ operation, event });
  }
  return planned.sort((a, b) => Date.parse(b.event.at) - Date.parse(a.event.at) || Number(isAnchored(a.operation)) - Number(isAnchored(b.operation)));
}

/** Returns the id of the purchase that holds the wallet by the app's own records, or null when they do not name one. */
export function walletHolder(buyer) {
  for (const { operation, event } of plannedPurchases(buyer)) if (!isAnchored(operation)) return anchorStands(event) ? operation.id : null;
  return null;
}

// `fetched`, `retired`, `waiting`, `absent` or `unreadable`: what the delivery's record says about the request of a purchase.
function fetchState(delivery, args) {
  try {
    const record = delivery.releaseRecord(args);
    if (record?.complete !== true || record.operationId !== args.operationId) return 'unreadable';
    if (record.delivery === null) return 'absent';
    const { state, requestHash } = record.delivery;
    if (typeof requestHash !== 'string' || !/^[a-f0-9]{64}$/.test(requestHash)) return 'unreadable';
    return state === 'claimed' ? 'fetched' : state === 'retired' ? 'retired' : state === 'issued' ? 'waiting' : 'unreadable';
  } catch { return 'unreadable'; }
}

// Whether a check of the purchase can still read the proof that its fetched or claimed request is spent: the delivery's own rules for a try.
const canBeProven = (delivery, operationId) => Boolean(delivery.unsignedRequest?.(operationId) || delivery.provableClaim?.(operationId));

function payLaneState(signedLane, operationId) {
  if (!signedLane) return null;
  try { return signedLane({ operationId, kind: 'pay' }); }
  catch { return 'unknown'; }
}

/**
 * Returns how a purchase read as `status` is shown: `{ status }`, or `{ status, outcomeUnknown: true }` with the status it waited in
 * when its time to approve is over and nothing proves that its request was not fetched or is spent, or with `paymentUnknown: true` when the
 * signed lane reader answers `unknown` (or cannot be read) for an open payment. The client reads and saves every elapsed
 * purchase as expired; some answers still carry the saved row, so the time is checked here too. `provable: true` says that a check
 * tries to prove the request spent. A paid purchase whose delivery is not verified yet is `{ status, deliveryOpen: true }`. Writes nothing.
 */
export function shownPurchase({ ops, delivery, signedLane = null, accountId, operationId, status, now }) {
  const operation = ops.get(accountId, operationId), { status: saved, state: { protocol } } = operation;
  const provable = () => (canBeProven(delivery, operationId) ? { provable: true } : {});
  if (deliveryOpen(operation)) return { status, deliveryOpen: true };
  if (signedLane && !TERMINAL.has(status)) {
    const lane = payLaneState(signedLane, operationId);
    if (lane === 'unknown' || (lane === 'signed' && !PAYMENT_OPEN.has(status))) {
      return { status: PAYMENT_OPEN.has(status) ? status : (PAYMENT_OPEN.has(saved) ? saved : 'payment_uncertain'), outcomeUnknown: true, paymentUnknown: true };
    }
  }
  if (status !== 'expired' && !(['agreement_pending', 'awaiting_approval'].includes(status) && isPast(operation, now))) {
    if ((status === 'agreement_pending' || (ENDED.has(status) && protocol?.walletAnchorClaimed && !protocol.walletAnchorReceipt))
      && !isAnchored(operation)) {
      const request = fetchState(delivery, { accountId, operationId });
      if (request === 'unreadable') return { status, outcomeUnknown: true, request, timeOver: false, ...provable() };
      if (status === 'agreement_pending' && protocol?.stage === 'agreement-signing' && request !== 'absent') return { status, delivery: request };
    }
    return { status };
  }
  // The client asks for the payment approval of an Agreement purchase only after the Agreement was found on the chain.
  const anchored = isAnchored(operation) || (saved === 'awaiting_approval' && Boolean(operation.terms.protocol));
  let request = 'anchored';
  if (!anchored) {
    // The client sets its mark before it gives the request to the server. The stored request then says whether a wallet fetched it;
    // with the mark but no stored request nothing says so.
    request = fetchState(delivery, { accountId, operationId });
    if (request === 'waiting' || request === 'retired' || (request === 'absent' && !protocol?.walletAnchorClaimed)) return { status: 'expired' };
  }
  return { status: saved === 'awaiting_approval' || protocol?.commitment ? 'awaiting_approval' : 'agreement_pending', outcomeUnknown: true, request, timeOver: true, ...provable() };
}

/**
 * Ends one purchase whose request no wallet fetched, in one write transaction, so a signature, a stored request or a fetch of the
 * same moment goes wholly before or after it. `why` is `start` or `agreement` for a buyer's No on that page, `expired`, or
 * `withdrawn` once the approval was taken back. Returns `{ state, page }`; every state but `ended` wrote nothing. For a fetched or claimed request
 * `provable` says whether a check can still prove it spent. Throws only what the purchase's own store throws.
 */
export function endAgreement({ db, ops, delivery, signedLane = null, accountId, operationId, why, now }) {
  return transaction(db, () => {
    const operation = ops.get(accountId, operationId), protocol = operation?.state.protocol;
    const answer = (state, page = why) => ({ state, page });
    const pending = operation?.status === 'agreement_pending';
    if (!operation || isAnchored(operation) || !(pending || ENDED.has(operation.status))) return answer('not-pending');
    if (payLaneState(signedLane, operationId) !== 'unsigned') return answer('record-unreadable', 'agreement');
    const fetched = fetchState(delivery, { accountId, operationId });
    if (fetched === 'fetched') return { ...answer('already-started', 'agreement'), provable: canBeProven(delivery, operationId) };
    if (fetched === 'unreadable') return { ...answer('record-unreadable', 'agreement'), ...(canBeProven(delivery, operationId) ? { provable: true } : {}) };
    if (!pending) return fetched === 'retired' ? { ...answer('ended', 'agreement'), retired: true, ...(delivery.forOperation?.(operationId) === null ? { missingClaim: true } : {}) } : answer('ended');
    if (why === 'start' && protocol?.signatures) return answer('already-started');
    if (why === 'fetched' || (why === 'expired' && !elapsed(operation, now))) return answer('not-pending');
    ops.transition(operationId, 'agreement_pending', why === 'expired' ? 'expired' : 'cancelled',
      { data: { reason: why === 'expired' ? 'approval window elapsed' : `the buyer ${why === 'withdrawn' ? 'withdrew the approval' : 'declined'}; no wallet fetched the Agreement request` } });
    return answer('ended');
  });
}

/**
 * Ends an open purchase whose fetched request is proven spent, inside the caller's own write transaction. Returns whether the purchase
 * is over unpaid; one with an Agreement, a payment lane or any other status stays as it is.
 */
export function endRetired({ ops, signedLane, accountId, operationId, now, missingClaim = false, unused = false }) {
  const operation = ops.get(accountId, operationId);
  if (!operation || isAnchored(operation) || payLaneState(signedLane, operationId) !== 'unsigned') return false;
  if (operation.status === 'agreement_pending') {
    ops.transition(operationId, 'agreement_pending', elapsed(operation, now) ? 'expired' : 'cancelled',
      { data: { reason: unused ? 'the Agreement signer closed unused and the Agreement address is empty'
        : missingClaim ? 'another transaction of this wallet used the account number of the claimed request and its Agreement address is empty'
        : 'a wallet fetched the Agreement request; another transaction of that wallet used its account number, and no Agreement stands at its address' } });
    return true;
  }
  return ENDED.has(operation.status);
}

/**
 * Asks the client to free the wallet from the newest ended purchase that may hold it, and goes on to the next older one while the
 * answer is that a purchase holds nothing. A fetched request is first tried with `retireFetched`, which resolves true once its purchase
 * is over on proof. `act` runs a purchase action through the facade's own steps, and `end` saves the expiry
 * of a purchase nobody opened again. A stop that comes up in the waits of this loop is met before each write: `act` asks for it
 * itself, and `stopped` is asked before `end`, so that purchase stays as it was for a later pass. Returns null, or a frozen
 * `{ state, purchaseId }`, with `provable: true` beside `record-unreadable` as in `endAgreement`. A refusal never throws.
 */
export async function releaseUnsentAgreement({ act, end, retireFetched = async () => false, delivery, signedLane, ops, accountId, wallet, now, pathHeld, stopped }) {
  if (pathHeld()) return null;
  let unread = null, purchaseId = null;
  const tell = (state, provable = false) => Object.freeze({ state: state === 'may-have-been-sent' && !canBeProven(delivery, purchaseId) ? 'stays-locked' : state, purchaseId, ...(provable ? { provable: true } : {}) });
  try {
    for (const { operation, event } of plannedPurchases({ ops, accountId, wallet })) {
      if (isAnchored(operation)) return unread;
      const args = { accountId, operationId: operation.id };
      let ended = ENDED.has(operation.status), fetched = fetchState(delivery, args);
      const payUnsigned = payLaneState(signedLane, operation.id) === 'unsigned';
      if (!payUnsigned) fetched = 'unreadable';
      if (fetched === 'fetched' && await retireFetched(operation.id)) [ended, fetched] = [true, fetchState(delivery, args)];
      if (!ended && !elapsed(operation, now)) continue;
      purchaseId = operation.id;
      if (fetched === 'fetched') return tell('may-have-been-sent');
      if (fetched === 'unreadable') { unread ??= tell('record-unreadable', payUnsigned && canBeProven(delivery, operation.id)); continue; }
      if (!ended) {
        if (stopped()) return tell('try-again');
        const { state, provable } = end({ ...args, why: 'expired' });
        if (state === 'already-started') return tell('may-have-been-sent');
        if (state === 'record-unreadable') unread ??= tell(state, provable);
        if (state !== 'ended') continue;
      }
      const missing = fetched === 'retired' && delivery.forOperation?.(operation.id) === null;
      if (missing && !anchorStands(event) && operation.state.protocol?.walletAnchor === null) continue;
      if (missing) {
        if (!retiringClaims.has(ops)) retiringClaims.set(ops, new Set());
        const pending = retiringClaims.get(ops);
        if (pending.has(operation.id)) return tell('try-again');
        pending.add(operation.id);
      }
      try {
        const { retired } = await act('retireUnsentAgreementPlan', args);
        const answer = tell(retired === true ? 'free' : 'uncertain');
        return answer.state === 'free' && unread ? unread : answer;
      } catch (error) {
        // The host can have saved retirement while the client still needs proof for the wallet.
        if (fetched === 'retired' && ['agreement_delivery_unproven', 'agreement_handoff_issued'].includes(error?.code)) return tell(missing ? 'claim-not-freed' : 'fetched-not-freed');
        if (error?.code !== NOTHING_HELD) return tell(REFUSED.get(error?.code) ?? 'uncertain');
      } finally {
        if (missing) retiringClaims.get(ops).delete(operation.id);
      }
    }
    return unread;
  } catch { return purchaseId ? tell('uncertain') : null; }
}

/** Runs the buyer's own `prepare` or `cancel` with the release before or after it, and adds its answer as `walletRelease`. */
export async function withWalletRelease(name, call, release) {
  const before = name === 'prepare' ? await release() : null;
  let result;
  try { result = await call(); } catch (error) {
    // The client saves the expiry of an elapsed purchase in the cancel that it refuses.
    if (name === 'cancel' && error?.code === 'invalid_state') await release();
    throw error;
  }
  const walletRelease = name === 'cancel' ? await release() : before;
  return walletRelease ? { ...result, walletRelease } : result;
}
