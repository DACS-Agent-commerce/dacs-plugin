import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

// What the portal tells the buyer when the client answers approve or handoff with a refusal code and no
// transaction. The text is this plugin's own; nothing from the seller, the listing or the client's message is
// repeated. `approvalValid` is true only where the client states that the approval stays; the portal treats any
// other value as not valid and offers no retry that reuses the approval.
const REFUSALS = Object.freeze({
  listing_recheck_unavailable: { approvalValid: true, retryRead: true,
    message: 'The listing could not be checked again just now. Your payment approval stays valid. No payment was signed or sent. Check the listing again shortly.' },
  payment_time_too_short: { approvalValid: false, retryRead: false,
    message: 'Too little time is left for this payment. No payment was signed or sent. Cancel this purchase in ChatGPT before starting a new one.' },
  payment_terms_cancelled: { approvalValid: false, retryRead: false,
    message: 'This payment would repeat a cancelled purchase\'s payment terms, so it was not offered for signing. No payment was sent. Cancel this purchase in ChatGPT.' },
  native_payment_already_issued: { approvalValid: false, retryRead: false,
    message: 'This payment was already given to a wallet and may have been sent. Do not pay again. Check the status.' },
  node_build_unreviewed: { approvalValid: null, retryRead: false,
    message: 'The node\'s software has not been reviewed for payments, so no payment was offered for signing or sent.' },
});
const UNRECOGNIZED = { approvalValid: null, retryRead: false, message: 'No payment was offered in this attempt. Check the saved payment status before continuing.' };

// Keep the refusal flags independent of the order and payment evidence used for display.
function progressMessage(operation, code, message) {
  const p = operation?.state?.protocol, status = operation?.status;
  const submitted = [p?.agreement?.anchorReceipt, p?.walletAnchorReceipt]
    .some(r => typeof r?.transactionRef?.value === 'string' && r.transactionRef.value.trim());
  const signed = p?.signatures?.agreement;
  const uncertain = !submitted && (signed || p?.walletAnchorClaimed || p?.agreement || p?.walletAnchorReceipt);
  const order = submitted ? 'The signed order (Agreement) was submitted. '
    : uncertain ? (signed ? 'The Agreement signature is saved. ' : '') + 'Order submission is unconfirmed. Do not sign again. ' : '';
  if (status === 'settled_verified') return order + 'Payment verified on the chain. Do not pay again.';
  const payments = DACS_SELLER_HTTP_PATHS.payments;
  if (code === 'native_payment_already_issued'
      || ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'payment_mismatch', 'payment_failed', 'superseded'].includes(status)
      || p?.nativePaymentLaneIssued || p?.transfer || p?.claim || p?.paymentEvidence || p?.nativeEvidence || p?.stage === 'payment-observed'
      || p?.sellerRequests?.[payments] || p?.sellerSuspension?.path === payments
      || Object.values(p?.delegatedCommandHandoffs ?? {}).some(entry => entry?.route === payments)) {
    return order + REFUSALS.native_payment_already_issued.message;
  }
  if (status === 'awaiting_approval') return order + 'Payment approval is pending. No payment was signed or sent.';
  if (uncertain || (operation && status !== 'approved')) return order + UNRECOGNIZED.message;
  if (status === 'approved' && code !== 'listing_recheck_unavailable') return order + 'Payment was approved. ' + message;
  return order + message;
}

/** Only plugin-authored text is returned, even for an unrecognized code. */
export function handoffRefusal(code, operation) {
  const refusal = Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : UNRECOGNIZED;
  return Object.freeze({ code, ...refusal, message: progressMessage(operation, code, refusal.message) });
}
