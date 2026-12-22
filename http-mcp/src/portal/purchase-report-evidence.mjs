// Keeps a wallet's payment report as unverified evidence without continuing the purchase. The report is the page's
// word: it is stored for display and never changes a status, settles anything or reaches the seller.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../operations.mjs';
import { transaction } from '../store/database.mjs';
import { cutText } from '../util/text.mjs';
import { handoffExpiry } from '../wallet/relay-access.mjs';

const MAX_OPERATION_ID_LENGTH = 256;
const MAX_HANDOFF_TOKEN_LENGTH = 1024;
// The bounds of the purchase_wallet_reports table (src/store/database.mjs).
const MAX_REPORTS = 8;
const MAX_ERROR_LENGTH = 200;
const HASH = /^[0-9a-f]{64}$/;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
// The statuses in which a wallet may already have sent the payment.
const REPORTABLE_STATUSES = new Set(['payment_handoff', 'payment_uncertain', 'broadcast_reported']);

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
// An unpaired surrogate is stored and hashed as U+FFFD, so two different ids or tokens could match one stored value.
const boundedText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value.isWellFormed();
const validClock = (ms) => Number.isSafeInteger(ms) && ms >= 0;
const invalidReport = (message) => new OperationError('invalid_report', message);

// The report as stored and hashed, with null for each absent member. Empty error text counts as absent.
function readReport({ txHash = null, walletError = null, walletErrorCode = null }) {
  if (txHash !== null && !matches(HASH, txHash)) throw invalidReport('the transaction hash must be 64 lowercase hex characters');
  // SQLite's length() stops at a NUL, so the table's bounds could not check such text.
  if (walletError !== null && (typeof walletError !== 'string' || walletError.includes('\0'))) throw invalidReport('the wallet error must be text');
  if (walletErrorCode !== null && !matches(ERROR_CODE, walletErrorCode)) throw invalidReport('the wallet error code is not valid');
  const errorText = cutText(walletError ?? '', MAX_ERROR_LENGTH).toWellFormed() || null;
  if (errorText === null && (txHash === null || walletErrorCode !== null)) throw invalidReport('a report needs a transaction hash or a wallet error, and an error code needs its error');
  return { txHash, walletError: errorText, walletErrorCode };
}

const walletReport = (row) => ({ seq: row.seq, txHash: row.tx_hash, walletError: row.wallet_error, walletErrorCode: row.wallet_error_code, recordedAt: row.recorded_at });

/**
 * Returns `{ record }` over the app database `db` and its operation store `ops`.
 * `record({ operationId, token, txHash, walletError, walletErrorCode })` keeps one report for a purchase whose payment
 * handoff the token opens, and returns `{ operation, verification: null, walletReports }`: the purchase unchanged and
 * every report kept for it, oldest first, as `{ seq, txHash, walletError, walletErrorCode, recordedAt }`. An identical
 * report is kept once. It is synchronous, and calls no purchase action, seller, signer or relay.
 * Throws OperationError and stores nothing: `not_found` for an unknown, mismatched or expired handoff, `not_configured`
 * when the purchase cannot be read, `invalid_report` for a malformed report or a purchase in another status, and
 * `evidence_limit` for a ninth different report. A failed write throws the store's own error.
 */
export function createPurchaseReportRecorder({ db, ops, now = () => Date.now() }) {
  const purchase = db.prepare('SELECT account_id, kind, handoff_token_hash, handoff_expires_at FROM operations WHERE id = ?');
  const reports = db.prepare('SELECT * FROM purchase_wallet_reports WHERE operation_id = ? ORDER BY seq');
  const insert = db.prepare(`INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, wallet_error, wallet_error_code, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);

  // NaN, which validClock refuses, for a clock that throws.
  function currentTime() {
    try { return now(); } catch { return NaN; }
  }

  function readPurchase(operationId, token) {
    try {
      return { row: purchase.get(operationId), operation: ops.getByHandoff(operationId, token) };
    } catch (cause) {
      throw new OperationError('not_configured', 'this purchase cannot be read, so the wallet report was not recorded', undefined, { cause });
    }
  }

  // The client's own handoff checks (its portal capability is not exported): the purchase and the time it was admitted.
  function admit(operationId, token) {
    const refused = new OperationError('not_found', 'unknown or invalid approval link');
    if (!boundedText(operationId, MAX_OPERATION_ID_LENGTH) || !boundedText(token, MAX_HANDOFF_TOKEN_LENGTH)) throw refused;
    const { row, operation } = readPurchase(operationId, token);
    if (!row || row.kind !== 'purchase' || !matches(HASH, row.handoff_token_hash)) throw refused;
    const admittedAt = currentTime(), expiry = handoffExpiry(row.handoff_expires_at);
    if (![admittedAt, Date.now()].every((clock) => validClock(clock) && expiry > clock)) throw refused;
    if (!operation || operation.id !== operationId || operation.kind !== 'purchase' || operation.accountId !== row.account_id) throw refused;
    const wallet = operation.terms?.buyer?.wallet;
    if (typeof wallet !== 'string' || !wallet) throw refused;
    return { operation, admittedAt };
  }

  function record({ operationId, token, txHash, walletError, walletErrorCode }) {
    const { operation, admittedAt } = admit(operationId, token);
    if (!REPORTABLE_STATUSES.has(operation.status)) throw invalidReport(`a purchase that is ${operation.status} takes no wallet report`);
    const report = readReport({ txHash, walletError, walletErrorCode });
    const digest = sha256Hex(canonicalize(report));
    const walletReports = transaction(db, () => {
      const kept = reports.all(operationId);
      if (!kept.some((row) => row.report_digest === digest)) {
        const seq = (kept.at(-1)?.seq ?? 0) + 1;
        if (seq > MAX_REPORTS) throw new OperationError('evidence_limit', `this purchase already holds ${MAX_REPORTS} wallet reports`);
        insert.run(operationId, seq, digest, report.txHash, report.walletError, report.walletErrorCode, new Date(admittedAt).toISOString());
      }
      return reports.all(operationId).map(walletReport);
    });
    return { operation, verification: null, walletReports };
  }

  return { record };
}
