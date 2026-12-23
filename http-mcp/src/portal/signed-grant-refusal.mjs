import { OperationError } from '../operations.mjs';

const SIGNED_LANE = 'signed_relay_recovery_unavailable';

/**
 * Returns the answer for an error thrown while a capability and its signed grant are issued. An error whose own
 * `causeCode` is signed_relay_recovery_unavailable (the lane has already signed) becomes that OperationError (409);
 * any other error, a RelayAccessError (403) included, is returned unchanged.
 */
export function signedGrantRefusal(error) {
  if (!Object.hasOwn(Object(error), 'causeCode') || error.causeCode !== SIGNED_LANE) return error;
  return new OperationError(SIGNED_LANE, 'this purchase already signed through the relay, so no new relay access is issued; read back its outcome');
}
