import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, transaction } from '../src/store/database.mjs';
import * as relay from '../src/wallet/relay-access.mjs';
import { BUYER, START, seedPurchase, testClock } from './helpers/relay-world.mjs';

const operationId = 'purchase';
const phases = ['broadcast'];
const admit = (access, minted) => access.admit({ presented: minted.capability, wallet: BUYER, phase: 'broadcast' });

function purchase(t, db = openDatabase(':memory:')) {
  t.after(() => { if (db.isOpen) db.close(); });
  seedPurchase(db, { operationId });
  const clock = testClock();
  return { db, clock, access: relay.createRelayAccess({ db, now: clock.now }) };
}

test('the minted capability and the admitted capability report the same stored hash', (t) => {
  const { db, access } = purchase(t);
  const minted = access.mint({ operationId, phases });
  const { capability_hash: hash } = db.prepare('SELECT capability_hash FROM relay_capabilities').get();
  const property = Object.getOwnPropertyDescriptor(minted, 'capabilityHash');
  assert.equal(property?.value, hash);
  assert.equal(property.enumerable, false);
  assert.equal(property.writable, false);
  assert.deepEqual(JSON.parse(JSON.stringify(minted)), { capability: minted.capability, expiresAt: minted.expiresAt });
  assert.equal(admit(access, minted).capabilityHash, hash);
  assert.deepEqual(Object.keys(relay).sort(), [
    'ALREADY_FORWARDED', 'RELAY_ACCESS_HEADER', 'RELAY_LIVE_LIMIT', 'RELAY_PHASES', 'RelayAccessError', 'createRelayAccess', 'handoffExpiry',
  ]);
});

test('a recheck follows revocation and expiry of the same capability', (t) => {
  const { db, access, clock } = purchase(t);
  const first = admit(access, access.mint({ operationId, phases }));
  assert.equal(first.recheck(), true);
  assert.equal(access.revokeOperation(operationId), 1);
  const next = admit(access, access.mint({ operationId, phases, expiresAt: START + 10 }));
  assert.equal(first.recheck(), false);
  assert.equal(next.recheck(), true);
  clock.at += 10;
  assert.equal(next.recheck(), false);
  const current = admit(access, access.mint({ operationId, phases }));
  db.close();
  assert.equal(current.recheck(), false);
});

test('the relay access check accepts the broadcast claim phase and still refuses unknown phases', (t) => {
  const { access } = purchase(t);
  assert.ok(relay.RELAY_PHASES.includes('broadcast'));
  const minted = access.mint({ operationId, phases });
  assert.equal(admit(access, minted).live, true);
  assert.throws(() => access.admit({ presented: minted.capability, wallet: BUYER, phase: 'other' }), relay.RelayAccessError);
});

function databaseFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'));
  const path = join(dir, 'state.sqlite');
  const opened = [];
  t.after(() => {
    for (const db of opened.reverse()) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { path, open() {
    const db = openDatabase(path);
    opened.push(db);
    return db;
  } };
}

const schema = (db) => db.prepare("SELECT name, sql FROM sqlite_schema WHERE name GLOB 'signed_relay_*' ORDER BY name").all();

test('a fresh database keeps the signed relay tables and enforces one signed grant per lane and one signature per grant on reopen', (t) => {
  const file = databaseFile(t);
  const fresh = file.open();
  const definitions = schema(fresh);
  assert.deepEqual(definitions.map(({ name }) => name), [
    'signed_relay_auth', 'signed_relay_auth_by_time', 'signed_relay_by_lane', 'signed_relay_grants', 'signed_relay_keys',
    'signed_relay_one_broadcast_claim', 'signed_relay_one_signature', 'signed_relay_one_signed_per_lane',
  ]);
  fresh.close();
  const db = file.open();
  assert.deepEqual(schema(db), definitions);
  const grant = db.prepare(`INSERT INTO signed_relay_grants
    (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at,lane_stage,first_signed_phase)
    VALUES (?,?,'buyer',?,?,'approved',?,123,?,?)`);
  const add = (id, stage, phase, lane = operationId, kind = 'pay', issuer = 'handoff') =>
    grant.run(id, lane, BUYER, kind, issuer, stage, phase);
  add('first', 'signed', 'bind');
  add('next', 'unsigned', null);
  add('another', 'unsigned', null);
  assert.throws(() => add('second', 'signed', 'signature'), /UNIQUE/);
  add('create', 'signed', 'confirmTx', operationId, 'create', 'claim');
  assert.equal(db.prepare("SELECT confirmed_canonical_hash FROM signed_relay_grants WHERE kind='create'").get().confirmed_canonical_hash, null);
  db.prepare("UPDATE signed_relay_grants SET confirmed_canonical_hash=? WHERE kind='create'").run('ab'.repeat(32));
  add('other', 'signed', 'broadcastTx', 'other');
  for (const args of [['signed', null], ['unsigned', 'bind'], ['unsigned', null, 'unused', 'other'],
    ['unsigned', null, 'unused', 'pay', 'other'], ['other', null], ['signed', 'broadcast']]) {
    assert.throws(() => add('invalid', ...args), /CHECK/);
  }
  const auth = db.prepare('INSERT INTO signed_relay_auth VALUES (?, ?, ?, ?, ?)');
  const record = (id, phase, grantId = 'first') => auth.run(id, grantId, 'request', phase, START);
  for (const phase of ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx']) record(phase, phase);
  assert.throws(() => record('again', 'signature'), /UNIQUE/);
  assert.throws(() => record('fresh', 'broadcast'), /UNIQUE/);
  assert.throws(() => record('bind', 'confirmTx'), /UNIQUE/);
  assert.throws(() => record('unknown', 'release'), /CHECK/);
  assert.throws(() => record('missing', 'bind', 'absent'), /FOREIGN KEY/);
  db.close();
  const reopened = file.open();
  assert.equal(reopened.prepare("SELECT confirmed_canonical_hash FROM signed_relay_grants WHERE kind='create'").get().confirmed_canonical_hash, 'ab'.repeat(32));
  assert.equal(reopened.prepare('SELECT count(*) AS n FROM signed_relay_grants').get().n, 5);
  assert.equal(reopened.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n, 5);
});

test('an interrupted schema creation rolls back and the next open creates both relay tables', (t) => {
  const file = databaseFile(t);
  const exec = DatabaseSync.prototype.exec;
  const fault = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.includes('CREATE TABLE IF NOT EXISTS signed_relay_auth')) throw new Error('schema interrupted');
    return exec.call(this, sql);
  });
  assert.throws(file.open, /schema interrupted/);
  fault.mock.restore();
  const check = new DatabaseSync(file.path, { readOnly: true });
  try { assert.equal(check.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n, 0); }
  finally { check.close(); }
  assert.equal(schema(file.open()).length, 8);
});

test('a restart keeps a committed capability and discards a rolled back mint', (t) => {
  const file = databaseFile(t);
  const { db, access, clock } = purchase(t, file.open());
  const committed = access.mint({ operationId, phases });
  let discarded;
  assert.throws(() => transaction(db, () => {
    discarded = access.mint({ operationId, phases });
    throw new Error('mint interrupted');
  }), /mint interrupted/);
  db.close();
  const reopened = relay.createRelayAccess({ db: file.open(), now: clock.now });
  assert.equal(admit(reopened, committed).capabilityHash, committed.capabilityHash);
  assert.equal(admit(reopened, committed).recheck(), true);
  assert.throws(() => admit(reopened, discarded), relay.RelayAccessError);
});

test('a database missing the signed relay tables is refused without changing its bytes', (t) => {
  const file = databaseFile(t);
  const db = file.open();
  db.exec('DROP TABLE signed_relay_auth; DROP TABLE signed_relay_grants');
  db.close();
  const before = readFileSync(file.path);
  assert.throws(file.open, { code: 'purchase_state_schema_mismatch' });
  assert.deepEqual(readFileSync(file.path), before);
});

test('a database made before the confirmed hash column is refused with a clear message and keeps its unfinished purchase', (t) => {
  const file = databaseFile(t), db = file.open();
  seedPurchase(db, { operationId });
  db.exec("UPDATE operations SET status='approved'");
  // A file that old has none of the triggers that read this table.
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND sql LIKE '%signed_relay_grants%'").all()) db.exec(`DROP TRIGGER ${name}`);
  if (schema(db).some(({ sql }) => sql.includes('confirmed_canonical_hash'))) db.exec('ALTER TABLE signed_relay_grants DROP COLUMN confirmed_canonical_hash');
  db.prepare(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at,lane_stage,first_signed_phase)
    VALUES ('held',?,'acct-relay',?,'pay','approved','handoff',123,'signed','bind')`).run(operationId, BUYER);
  db.close();
  const bytes = readFileSync(file.path), files = readdirSync(dirname(file.path));
  const message = 'purchase state schema mismatch: signed_relay_grants differs. This app database was made by a different version, so this version cannot open it. ' +
    'Nothing in the file was changed. It may hold an unfinished purchase: keep the file, and check that purchase before buying again. To start without it, use a new data directory.';
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(file.open, { code: 'purchase_state_schema_mismatch', message });
    assert.deepEqual(readFileSync(file.path), bytes);
    assert.deepEqual(readdirSync(dirname(file.path)), files);
  }
  const retained = new DatabaseSync(file.path, { readOnly: true });
  t.after(() => retained.close());
  assert.equal(retained.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '5');
  assert.equal(retained.prepare("SELECT status FROM operations JOIN signed_relay_grants ON id=operation_id WHERE lane_stage='signed' AND id=?").get(operationId).status, 'approved');
});
