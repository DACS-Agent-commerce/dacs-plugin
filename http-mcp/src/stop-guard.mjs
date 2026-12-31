// Stop-file effect guard and durable per-purchase suspension records.
// Split into pre-authorization `middleware` (refuses while stopped and saves a pause
// only when the request's token belongs to the purchase) and post-authorization checks.
// `beginResume` is the explicit resume: its row goes only once the client has taken the call.
// Inside an effect transaction callers use `checkEffect` and commit outside via `commitObservation`.
import { closeSync, constants, lstatSync, openSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { OperationError, purchaseLinkAccess } from './operations.mjs';
import { CLOSED_PURCHASE_STATUSES } from './portal/agreement-create-delivery.mjs';
import { hasEnded } from './sdk/unsent-agreement.mjs';
import { transaction } from './store/database.mjs';

const MARKER_NAME = 'KILL.unrecorded';
const MAX_BODY_BYTES = 64 * 1024;
const MESSAGES = Object.freeze({
  writes_stopped: 'writes are stopped while the stop file is present; readback stays available',
  writes_suspended: 'this purchase was paused while writes were stopped; open it and continue',
});

// Closed for good by its saved status alone. `settled_verified` can still wait for its delivery, and the page decides about `expired`.
const CLOSED = [...CLOSED_PURCHASE_STATUSES].filter((status) => status !== 'settled_verified' && status !== 'expired').map((status) => `'${status}'`).join(', ');
const MAY_HAVE_RUN_OUT = new Set(['expired', 'agreement_pending', 'awaiting_approval']);
// How many purchases that may have run out one status asks about, the longest paused first. /health has no sign-in, so its reads are bounded.
const MOST_ASKED = 50;

export class WritesStopped extends OperationError {
  constructor(code = 'writes_stopped', details) {
    super(code, MESSAGES[code] ?? MESSAGES.writes_stopped, details);
  }
}

/**
 * Returns the `authorize(req, token)` of a guard's middleware: the id of the request's purchase when the open token is its own and its
 * wallet is still linked to its account, else null. Without a configured purchase service the saved purchase in `operations` decides.
 */
export function createStopOwner({ purchases, operations = null, accounts, now = () => Date.now() }) {
  const saved = (id, token) => {
    const operation = operations?.getByHandoff(id, token);
    return purchaseLinkAccess(operation, now) ? operation : null;
  };
  return ({ params: { id } }, token) => {
    try {
      let operation;
      try { operation = purchases.portalOperation(id, token); } catch (error) { operation = error?.code === 'not_configured' ? saved(id, token) : null; }
      return operation?.id === id && (!accounts || accounts.walletOwner(operation.terms?.buyer?.wallet) === operation.accountId) ? id : null;
    } catch { return null; }
  };
}

export function createStopGuard({ stopped, db, dataDir, now = () => Date.now(), logger }) {
  if (typeof stopped !== 'function') throw new TypeError('stop guard requires a synchronous stopped callback');
  const markerPath = join(dataDir, MARKER_NAME);
  let unrecorded = false, stopsSeen = 0;
  // `finished`: the purchases that ran out and were shown as ended, so the next status asks about others. It holds only listed pauses.
  const observed = new Map(), finished = new Map();
  // The clicks that a client still works on, by purchase.
  const working = new Map();
  let lastAsked = -Infinity;
  const purchaseExists = db.prepare("SELECT 1 AS present FROM operations WHERE id = ? AND kind = 'purchase'");
  const allPurchases = db.prepare("SELECT id FROM operations WHERE kind = 'purchase'");
  // Give each observation its own SQLite rowid, also after a deletion within the same clock tick.
  // Read all 64 bits as text. A renewal keeps the route where the pause began.
  const getRow = db.prepare('SELECT CAST(rowid AS TEXT) AS saved_id, observed_at, cause, route FROM stop_suspensions WHERE operation_id = ?');
  const insertRow = db.prepare(`INSERT INTO stop_suspensions (operation_id, observed_at, cause, route, rowid)
    VALUES (?, ?, ?, ?, random()) ON CONFLICT(operation_id) DO UPDATE SET observed_at = excluded.observed_at, cause = excluded.cause,
      rowid = CASE WHEN operation_id = '*' THEN rowid ELSE excluded.rowid END
    WHERE excluded.cause <> 'resume_refused'`);
  // A suspension that is still saved and is only seen again is no new stop: it saves a pause where none is, and renews none.
  const insertMissingRow = db.prepare(`INSERT INTO stop_suspensions (operation_id, observed_at, cause, route, rowid)
    VALUES (?, ?, ?, ?, random()) ON CONFLICT(operation_id) DO NOTHING`);
  const deleteExactRow = db.prepare('DELETE FROM stop_suspensions WHERE operation_id = ? AND rowid = ? AND observed_at = ? AND cause = ? AND route = ?');
  const deleteGeneralRow = db.prepare("DELETE FROM stop_suspensions WHERE operation_id = '*'");
  // The saved pauses without those of purchases that are finished: closed, or paid with every protocol step done and the buyer's copy
  // read back. A purchase whose saved text cannot be read is not finished.
  const pauses = db.prepare(`SELECT s.operation_id, s.observed_at, o.account_id, o.status, o.updated_at
    FROM stop_suspensions s LEFT JOIN operations o ON o.id = s.operation_id
    WHERE CASE WHEN o.status IN (${CLOSED}) THEN 0
      WHEN o.status IS NOT 'settled_verified' OR NOT json_valid(o.terms) OR NOT json_valid(o.state) THEN 1
      WHEN json_type(o.terms, '$.protocol') IS NOT 'object' THEN 0
      ELSE json_extract(o.state, '$.protocol.stage') IS NOT 'completed' OR json_type(o.state, '$.protocol.bundle.buyerCopyReadBack') IS NOT 'true' END
    ORDER BY s.observed_at`);
  const isoNow = () => new Date(now()).toISOString();

  function rawStopped() {
    try { if (stopped() === false) return false; } catch { /* An unreadable stop counts as a stop. */ }
    stopsSeen++;
    return true;
  }
  const stoppedNow = () => unrecorded || rawStopped();
  function markerPresent() {
    try { lstatSync(markerPath); return true; } catch (error) { return error?.code !== 'ENOENT'; }
  }
  // Check disk too. A failed observation can leave a marker in another process.
  const deliveryStopped = () => stoppedNow() || markerPresent();
  function writeMarker() {
    try { closeSync(openSync(markerPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)); }
    catch (error) { if (error?.code !== 'EEXIST') logger?.error?.('stop_suspension_marker_failed', { path: markerPath, code: error?.code ?? 'unknown' }); }
  }
  function clearMarker() {
    try { unlinkSync(markerPath); }
    catch (error) { if (error?.code !== 'ENOENT') logger?.warn?.('stop_suspension_marker_clear_failed', { path: markerPath, code: error?.code ?? 'unknown' }); }
  }
  function failCommit(error) {
    unrecorded = true;
    writeMarker();
    logger?.error?.('stop_suspension_commit_failed', { code: error?.code ?? 'unknown' });
    return false;
  }
  function commitRows(rows, insert = insertRow) {
    try {
      transaction(db, () => { for (const row of rows) insert.run(...row); });
      if (unrecorded) { unrecorded = false; clearMarker(); }
      return true;
    } catch (error) { return failCommit(error); }
  }
  function commitObservation({ operationId, route = 'unknown', cause = 'stopped' } = {}, insert = insertRow) {
    if (operationId) {
      observed.set(operationId, (observed.get(operationId) ?? 0) + 1);
      finished.delete(operationId);
    }
    const at = isoNow();
    let exists, existingIds = null;
    try {
      exists = Boolean(operationId && purchaseExists.get(operationId));
      if (unrecorded) existingIds = allPurchases.all().map((r) => r.id);
    } catch (error) { return failCommit(error); }
    if (existingIds) return commitRows([['*', at, cause, route], ...existingIds.map((id) => [id, at, cause, route])]) && exists;
    return exists ? commitRows([[operationId, at, cause, route]], insert) : false;
  }
  const pausesSeen = (operationId) => observed.get(operationId) ?? 0;
  // While the client works on a click, the row that the click read stays saved, so a server that ends meanwhile leaves the pause.
  // In this server that row does not count, so the page's polls join the work; a row that was renewed or noted since does.
  function isSuspended(operationId) {
    const row = operationId ? getRow.get(operationId) : null, click = working.get(operationId);
    return Boolean(row) && !(click && click.row.saved_id === row.saved_id && click.row.observed_at === row.observed_at && click.row.cause === row.cause && click.row.route === row.route && click.pauses === pausesSeen(operationId));
  }
  function checkEffect({ operationId, route = 'unknown', automatic = false }) {
    if (stoppedNow()) throw new WritesStopped('writes_stopped', { operationId, route });
    if (automatic && isSuspended(operationId)) throw new WritesStopped('writes_suspended', { operationId, route });
  }
  function afterAuthorization({ operationId, route = 'unknown', automatic = false }) {
    try { checkEffect({ operationId, route, automatic }); }
    catch (error) {
      if (error instanceof WritesStopped && error.code === 'writes_stopped') commitObservation({ operationId, route, cause: 'stopped' });
      throw error;
    }
  }
  // Refuses while stopped and leaves the row. `started()`, once the client works on the click, lets the polls of this server pass until
  // `ended()`; the row stays saved. `taken()` removes the row that this click read, unless a stop was seen since.
  // `kept()`, after a refusal or a failure, leaves the row as it is, saves one if another click removed it, and counts as a pause for
  // the clicks that wait. A call that only read calls neither. None of them writes anything for a purchase that was not suspended.
  // `still()`, for a click that waits, refuses once this server saved a pause of this purchase since; an older one does not count.
  function beginResume({ operationId, route, inTransaction = false }) {
    // Inside a claim, the router saves the stop once the delivery transaction has rolled back.
    if (inTransaction) checkEffect({ operationId, route });
    else afterAuthorization({ operationId, route });
    const count = () => pausesSeen(operationId), row = operationId ? getRow.get(operationId) ?? null : null, suspended = Boolean(row), seen = stopsSeen, opSeen = count();
    const overtaken = () => !row || stoppedNow() || stopsSeen !== seen || count() !== opSeen, click = { row, pauses: opSeen };
    return Object.freeze({
      still() { if (count() !== opSeen) throw new WritesStopped('writes_suspended', { operationId, route }); },
      started() { if (!overtaken()) working.set(operationId, click); },
      ended() { if (working.get(operationId) === click) working.delete(operationId); },
      taken() {
        if (overtaken()) return;
        // Match every saved field of the row read at the click.
        deleteExactRow.run(operationId, row.saved_id, row.observed_at, row.cause, row.route);
      },
      kept() { if (suspended) commitObservation({ operationId, route, cause: 'resume_refused' }); },
    });
  }
  /** For work without a request: true while stopped or paused. A stop met here is kept as a pause. Call it outside a transaction. */
  function isPaused({ operationId, route }) {
    if (stoppedNow()) { commitObservation({ operationId, route, cause: 'stopped' }); return true; }
    return isSuspended(operationId);
  }
  const noteObserved = ({ operationId, cause = 'seller_stopped', route = 'sdk' }) => commitObservation({ operationId, route, cause }, insertMissingRow);
  function readToken(req, done) {
    const tokenFrom = (value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) return typeof value.token === 'string' && value.token ? value.token : null;
      if (typeof value === 'string') {
        try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.token === 'string' && parsed.token ? parsed.token : null; }
        catch { return null; }
      }
      return null;
    };
    if (req.body !== undefined) {
      return done(Buffer.isBuffer(req.body) ? (req.body.length <= MAX_BODY_BYTES ? tokenFrom(req.body.toString('utf8')) : null) : tokenFrom(req.body));
    }
    if (typeof req.on !== 'function' || req.readableEnded || req.headers?.['content-encoding']) return done(null);
    let size = 0, settled = false;
    const chunks = [];
    const finish = (token) => { if (!settled) { settled = true; done(token); } };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { finish(null); return; }
      chunks.push(chunk);
    });
    req.on('end', () => finish(tokenFrom(Buffer.concat(chunks, size).toString('utf8'))));
    req.on('error', () => finish(null));
    req.on('aborted', () => finish(null));
  }
  function middleware({ formatError, authorize } = {}) {
    return (req, res, next) => {
      if (!stoppedNow()) return next();
      const route = req.path.startsWith('/portal/api/purchase/') ? req.path.split('/').slice(5).join('/') : req.path;
      const error = new WritesStopped('writes_stopped');
      const { status, body } = formatError ? formatError(error) : { status: 409, body: { error: error.code, message: error.message } };
      readToken(req, (token) => {
        let operationId = null;
        if (token && typeof authorize === 'function') {
          try { operationId = authorize(req, token) ?? null; } catch { operationId = null; }
        }
        if (operationId) commitObservation({ operationId, route, cause: 'stopped' });
        if (!res.writableEnded) res.status(status).json(body);
      });
    };
  }
  function start() {
    const hadMarker = markerPresent();
    if (!hadMarker && !rawStopped()) {
      // This row pauses nothing by itself, so a failed delete is only logged. The next clean start tries again.
      try { deleteGeneralRow.run(); } catch (error) { logger?.warn?.('stop_suspension_general_delete_failed', { code: error?.code ?? 'unknown' }); }
      return;
    }
    const at = isoNow(), cause = hadMarker ? 'unrecorded_stop' : 'stopped_at_start';
    let ids;
    try { ids = allPurchases.all().map((r) => r.id); } catch (error) { failCommit(error); return; }
    if (commitRows([['*', at, cause, 'startup'], ...ids.map((id) => [id, at, cause, 'startup'])]) && hadMarker) clearMarker();
  }
  /**
   * The stop and what is still paused. A clean start removes the general row; individual purchase pauses stay. While the marker lies in the
   * data folder the stop is not acknowledged: this server or another one with the same data folder could not save it.
   * `shownAs({ accountId, operationId, status })` is how the page shows a purchase; one that ran out with an unknown outcome is not finished.
   * Neither is one that nobody can say this of, nor one beyond the first MOST_ASKED.
   */
  function status({ shownAs = null } = {}) {
    const stoppedFlag = stoppedNow(), marker = markerPresent();
    let asked = 0;
    // A purchase that ran out by a clock that has gone back since may be open again.
    const at = Math.max(now(), Date.now());
    if (at < lastAsked) finished.clear();
    lastAsked = at;
    const cacheKey = ({ observed_at: paused, status: saved, updated_at: updated }) => `${paused}\0${saved}\0${updated ?? ''}`;
    const counts = (row) => {
      const { operation_id: operationId, account_id: accountId, status: saved } = row;
      if (operationId === '*') return stoppedFlag || marker;
      if (!MAY_HAVE_RUN_OUT.has(saved) || !shownAs) return true;
      const key = cacheKey(row);
      if (finished.get(operationId) === key) return false;
      if (asked >= MOST_ASKED) return true;
      asked++;
      try {
        const shown = shownAs({ accountId, operationId, status: saved });
        if (!shown || !hasEnded(shown) || Boolean(shown.outcomeUnknown)) {
          finished.delete(operationId);
          return true;
        }
        finished.set(operationId, key);
        return false;
      } catch {
        finished.delete(operationId);
        return true;
      }
    };
    try {
      const allRows = pauses.all();
      const liveIds = new Set(allRows.map((row) => row.operation_id));
      for (const id of finished.keys()) if (!liveIds.has(id)) finished.delete(id);
      const rows = allRows.filter(counts);
      return { writes: stoppedFlag ? 'stopped' : 'open', suspension: { acknowledged: !unrecorded && !marker, since: rows[0]?.observed_at ?? null, purchases: rows.filter((row) => row.operation_id !== '*').length } };
    } catch {
      return { writes: stoppedFlag ? 'stopped' : 'open', suspension: { acknowledged: false, since: null, purchases: 0 } };
    }
  }
  return Object.freeze({ stoppedNow, deliveryStopped, rawStopped, isSuspended, isPaused, assertEffect: afterAuthorization, middleware, afterAuthorization, beginResume, checkEffect, commitObservation, noteObserved, status, start });
}
