import { accessSync, constants, lstatSync, renameSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const exists = name => Boolean(lstatSync(name, { throwIfNoEntry: false }));

/**
 * Gives the closed store at `path` the name `<path>.v<version>.older`, or that name with a number when it is taken. Nothing is deleted
 * or converted. `readUnfinished(db)` returns the IDs of the unfinished purchases, or null when they cannot be read. It is asked under the
 * write lock before anything in the file changes, and again under the exclusive lock.
 * Returns { kept, unfinished }: the new name, or null and the IDs last read when the file stays at its place. It stays there with an
 * unfinished purchase, while another process has it open, and when it cannot be renamed.
 */
export function setAside(path, version, readUnfinished) {
  const file = pathToFileURL(path).href;
  let db, reader, unfinished = [];
  const finished = () => {
    if (db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value !== version) return false;
    unfinished = readUnfinished(db);
    return unfinished?.length === 0;
  };
  try {
    accessSync(dirname(path), constants.W_OK);
    // The last connection that can write brings the log into the file when it closes. This reader stays open longer, so a refusal changes nothing.
    if (exists(path + '-wal')) {
      reader = new DatabaseSync(file + '?mode=ro', { readOnly: true });
      reader.prepare('SELECT count(*) FROM sqlite_master').get();
    }
    db = new DatabaseSync(file + '?mode=rw');
    db.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE');
    if (!finished()) return { kept: null, unfinished };
    db.exec('ROLLBACK');
    reader?.close();
    // SQLite refuses to leave WAL mode while another connection is open. Leaving it brings committed frames into the one file that is renamed.
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('BEGIN EXCLUSIVE');
    // Another process may have opened the file between the two steps.
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' || !finished()) return { kept: null, unfinished };
    if (['-wal', '-shm', '-journal'].some(suffix => exists(path + suffix))) return { kept: null, unfinished };
    const base = `${path}.v${version}.older`;
    let name = base;
    for (let n = 2; exists(name); n++) name = `${base}-${n}`;
    renameSync(path, name);
    return { kept: name, unfinished };
  } catch { return { kept: null, unfinished }; } finally {
    if (db?.isOpen) db.close();
    if (reader?.isOpen) reader.close();
  }
}

// Expiry leaves saved Agreements and anchor claims open. A paid protocol purchase needs
// a completed buyer copy with readback or a final bundle rejection. A failed or mismatched payment was handed out, so it stays open.
const FINISHED = new Set(['terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);
export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export function isOpen({ status, terms: rawTerms, state: rawState }) {
  const terms = JSON.parse(rawTerms), state = JSON.parse(rawState);
  if (!isRecord(terms) || !isRecord(state)) return true;
  if (FINISHED.has(status)) return false;
  if (state.protocol !== undefined && !isRecord(state.protocol)) return true;
  if (status === 'expired' && !state.protocol?.agreement && !state.protocol?.walletAnchorClaimed && !state.protocol?.walletAnchorReceipt) return false;
  if (status === 'settled_verified') {
    if (terms.protocol === undefined && state.protocol === undefined) return false;
    if (!isRecord(terms.protocol)) return true;
    if (state.protocol?.stage === 'bundle-rejected') return false;
    if (state.protocol?.stage === 'completed' && state.protocol.bundle?.buyerCopyReadBack === true) return false;
  }
  return true;
}

// What a payment request or a signed grant leaves in a file. Every version has the first two tables, so a file without them cannot be read.
// A rejected Agreement was signed and then answered, so only a payment counts there.
const TRACES = Object.entries({
  write_coordinates: 'TRUE',
  operation_events: "type IN ('payment_handoff', 'payment_handout_ungranted', 'payment_close_checked')",
  wallet_nonce_consumptions: 'TRUE',
  purchase_wallet_reports: 'TRUE',
  signed_relay_grants: "(kind = 'pay' OR lane_stage = 'signed' AND o.status IN ('expired', 'cancelled', 'superseded'))",
});

/** The SQL condition that a payment request or a signed grant of the purchase `o` went out. */
export function sentCondition(db) {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  return '(' + TRACES.filter(([table], index) => index < 2 || has.get(table))
    .map(([table, which]) => `EXISTS (SELECT 1 FROM main.${table} WHERE operation_id = o.id AND ${which})`).join(' OR ') + ')';
}

// A purchase is finished when its own record is not open (isOpen) and, with a final status, no payment request or signed grant went out
// and no wallet request for its Agreement is still in doubt.
const purchases = db => `SELECT o.id, o.status, o.terms, o.state,
  COALESCE(json_type(o.state, '$.protocol.walletAnchorReceipt') = 'object', 0) OR COALESCE(json_type(o.state, '$.protocol.agreement') = 'object', 0) AS recorded,
  COALESCE(json_extract(o.state, '$.protocol.walletAnchorClaimed'), 0) <> 0
    OR EXISTS (SELECT 1 FROM operation_events WHERE operation_id = o.id AND type = 'protocol_wallet_anchor_claimed') AS claimed,
  EXISTS (SELECT 1 FROM operation_events WHERE operation_id = o.id AND type = 'protocol_wallet_anchor_intent') AS planned,
  EXISTS (SELECT 1 FROM agreement_create_deliveries WHERE operation_id = o.id) AS requested,
  ${sentCondition(db)} AS sent
  FROM operations o WHERE o.kind = 'purchase'`;

// The old grants lack two columns expected by the relay reader. This view lives only on this connection.
export function earlierPurchases(db) {
  db.exec('CREATE TEMP VIEW signed_relay_grants AS SELECT *, NULL AS given_back_at, NULL AS lease_ended_at FROM main.signed_relay_grants');
  return db.prepare(purchases(db));
}

// A claim that was saved without its request, and a record that the service's own reader does not accept, are in doubt.
export function isFinished({ id, recorded, claimed, planned, requested, sent, ...purchase }, requestFinished) {
  if (isOpen(purchase)) return false;
  if (purchase.status === 'settled_verified') return true;
  if (sent || (claimed && !requested)) return false;
  if (recorded || !(planned || requested)) return true;
  return requestFinished(id);
}
