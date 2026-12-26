// Relay wallet journal capacity limits, usage accounting, and room checks.
import {
  AGREEMENT_CREATE_FINISH_HEADROOM_BYTES,
  AGREEMENT_CREATE_JOURNAL_MAX_BYTES,
  AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES,
} from '../../public/portal/agreement-create-limits.mjs';
import { OperationError } from '../operations.mjs';
import { CLOSED_PURCHASE_STATUSES } from '../portal/agreement-create-delivery.mjs';
import { handoffExpiry } from './relay-access.mjs';

export const JOURNAL_FULL_CODE = 'journal_capacity';
export const JOURNAL_FULL_RELAY_CAUSE = 'signed_relay_journal_full';
export const JOURNAL_FULL_MESSAGE = "This server can't take new purchases or payments right now because its wallet journal is full or unreadable. Nothing was signed or paid in this step. Try again later.";
export const JOURNAL_WARN_PERCENT = 80;
// Eight open purchases per account before the Agreement begins, out of 348 full reservations.
const PREPARED_PER_ACCOUNT = 8;

// The wallet's confirm and dispatch passes together write six history rows.
// p1/signed, p1/confirm-started, p1/confirm-acknowledged, p2/signed,
// p2/dispatch-started, p2/dispatch-acknowledged (6 eb/ rows; 3 remain after confirm).
export const ROWS_PER_TX = 6;
export const ROWS_AFTER_CONFIRM = 3;
export const ROWS_PER_PURCHASE = ROWS_PER_TX * 2;
const STAGE_ROW_BYTES = 1024;
const b64Bytes = (raw) => Math.ceil(raw / 3) * 4;
// Both signed rows hold the transaction in base64, and confirm-acknowledged holds it as JSON inside the node's answer.
const txEbBytes = (rawMax) => 2 * (b64Bytes(rawMax) + STAGE_ROW_BYTES) + rawMax + 4 * STAGE_ROW_BYTES;
const dispatchEbBytes = (rawMax) => b64Bytes(rawMax) + 3 * STAGE_ROW_BYTES;
const MAX_PAY_TX_RAW_BYTES = 2048;

export const CREATE_TX_EB_BYTES = txEbBytes(AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES);
export const PAY_TX_EB_BYTES = txEbBytes(MAX_PAY_TX_RAW_BYTES);
export const CREATE_DISPATCH_EB_BYTES = dispatchEbBytes(AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES);
export const PAY_DISPATCH_EB_BYTES = dispatchEbBytes(MAX_PAY_TX_RAW_BYTES);
export const PURCHASE_EB_BYTES = CREATE_TX_EB_BYTES + PAY_TX_EB_BYTES;

// CREATE writes the transfer and wallet rows. Payment adds its transfer and claims
// rows and replaces the wallet row. Allow for both copies of each transaction.
export const NATIVE_ROWS_PER_TX = 2;
export const CREATE_NATIVE_TX_BYTES = 2 * (AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES + 2048);
export const PAY_NATIVE_TX_BYTES = 2 * (MAX_PAY_TX_RAW_BYTES + 2048) + 1024;
export const PURCHASE_NATIVE_BYTES = CREATE_NATIVE_TX_BYTES + PAY_NATIVE_TX_BYTES;

// Each namespace's limits, above the client's defaults of 4,096 rows and 32 MiB. After every write the client reads, hashes and parses all
// rows again. Measured with both namespaces full, on a busy server: about 4 s for that read and 0.3 s for one write. A decision about a
// purchase takes that read, and every other request waits meanwhile. `/health` spaces its reads (createJournalHealth).
export const JOURNAL_LIMITS = Object.freeze({
  maxRecords: 32_768,
  maxValueBytes: AGREEMENT_CREATE_JOURNAL_MAX_BYTES + AGREEMENT_CREATE_FINISH_HEADROOM_BYTES,
  maxTotalBytes: 256 * 1024 * 1024,
});

const EMPTY_FACTS = () => null;
const pct = (used, max) => (max > 0 ? Math.min(100, Math.round((used * 100) / max)) : 100);
const zeroNeed = () => ({ historyRows: 0, historyBytes: 0, nativeRows: 0, nativeBytes: 0 });
const addNeed = (a, b) => {
  a.historyRows += b.historyRows;
  a.historyBytes += b.historyBytes;
  a.nativeRows += b.nativeRows;
  a.nativeBytes += b.nativeBytes;
};
const FULL_PURCHASE_NEED = Object.freeze({
  historyRows: ROWS_PER_PURCHASE,
  historyBytes: PURCHASE_EB_BYTES,
  nativeRows: NATIVE_ROWS_PER_TX * 2,
  nativeBytes: PURCHASE_NATIVE_BYTES,
});

export function readJournalUsage(journal) {
  if (typeof journal?.usage !== 'function') throw new Error('journal_usage_unavailable');
  const u = journal.usage(EMPTY_FACTS);
  if (!u || !Number.isSafeInteger(u.maxRecords) || !Number.isSafeInteger(u.maxTotalBytes) || !Array.isArray(u.rows)) {
    throw new Error('journal_usage_invalid');
  }
  let hRows = 0, hBytes = 0, nRows = 0, nBytes = 0;
  for (const row of u.rows) {
    if (!Number.isSafeInteger(row?.bytes) || row.bytes < 0) throw new Error('journal_usage_invalid');
    if (row.history) { hRows += 1; hBytes += row.bytes; } else { nRows += 1; nBytes += row.bytes; }
  }
  const ns = (rows, bytes) => ({
    rows,
    bytes,
    freeRows: Math.max(0, u.maxRecords - rows),
    freeBytes: Math.max(0, u.maxTotalBytes - bytes),
    percent: Math.max(pct(rows, u.maxRecords), pct(bytes, u.maxTotalBytes)),
  });
  const history = ns(hRows, hBytes), native = ns(nRows, nBytes);
  const percent = Math.max(history.percent, native.percent);
  return { maxRecords: u.maxRecords, maxTotalBytes: u.maxTotalBytes, history, native, percent };
}

function txNeed(kind, confirmed, dispatched) {
  if (dispatched) return zeroNeed();
  if (kind === 'create') {
    return confirmed
      ? { historyRows: ROWS_AFTER_CONFIRM, historyBytes: CREATE_DISPATCH_EB_BYTES, nativeRows: NATIVE_ROWS_PER_TX, nativeBytes: CREATE_NATIVE_TX_BYTES }
      : { historyRows: ROWS_PER_TX, historyBytes: CREATE_TX_EB_BYTES, nativeRows: NATIVE_ROWS_PER_TX, nativeBytes: CREATE_NATIVE_TX_BYTES };
  }
  return confirmed
    ? { historyRows: ROWS_AFTER_CONFIRM, historyBytes: PAY_DISPATCH_EB_BYTES, nativeRows: NATIVE_ROWS_PER_TX, nativeBytes: PAY_NATIVE_TX_BYTES }
    : { historyRows: ROWS_PER_TX, historyBytes: PAY_TX_EB_BYTES, nativeRows: NATIVE_ROWS_PER_TX, nativeBytes: PAY_NATIVE_TX_BYTES };
}

function purchaseNeed(operation, grantStmt, authStmt) {
  const need = zeroNeed();
  if (!operation || CLOSED_PURCHASE_STATUSES.has(operation.status)) return need;
  const grant = (kind) => grantStmt?.get(operation.id, kind);
  const dispatched = (g) => Boolean(g && authStmt.get(g.capability_hash));
  const createGrant = grant('create'), payGrant = grant('pay');
  if (operation.status === 'agreement_pending') {
    addNeed(need, txNeed('create', Boolean(createGrant?.confirmed_hash), dispatched(createGrant)));
  }
  if (operation.status !== 'broadcast_reported') {
    addNeed(need, txNeed('pay', Boolean(payGrant?.confirmed_hash), dispatched(payGrant)));
  }
  return need;
}

// 1 when the Agreement or the payment of a purchase has begun: something was signed, claimed or handed out. A purchase whose saved
// state or terms cannot be read counts as begun. The client asks for the payment approval of an Agreement purchase only after its
// Agreement was found on the chain.
const BEGUN = `CASE
  WHEN o.status NOT IN ('agreement_pending', 'awaiting_approval') THEN 1
  WHEN COALESCE(json_valid(o.state), 0) = 0 OR COALESCE(json_valid(o.terms), 0) = 0 THEN 1
  WHEN o.status = 'awaiting_approval' AND json_extract(o.terms, '$.protocol') IS NOT NULL THEN 1
  WHEN json_extract(o.state, '$.protocol.signatures') IS NOT NULL OR json_extract(o.state, '$.protocol.walletAnchorClaimed') IS NOT NULL
    OR json_extract(o.state, '$.protocol.agreement') IS NOT NULL OR json_extract(o.state, '$.protocol.commitment') IS NOT NULL THEN 1
  WHEN EXISTS (SELECT 1 FROM agreement_create_deliveries d WHERE d.operation_id = o.id AND d.state <> 'issued') THEN 1
  WHEN EXISTS (SELECT 1 FROM signed_relay_grants g WHERE g.operation_id = o.id) THEN 1
  WHEN EXISTS (SELECT 1 FROM write_coordinates c WHERE c.operation_id = o.id) THEN 1
  ELSE 0 END`;

const EACH_PURCHASE = (begun) => `SELECT o.id, o.account_id, o.status, o.expires_at, ${begun} AS begun FROM operations o
  WHERE o.kind = 'purchase' AND o.status NOT IN (${[...CLOSED_PURCHASE_STATUSES].map(() => '?').join(',')})`;
// Open purchases with the readers of their grants. When what a purchase began cannot be read, each one counts as begun with nothing sent.
function purchaseRows(db) {
  const rows = begun => db.prepare(EACH_PURCHASE(begun)).all(...CLOSED_PURCHASE_STATUSES);
  try {
    return { grantStmt: db.prepare('SELECT capability_hash, confirmed_hash FROM signed_relay_grants WHERE operation_id=? AND kind=? ORDER BY rowid DESC LIMIT 1'),
      authStmt: db.prepare("SELECT 1 FROM signed_relay_auth WHERE capability_hash=? AND phase='broadcastTx' LIMIT 1"), rows: rows(BEGUN) };
  } catch { return { grantStmt: null, authStmt: null, rows: rows('1') }; }
}

// The room that the open purchases still need, and that of `excludeOperationId` apart. A begun purchase counts until it is closed.
// With `prepared`, one that has not begun counts too, until its `expires_at`; a time that cannot be read counts.
function openNeeds(db, { excludeOperationId = null, prepared = true, accountId = null, now }) {
  const { rows, grantStmt, authStmt } = purchaseRows(db);
  const reserved = zeroNeed();
  const at = now();
  let self = null;
  let awaiting = 0;
  for (const row of rows) {
    if (row.id === excludeOperationId) self = purchaseNeed(row, grantStmt, authStmt);
    else if (row.begun === 1 || (prepared && !(handoffExpiry(row.expires_at) <= at))) {
      if (row.begun === 0 && row.account_id === accountId) awaiting += 1;
      addNeed(reserved, purchaseNeed(row, grantStmt, authStmt));
    }
  }
  return { reserved, self, awaiting };
}

/**
 * Whether the journal has room. For `phase` 'start' it asks for a whole new purchase beside every open one, a prepared one included
 * until its time ends. For 'create' and 'pay' it asks for what `operationId` itself still needs beside the purchases that have begun.
 */
export function checkJournalRoom({ journal, db, operationId = null, accountId = null, phase = 'start', now = Date.now }) {
  try {
    const usage = readJournalUsage(journal);
    const { reserved, self, awaiting } = openNeeds(db, { excludeOperationId: operationId, prepared: phase === 'start', accountId, now });
    if (phase === 'start' && awaiting >= PREPARED_PER_ACCOUNT) return { ok: false, reason: 'prepared_purchase_limit' };
    const needed = phase === 'start' ? FULL_PURCHASE_NEED : (self ?? txNeed(phase === 'create' ? 'create' : 'pay', false, false));
    const ok = usage.history.freeRows >= reserved.historyRows + needed.historyRows
      && usage.history.freeBytes >= reserved.historyBytes + needed.historyBytes
      && usage.native.freeRows >= reserved.nativeRows + needed.nativeRows
      && usage.native.freeBytes >= reserved.nativeBytes + needed.nativeBytes;
    return ok ? { ok: true, usage, reserved, needed } : { ok: false, reason: 'capacity', usage, reserved, needed };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

export function assertJournalRoom(args) {
  const room = checkJournalRoom(args);
  if (room.reason === 'prepared_purchase_limit') {
    throw new OperationError(room.reason, `You already have ${PREPARED_PER_ACCOUNT} prepared purchases awaiting an Agreement. Cancel one or wait until it expires.`);
  }
  if (!room.ok) throw new OperationError(JOURNAL_FULL_CODE, JOURNAL_FULL_MESSAGE);
}

/** Internal measurements. Only status, warning and percent go to the health route. */
export function journalHealth(journal, db, now = Date.now) {
  try {
    const usage = readJournalUsage(journal);
    const { reserved } = openNeeds(db, { now });
    const warning = [
      [usage.history.rows + reserved.historyRows, usage.maxRecords], [usage.history.bytes + reserved.historyBytes, usage.maxTotalBytes],
      [usage.native.rows + reserved.nativeRows, usage.maxRecords], [usage.native.bytes + reserved.nativeBytes, usage.maxTotalBytes],
    ].some(([used, max]) => used * 100 >= max * JOURNAL_WARN_PERCENT);
    return { status: warning ? 'warning' : 'ok', warning, warnAtPercent: JOURNAL_WARN_PERCENT, reserved, ...usage };
  } catch {
    return { status: 'warning', warning: true, warnAtPercent: JOURNAL_WARN_PERCENT, error: 'unreadable' };
  }
}

/** `/health` reads the journal at most once in this time. */
export const JOURNAL_HEALTH_MAX_AGE_MS = 5_000;
// A read holds up every other request, so the next one also waits this many times as long as the last one took.
const READ_SPACING = 20;

/**
 * Returns the reader for `/health`: `journalHealth` as it was last read. Anyone can ask `/health`, so whatever is written in between,
 * it reads again only when the value is older than JOURNAL_HEALTH_MAX_AGE_MS. No purchase is decided on this value: `checkJournalRoom`
 * reads the journal itself each time.
 */
export function createJournalHealth({ journalOf, db, now = Date.now, onWarningChange }) {
  let value = null, internal = null, nextRead = 0;
  return () => {
    const started = performance.now();
    if (value === null || started >= nextRead) {
      const wasWarning = internal?.warning ?? false;
      const wasError = internal?.error;
      internal = journalHealth(journalOf(), db, now);
      const publicWarning = internal.error !== undefined || internal.percent >= JOURNAL_WARN_PERCENT;
      value = { ...internal, status: publicWarning ? 'warning' : 'ok', warning: publicWarning };
      const ended = performance.now();
      nextRead = ended + Math.max(JOURNAL_HEALTH_MAX_AGE_MS, READ_SPACING * (ended - started));
      if (internal.warning !== wasWarning || internal.error !== wasError) {
        try { onWarningChange?.(internal); } catch {}
      }
    }
    return value;
  };
}
