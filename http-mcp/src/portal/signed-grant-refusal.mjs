import { OperationError } from '../operations.mjs';
import { APPROVAL_WITHDRAWN, approvalWithdrawnError } from '../sdk/approval-withdrawal.mjs';

const SIGNED_LANE = 'signed_relay_recovery_unavailable';

/** Returns the refusal (409) of a payment that may already have signed, or that was closed for a cancel. */
export const paymentAccessRefused = () => new OperationError(SIGNED_LANE, 'This purchase may already have signed, so it gets no new relay access. Do not pay again. Check its status.');

/**
 * Returns the answer for an error thrown while a capability and its signed grant are issued. An error whose own
 * `causeCode` is signed_relay_recovery_unavailable or approval_withdrawn becomes that OperationError (409);
 * any other error, a RelayAccessError (403) included, is returned unchanged.
 */
export function signedGrantRefusal(error) {
  if (!Object.hasOwn(Object(error), 'causeCode')) return error;
  if (error.causeCode === APPROVAL_WITHDRAWN) return approvalWithdrawnError(error);
  if (error.causeCode !== SIGNED_LANE) return error;
  return paymentAccessRefused();
}
