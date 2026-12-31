import { NotConfiguredError, SellerRefusedError, SellerUnavailableError, sellerFailureCause } from '@kynesyslabs/dacs-client';
import { OperationError } from '../operations.mjs';
import { AccountError } from '../accounts.mjs';
import { OutboundError } from '../util/http.mjs';
import { allowlistedCause, sellerRefusalCode } from '../util/allowlisted-cause.mjs';
import { purchaseRefusalText } from '../sdk/purchase-refusals.mjs';
import { ordinaryRefusalText } from '../portal/purchase-resume.mjs';
import { isSellerRefusal } from '../portal/start-disposition.mjs';
import { sellerData } from './seller-content.mjs';
import { PURCHASES_OFF_TEXT } from './tp1-text.mjs';

// Refusals whose whole message is this server's own fixed text (src/sdk/purchase-hold.mjs).
const FIXED_REFUSALS = new Set(['purchase_path_held', 'agreement_mode_required']);

const hasMessage = value => typeof value === 'string' && value.trim().length > 0;

function refusal(code, message, { fixed = false, details, cause, buyerFunding, known = true } = {}) {
  if (!hasMessage(message)) {
    message = `The request was refused (${sellerRefusalCode({ code }) ?? 'unknown'}).`;
    fixed = true;
  }
  return Object.freeze({ code, message, fixed, known, ...(details ? { details } : {}),
    ...(cause ? { cause } : {}), ...(buyerFunding ? { buyerFunding } : {}) });
}

/** Returns the tool refusal to render. Unknown errors return a fixed message and are logged by the caller. */
export function classifyToolError(error) {
  // A saved refusal can also stand for an answer the seller left open, so its sentence does not call it final.
  if (isSellerRefusal(error)) {
    return refusal('seller_refused', error instanceof SellerRefusedError ? 'the seller refused this request' : 'the seller did not accept this request', {
      fixed: true, cause: sellerRefusalCode(error),
      details: hasMessage(error.message) ? { sellerMessage: sellerData(error.message) } : undefined,
    });
  }
  if (error instanceof OperationError || error instanceof AccountError) {
    if (error instanceof OperationError && error.code === 'sdk_purchases_off') {
      return refusal(error.code, PURCHASES_OFF_TEXT, { fixed: true });
    }
    if (error instanceof OperationError && FIXED_REFUSALS.has(error.code)) return refusal(error.code, error.message, { fixed: true });
    const text = error instanceof OperationError ? (purchaseRefusalText(error.code) ?? ordinaryRefusalText(error.code)) : null;
    if (text) return refusal(error.code, text, { fixed: true, details: error.details });
    const cause = error instanceof OperationError && error.code === 'profile_not_admitted' ? allowlistedCause(error) : undefined;
    return refusal(error.code, error.message, { details: error.details, buyerFunding: error.buyerFunding, cause });
  }
  if (error instanceof NotConfiguredError) return refusal('not_configured', error.message);
  if (error instanceof OutboundError) {
    const code = error.kind === 'unavailable' ? 'upstream_unavailable' : 'upstream_invalid';
    return refusal(code, hasMessage(error.message) ? `upstream ${error.kind}: ${error.message}` : undefined);
  }
  if (error instanceof SellerUnavailableError) {
    return refusal('seller_unavailable', error.message, { cause: sellerFailureCause(error.causeCode) });
  }
  return refusal('internal_error', 'The server failed to complete this request.', { fixed: true, known: false });
}
