import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/store/database.mjs';

const key = 'ab'.repeat(32), lease = 'cd'.repeat(32);
function leased(t, kind) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.prepare(`INSERT INTO signed_relay_grants
    (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at,lane_stage,first_signed_phase,signed_at,lease_hash)
    VALUES (?,'purchase','buyer','wallet',?,?,?,999,'signed','bind',10,?)`)
    .run(key, kind, lease, kind === 'pay' ? 'handoff' : 'claim', lease);
  const admit = (phase, digit) => db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)')
    .run(digit.repeat(64), key, lease, phase, 10 + Number(digit));
  admit('bind', '0');
  admit('signature', '1');
  return { db, admit, set: change => db.exec('UPDATE signed_relay_grants SET ' + change),
    grant: () => db.prepare('SELECT * FROM signed_relay_grants').get() };
}

for (const kind of ['create', 'pay']) {
  test(kind + ' records the return and the end once each, in order, and retains the signed holder', t => {
    const { db, grant, set, admit } = leased(t, kind);
    function refused(...changes) {
      const before = grant();
      for (const change of changes) {
        assert.throws(() => set(change), /lease/, change);
        assert.deepEqual(grant(), before);
      }
    }
    assert.equal(grant().given_back_at, null);
    assert.equal(grant().lease_ended_at, null);
    refused('lease_ended_at=13', 'given_back_at=12, lease_ended_at=13', 'given_back_at=10,expires_at=10',
      "given_back_at='unknown'", 'given_back_at=12, lease_hash=NULL');
    set('given_back_at=12,expires_at=12');
    refused('given_back_at=12', 'given_back_at=14', 'given_back_at=NULL', 'lease_ended_at=11',
      "lease_ended_at='unknown'", 'confirmed_hash=lease_hash', 'confirmed_canonical_hash=lease_hash');
    for (const phase of ['signature', 'confirmTx', 'broadcast', 'broadcastTx']) {
      assert.throws(() => admit(phase, '3'), /lease/);
    }
    assert.throws(() => db.exec('DELETE FROM signed_relay_grants'), /lease|holder/);
    set('lease_ended_at=12');
    refused('given_back_at=NULL, lease_ended_at=NULL', 'lease_ended_at=NULL', 'lease_ended_at=12',
      'lease_ended_at=14', 'given_back_at=11', 'lease_hash=NULL', 'confirmed_hash=lease_hash');
    assert.equal(grant().lease_hash, lease);
    assert.equal(grant().lane_stage, 'signed');
    assert.deepEqual([grant().given_back_at, grant().lease_ended_at], [12, 12]);
  });

  test(kind + ' requires a leased signature and no saved confirmation or send for return', t => {
    for (const change of ['confirmed_hash=lease_hash', 'confirmed_canonical_hash=lease_hash', 'confirmTx', 'broadcast', 'broadcastTx', 'missing']) {
      const { db, set, grant, admit } = leased(t, kind);
      if (change === 'missing') db.exec("DELETE FROM signed_relay_auth WHERE phase='signature'");
      else if (change.includes('=')) set(change);
      else admit(change, '2');
      assert.throws(() => set('given_back_at=12,expires_at=12'), /lease/);
      assert.equal(grant().given_back_at, null);
      assert.equal(grant().expires_at, 999);
    }
  });
}

test('a database of an earlier version without a purchase is set aside unchanged and a new one starts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-store-')), path = join(dir, 'app.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(path);
  db.exec("UPDATE meta SET value='4' WHERE key='schema_version'; PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const before = readFileSync(path);
  const next = openDatabase(path);
  try { assert.equal(next.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '5'); } finally { next.close(); }
  assert.deepEqual(readdirSync(dir).sort(), ['app.sqlite', 'app.sqlite.v4.older']);
  // Only the two header bytes that name the journal mode, and SQLite's own change counters, can differ.
  assert.deepEqual(readFileSync(path + '.v4.older').subarray(100), before.subarray(100));
});

test('a returned Agreement keeps its identity across replacement statements', t => {
  const { db, grant, set } = leased(t, 'create');
  set('given_back_at=12,expires_at=12');
  const before = grant();
  assert.throws(() => db.exec("INSERT OR REPLACE INTO signed_relay_grants SELECT * FROM signed_relay_grants"), /lease/);
  db.prepare(`INSERT INTO signed_relay_grants
    (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
    VALUES ('other','second','buyer','wallet','create',?,'claim',999)`).run(lease);
  for (const change of ["capability_hash=?", "operation_id='purchase',lane_stage='signed',first_signed_phase='bind'"]) {
    const replace = db.prepare("UPDATE OR REPLACE signed_relay_grants SET " + change + " WHERE capability_hash='other'");
    assert.throws(() => replace.run(...(change.includes('?') ? [key] : [])), /lease/);
    assert.deepEqual(grant(), before);
  }
});
