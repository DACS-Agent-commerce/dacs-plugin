// Frees a buyer wallet whose planned Agreement CREATE never reached it, and ends a purchase whose request no wallet fetched.
//
// A wallet is freed only on the client's own `{ retired: true }`; every other answer leaves it locked. The delivery record is read
// first: a fetched request, or a record that cannot be read, is never asked about. Nothing here signs or sends.
import { transaction } from '../store/database.mjs';

const ANCHOR_INTENT = 'protocol_wallet_anchor_intent', ANCHOR_NOT_ISSUED = 'protocol_wallet_anchor_not_issued', FENCED = 'wallet-fenced';
const NEWEST = 100, NOTHING_HELD = 'agreement_plan_missing';
const ENDED = new Set(['cancelled', 'expired', 'agreement_rejected']);
// The release state of each refusal of the client; any other one is uncertain.
const REFUSED = new Map([['agreement_handoff_issued', 'may-have-been-sent'], ['agreement_signed_record_present', 'may-have-been-sent'],
  ['agreement_anchor_unproven', 'may-have-been-sent'], ['agreement_delivery_unproven', 'record-unreadable'], ['agreement_handoff_unproven', 'cannot-be-proven'],
  ['agreement_lane_held', 'held-by-another'], ['journal-busy', 'try-again'], ['journal-reentrant', 'try-again']]);

const elapsed = ({ status, expiresAt }, now) => status === 'agreement_pending' && Date.parse(expiresAt) <= Math.max(now(), Date.now());
/** Whether a purchase has ended unpaid, or its time has passed and nobody saved that yet. */
export const hasRunOut = (operation, now) => ENDED.has(operation.status) || elapsed(operation, now);
const isAnchored = operation => Boolean(operation.state.protocol?.agreement);
/** Returns the last wallet anchor event of a purchase, or undefined. */
export const lastAnchorEvent = (ops, id) => ops.history(id).findLast(({ type }) => type === ANCHOR_INTENT || type === ANCHOR_NOT_ISSUED);
/** Whether the last anchor event says that another purchase held the wallet, so this one made no plan. */
export const stoppedByLock = event => event?.type === ANCHOR_NOT_ISSUED && event.data.reason === FENCED;
/** Whether the last anchor event is an intent that no later event took back. */
export const anchorStands = event => event?.type === ANCHOR_INTENT;

// The wallet's purchases that may hold it, newest first. One the lock itself stopped made no plan.
function* plannedPurchases({ ops, accountId, wallet }) {
  for (const operation of ops.list(accountId, NEWEST)) {
    if (operation.kind !== 'purchase' || operation.terms.buyer?.wallet !== wallet) continue;
    const event = lastAnchorEvent(ops, operation.id);
    if (event && !stoppedByLock(event)) yield { operation, event };
  }
}

/** Returns the id of the purchase that holds the wallet by the app's own records, or null when they do not name one. */
export function walletHolder(buyer) {
  for (const { operation, event } of plannedPurchases(buyer)) if (!isAnchored(operation)) return anchorStands(event) ? operation.id : null;
  return null;
}

// `fetched`, `unfetched` or `unreadable`: what the delivery's record says about the request of a purchase.
function fetchState(delivery, args) {
  try {
    const record = delivery.releaseRecord(args);
    return !record.complete ? 'unreadable' : record.delivery?.state === 'claimed' ? 'fetched' : 'unfetched';
  } catch { return 'unreadable'; }
}

/**
 * Ends one purchase whose request no wallet fetched, in one write transaction, so a signature, a stored request or a fetch of the
 * same moment goes wholly before or after it. `why` is `start` or `agreement` for a buyer's No on that page, or `expired`.
 * Returns `{ state, page, buyerSigned }`; every state but `ended` wrote nothing. Throws only what the purchase's own store throws.
 */
export function endAgreement({ db, ops, delivery, accountId, operationId, why, now }) {
  return transaction(db, () => {
    const operation = ops.get(accountId, operationId), protocol = operation?.state.protocol;
    const answer = (state, page = why) => ({ state, page, buyerSigned: Boolean(protocol?.sessionDelegation?.signature || protocol?.sessionBegin?.body || protocol?.buyerBundle || protocol?.signatures) });
    const pending = operation?.status === 'agreement_pending';
    if (!operation || isAnchored(operation) || !(pending || ENDED.has(operation.status))) return answer('not-pending');
    const fetched = fetchState(delivery, { accountId, operationId });
    if (fetched !== 'unfetched') return answer(fetched === 'fetched' ? 'already-started' : 'record-unreadable', 'agreement');
    if (!pending) return answer('ended');
    if (why === 'start' && protocol?.signatures) return answer('already-started');
    if (why === 'expired' && !elapsed(operation, now)) return answer('not-pending');
    ops.transition(operationId, 'agreement_pending', why === 'expired' ? 'expired' : 'cancelled',
      { data: { reason: why === 'expired' ? 'approval window elapsed' : 'the buyer declined; no wallet fetched the Agreement request' } });
    return answer('ended');
  });
}

/**
 * Asks the client to free the wallet from the newest ended purchase that may hold it, and goes on to the next older one while the
 * answer is that a purchase holds nothing. `act` runs a purchase action through the facade's own steps, and `end` saves the expiry
 * of a purchase nobody opened again. Returns null, or a frozen `{ state, purchaseId }`. A refusal never throws.
 */
export async function releaseUnsentAgreement({ act, end, delivery, ops, accountId, wallet, now, pathHeld }) {
  if (pathHeld()) return null;
  let unread = null, purchaseId = null;
  const tell = state => Object.freeze({ state, purchaseId });
  try {
    for (const { operation } of plannedPurchases({ ops, accountId, wallet })) {
      const ended = ENDED.has(operation.status), args = { accountId, operationId: operation.id };
      if (!ended && !elapsed(operation, now)) continue;
      if (isAnchored(operation)) return unread;
      purchaseId = operation.id;
      const fetched = fetchState(delivery, args);
      if (fetched === 'fetched') return tell('may-have-been-sent');
      if (fetched === 'unreadable') { unread ??= tell('record-unreadable'); continue; }
      if (!ended) {
        const { state } = end({ ...args, why: 'expired' });
        if (state === 'already-started') return tell('may-have-been-sent');
        if (state === 'record-unreadable') unread ??= tell(state);
        if (state !== 'ended') continue;
      }
      try {
        const { retired } = await act('retireUnsentAgreementPlan', args);
        const answer = tell(retired === true ? 'free' : 'uncertain');
        return answer.state === 'free' && unread ? unread : answer;
      } catch (error) {
        if (error?.code !== NOTHING_HELD) return tell(REFUSED.get(error?.code) ?? 'uncertain');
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
