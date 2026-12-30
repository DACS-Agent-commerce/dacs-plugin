import {stoppedDelivery} from './purchase-store.mjs';

// An ordinary delivery retry waits one seller deadline after the last update. A local stop can resume as soon as it ends.
export const DELIVERY_ANSWER_MS = 15_000;
const PAYMENT_ROUTE = '/dacs/v1/payments';
const DELIVERY_STAGES = ['seller-committed', 'payment-observed', 'native-payment-evidence-held', 'payment-evidenced', 'delivery-ready', 'delivered'];

function lastPayment(protocol) {
  // The client numbers handoffs by protocol revision. A tie cannot identify the latest answer.
  let highest = -1, last;
  for (const entry of Object.values(protocol.delegatedCommandHandoffs ?? {})) {
    if (entry?.route !== PAYMENT_ROUTE) continue;
    const revision = Number.isSafeInteger(entry.revision) && entry.revision > 0 ? entry.revision : 0;
    if (revision > highest) { highest = revision; last = entry; }
    else if (revision === highest) last = undefined;
  }
  return last;
}

/** Only an explicit rejection of the payment decides delivery. A refusal of a request leaves the order open. */
export function deliveryRefused(operation) {
  const protocol = operation?.state?.protocol;
  if (operation?.status !== 'settled_verified' || !protocol || protocol.delivery) return false;
  if (protocol.nativeEvidence?.sellerStatus === 'rejected') return true;
  const last = lastPayment(protocol);
  if (last?.refusal) return false;
  return last?.answer?.result?.answer?.status === 'rejected';
}

/** Only a complete delivery in the buyer's record or a final answer ends the wait at a payment stage. */
export function deliveryPending(operation) {
  const protocol = operation?.state?.protocol;
  return operation?.status === 'settled_verified' && DELIVERY_STAGES.includes(protocol?.stage)
    && (!protocol.delivery || Boolean(protocol.delivery.evidenceHold)) && !deliveryRefused(operation);
}

/** A signed payment request refusal that the client returns from its saved answer. Delivery is still unknown. */
export function deliveryRequestRefused(operation) {
  if (!deliveryPending(operation)) return false;
  const {status, error} = lastPayment(operation.state.protocol)?.refusal ?? {};
  return Number.isInteger(status) && status >= 400 && status < 500
    && !(status === 408 && error === 'peer_expired') && !(status === 409 && error === 'peer_request_replayed');
}

/** The saved update time in milliseconds. A purchase without a readable time counts as the one that waited longest. */
export function lastUpdateOf(operation) {
  const at = Date.parse(operation?.updatedAt);
  return Number.isFinite(at) ? at : -Infinity;
}

/** Whether the client may check a verified payment for an outstanding seller answer. */
export function deliveryDue(operation, readHistory, now) {
  if (!deliveryPending(operation)) return false;
  const {sellerSuspension} = operation.state.protocol;
  if (sellerSuspension) {
    if (!sellerSuspension.id) return false;
    if (stoppedDelivery(operation, readHistory)) return true;
    if (sellerSuspension.cause !== 'explicit_resume_required' || (sellerSuspension.path && sellerSuspension.path !== PAYMENT_ROUTE)) return false;
  }
  // An unreadable or future time says nothing about the wait. The caller keeps the pause after its own question.
  const wait = now - Date.parse(operation.updatedAt);
  return !Number.isFinite(wait) || wait < 0 || wait >= DELIVERY_ANSWER_MS;
}
