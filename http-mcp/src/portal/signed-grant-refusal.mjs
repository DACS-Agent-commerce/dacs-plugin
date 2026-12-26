import { OperationError } from '../operations.mjs';
import { APPROVAL_WITHDRAWN, approvalWithdrawnError } from '../sdk/approval-withdrawal.mjs';
import { JOURNAL_FULL_CODE, JOURNAL_FULL_MESSAGE, JOURNAL_FULL_RELAY_CAUSE } from '../wallet/relay-journal-room.mjs';
import { PAYMENT_WINDOW_ENDED, PAYMENT_WINDOW_ENDED_MESSAGE } from '../wallet/signed-relay-admission.mjs';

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
  if (error.causeCode === JOURNAL_FULL_RELAY_CAUSE) return new OperationError(JOURNAL_FULL_CODE, JOURNAL_FULL_MESSAGE);
  if (error.causeCode === PAYMENT_WINDOW_ENDED) return new OperationError(PAYMENT_WINDOW_ENDED, PAYMENT_WINDOW_ENDED_MESSAGE);
  if (error.causeCode !== SIGNED_LANE) return error;
  return paymentAccessRefused();
}
