/**
 * Returns `notSent({ id, accountId }, read)`: whether saved facts prove that a native payment was not sent. Signed admission granted this
 * handoff, the wallet's error came after the handoff, no event or kept report names a hash, and the relay took no signed step for
 * it. `read` is the purchase's status when the caller has it already, else `statusOf(accountId, id)` reads it. It is worked out on
 * each call and never saved. A fact that is missing or cannot be read answers false.
 */
export function createPaymentNotSent({ db, statusOf, hasPaymentGrant, signedLane }) {
  const anyRecordedHash = db.prepare('SELECT 1 FROM purchase_wallet_reports WHERE operation_id = ? AND tx_hash IS NOT NULL LIMIT 1');
  return ({ id: operationId, accountId }, read = null) => {
    try {
      const { operation, coordinates, history, protocol } = read ?? statusOf(accountId, operationId);
      const handoff = history.findLastIndex(({ type }) => type === 'payment_handoff'), since = history.slice(handoff + 1);
      return Boolean(handoff >= 0 && protocol?.nativePayment && ['payment_handoff', 'payment_uncertain'].includes(operation.status)
        && since.some(({ type }) => type === 'wallet_error') && coordinates && coordinates.reportedTxHash == null && !since.some(({ data }) => data?.txHash || data?.hashNamed)
        && !anyRecordedHash.get(operationId) && hasPaymentGrant(operationId) && signedLane({ operationId, kind: 'pay' }) === 'unsigned');
    } catch { return false; }
  };
}
