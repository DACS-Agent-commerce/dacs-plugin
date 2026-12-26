// A buyer's withdrawal of one purchase approval: its only write, and the guard of the two steps it must refuse. It is saved
// as operations.withdrawn_at, once and for good; the client reads that column before each delegated seller request, and two
// triggers of the app database (../store/database.mjs) refuse an approval or a payment handoff saved after it. It frees no
// wallet and refunds nothing.
import { OperationError } from '@kynesyslabs/dacs-client';
import { transaction } from '../store/database.mjs';

// The statuses of a purchase whose payment was not handed to the wallet.
const BEFORE_HANDOFF = new Set(['agreement_pending', 'awaiting_approval', 'approved']);
const SQLITE_CONSTRAINT_TRIGGER = 1811;
const TRIGGER_MESSAGE = 'dacs_approval_withdrawn';

/** Refusal code for a purchase whose approval was withdrawn. */
export const APPROVAL_WITHDRAWN = 'approval_withdrawn';
/** Whether a saved operations row has a committed withdrawal. */
export const isWithdrawn = (operation) => operation?.withdrawn_at != null;
/** Returns an OperationError for a withdrawn purchase approval. */
export const approvalWithdrawnError = (cause) => new OperationError(APPROVAL_WITHDRAWN, 'the approval of this purchase was withdrawn', undefined, { cause });
const withdrawn = approvalWithdrawnError;
const notFound = () => new OperationError('not_found', 'operation not found');

/**
 * Returns `withdrawApproval(purchaseId, accountId)`, which saves the time of `now` as the purchase's withdrawal and returns
 * true once that is committed. It refuses, changing nothing, with OperationError not_found for a purchase that is not this
 * account's, approval_withdrawn for one already withdrawn, and invalid_state unless the saved purchase clearly says that no
 * payment was handed to the wallet. A database or clock failure throws its own error. Throws TypeError without a usable
 * `db` or synchronous `now`.
 */
export function createApprovalWithdrawal({ db, now }) {
  if (typeof db?.prepare !== 'function' || typeof now !== 'function' || Object.prototype.toString.call(now) === '[object AsyncFunction]') {
    throw new TypeError('an approval withdrawal needs the app database and its synchronous clock');
  }
  return (purchaseId, accountId) => transaction(db, () => {
    const row = db.prepare(`SELECT status, withdrawn_at, EXISTS (SELECT 1 FROM write_coordinates WHERE operation_id = operations.id) AS handed_out
      FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'`).get(purchaseId, accountId);
    if (!row) throw notFound();
    if (row.withdrawn_at !== null) throw withdrawn();
    if (row.handed_out !== 0 || !BEFORE_HANDOFF.has(row.status)) {
      throw new OperationError('invalid_state', `the approval of a purchase that is ${row.status} cannot be withdrawn`, { status: row.status });
    }
    const time = now();
    if (!Number.isSafeInteger(time)) throw new TypeError('the clock reads no time, so nothing was withdrawn');
    const { changes } = db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ? AND withdrawn_at IS NULL').run(new Date(time).toISOString(), purchaseId);
    if (changes !== 1) throw withdrawn();
    return true;
  });
}

/**
 * Runs `invoke()` once, for a step that approves or hands out the payment of the account's purchase, and passes on what it
 * returns or throws. A purchase withdrawn before the call refuses with OperationError approval_withdrawn without running it,
 * and one withdrawn during the call refuses the same way once the database has rolled that step back. Throws not_found when
 * the account has no such purchase.
 */
export async function withWithdrawalGuard({ db, accountId, operationId, invoke }) {
  const row = db.prepare("SELECT withdrawn_at FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'").get(operationId, accountId);
  if (!row) throw notFound();
  if (row.withdrawn_at !== null) throw withdrawn();
  try {
    return await invoke();
  } catch (error) {
    if (error?.code === 'ERR_SQLITE_ERROR' && error.errcode === SQLITE_CONSTRAINT_TRIGGER && error.message === TRIGGER_MESSAGE) throw withdrawn(error);
    throw error;
  }
}
