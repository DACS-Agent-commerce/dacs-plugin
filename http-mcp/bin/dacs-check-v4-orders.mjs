#!/usr/bin/env node
import { lstatSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { earlierPurchases, isFinished } from '../src/store/older-purchases.mjs';

// Only these labels can reach the terminal. Even a normally final status can have an unresolved request.
const STATES = new Set([
  'agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain',
  'agreement_rejected', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'settled_verified'
]);
const busy = new Error('Store changed or has pending SQLite files. Close the old app cleanly and retry.');
const version = new Error('Expected a version 4 store.');
const unreadable = new Error('Cannot read the store. Check the file, permissions and database integrity.');
const relay = new Error('Cannot check a wallet request. Check the app dependencies and store integrity.');

// Immutable SQLite takes no locks and creates no side files, but ignores committed WAL frames.
// Check both sides of the read and withhold the entire report if the file changed.
function snapshot(file) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || (stat.mode & 0o444n) === 0n) throw unreadable;
  const side = suffix => lstatSync(file + suffix, { throwIfNoEntry: false });
  const wal = side('-wal');
  if (side('-journal') || (wal && (!wal.isFile() || wal.size > 0)) || (!wal && side('-shm'))) throw busy;
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join('/');
}

async function check(path) {
  const file = realpathSync(path), before = snapshot(file);
  const db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true });
  const counts = new Map();
  let total = 0;
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY');
    if (db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') throw unreadable;
    const stored = db.prepare("SELECT typeof(value) = 'text' AND value = '4' AS v4 FROM meta WHERE key = 'schema_version'").all();
    if (stored.length !== 1 || !stored[0].v4) throw version;
    if (db.prepare('PRAGMA foreign_key_check').get()) throw unreadable;
    const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN
      ('meta','operations','operation_events','agreement_create_deliveries','agreement_create_events','signed_relay_grants')`);
    if (tables.get().n !== 6) throw unreadable;
    const purchases = earlierPurchases(db);
    db.exec('PRAGMA query_only = ON');
    // Only disputed requests need the app's SDK-backed relay reader.
    const requestFinished = async id => {
      try { return (await import('../src/store/database.mjs')).isRequestFinished(db, id); }
      catch { throw relay; }
    };
    for (const purchase of purchases.iterate()) {
      if (await isFinished(purchase, requestFinished)) continue;
      const state = STATES.has(purchase.status) ? purchase.status : 'unknown';
      counts.set(state, (counts.get(state) ?? 0) + 1);
      total++;
    }
  } finally { db.close(); }
  if (snapshot(file) !== before) throw busy;
  const lines = [...counts.keys()].sort().map(state => `${state}: ${counts.get(state)}`);
  process.stdout.write([`Open orders: ${total}`, ...lines, ''].join('\n'));
  return total ? 2 : 0;
}

if (import.meta.main) {
  process.exitCode = 1;
  if (process.argv.length !== 3) process.stderr.write('Usage: node bin/dacs-check-v4-orders.mjs STORE_FILE\n');
  else {
    try { process.exitCode = await check(process.argv[2]); }
    catch (error) { process.stderr.write(`${[busy, version, relay].includes(error) ? error.message : unreadable.message}\n`); }
  }
}
