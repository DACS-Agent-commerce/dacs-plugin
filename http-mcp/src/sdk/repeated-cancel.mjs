// Recognizes a cancel that is asked again: the purchase is saved as cancelled, and the saved record shows that a cancel ended it.
import { PAYMENT_CANCEL_REASON } from './restart-payment-cancel.mjs';
import { CANCEL_REASON } from './restart-readback.mjs';

// The reasons that the purchase client saves with a cancel in which nothing was sent. An unknown one is not recognized.
const BY_CLIENT = ['cancelled by account owner',
  'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer'];
const AFTER_RESTART = [CANCEL_REASON, PAYMENT_CANCEL_REASON];

/** The sentence that answers a cancel of a purchase that is cancelled already. */
export const alreadyCancelledText = (operationId) => `Already cancelled: ${operationId}.`;

/**
 * Returns `repeatedCancel({ accountId, operationId })`: the answer to a cancel that is asked again, or null when the record does not
 * show one. It only reads. An end that the page saved, a hash that was reported for the purchase, a cancel after a restart whose
 * record is not whole, and a record that cannot be read all give null, and the caller's own refusal stands.
 */
export function createRepeatedCancel({ db, ops }) {
  const record = db.prepare(`SELECT o.withdrawn_at AS withdrawnAt, (SELECT state FROM purchase_session_recovery WHERE operation_id = o.id) AS recovery,
    EXISTS (SELECT 1 FROM purchase_wallet_reports WHERE operation_id = o.id AND tx_hash IS NOT NULL)
      OR EXISTS (SELECT 1 FROM write_coordinates WHERE operation_id = o.id AND reported_tx_hash IS NOT NULL) AS hashReported FROM operations o WHERE o.id = ?`);
  return function repeatedCancel({ accountId, operationId }) {
    try {
      const operation = ops.get(accountId, operationId);
      if (operation?.status !== 'cancelled') return null;
      const history = ops.history(operationId), end = history.findLastIndex(({ type }) => type === 'cancelled'), reason = history[end]?.data.reason;
      const { withdrawnAt, recovery, hashReported } = record.get(operationId);
      const shown = AFTER_RESTART.includes(reason) ? end === history.length - 1 && withdrawnAt !== null && recovery === 'terminal' : BY_CLIENT.includes(reason);
      return shown && !hashReported ? { operation, cancelled: true, message: alreadyCancelledText(operationId) } : null;
    } catch { return null; }
  };
}
