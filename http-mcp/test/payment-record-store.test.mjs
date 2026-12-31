import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { AGREEMENT_PROFILE } from '../src/sdk/purchase-hold.mjs';
import { openDatabase, transaction } from '../src/store/database.mjs';
import { failureProof, saveFailureCheck } from './helpers/payment-failure-proof.mjs';
import { seedPurchase } from './helpers/relay-world.mjs';

const schema = db => db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name').all();
const installed = db => db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name='native_payment_record'").get().n;
const file = t => {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-record-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'purchases.sqlite');
};

test('a saved database of the version before is refused unchanged, and every connection to a new one has the same stored rule', t => {
  // Lossless copy of a closed database made by the writer of version 4.
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/purchase-store.json', import.meta.url), 'utf8'));
  const bytes = inflateSync(Buffer.from(fixture.deflate.join(''), 'base64')), path = file(t);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), fixture.sha256);
  writeFileSync(path, bytes, { mode: 0o600 });
  assert.throws(() => openDatabase(path), { code: 'unsupported_state_schema_version' });
  assert.deepEqual(readFileSync(path), bytes);

  const created = file(t), first = openDatabase(created), saved = schema(first), second = openDatabase(created);
  try {
    assert.equal(installed(first), 1);
    assert.equal(installed(second), 1);
    seedPurchase(first, { operationId: 'approved', wallet: '0x' + '9'.repeat(64) });
    first.exec("UPDATE operations SET status='approved'");
    transaction(first, () => first.prepare("UPDATE operations SET status='cancelled' WHERE status='approved'").run());
    assert.equal(second.prepare("SELECT count(*) AS n FROM operations WHERE status='cancelled'").get().n, 1);
    assert.deepEqual(schema(second), saved);
  } finally { second.close(); first.close(); }
  const after = new DatabaseSync(created, { readOnly: true });
  assert.deepEqual(schema(after), saved);
  assert.equal(installed(after), 1);
  after.close();
});

test('a connection closes when the stored cancellation rule cannot be created, and nothing of the schema stays', t => {
  const path = file(t), exec = DatabaseSync.prototype.exec;
  let attempted;
  const fault = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (/CREATE TRIGGER IF NOT EXISTS native_payment_record/.test(sql)) {
      attempted = this;
      throw new Error('test installation failure');
    }
    return exec.call(this, sql);
  });
  for (const name of [path, ':memory:']) {
    attempted = null;
    assert.throws(() => openDatabase(name), /test installation failure/);
    assert.equal(attempted.isOpen, false);
  }
  fault.mock.restore();
  const left = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(schema(left), []);
  left.close();
});

test('the writable purchase database opens through the store', () => {
  const files = [], direct = [], callers = [];
  for (const dir of ['src', 'bin', 'scripts']) {
    const base = new URL('../' + dir + '/', import.meta.url);
    for (const name of readdirSync(base, { recursive: true })) {
      if (!/\.[cm]?[jt]s$/.test(name)) continue;
      const path = dir + '/' + name.replaceAll('\\', '/'), source = readFileSync(new URL(name, base), 'utf8');
      if (/['"](?:node:sqlite|better-sqlite3|sqlite3)['"]/.test(source)) files.push(path);
      for (const [, args] of source.matchAll(/new\s+DatabaseSync\s*\((.*)\)/g)) {
        if (!/readOnly\s*:\s*true|^['"]:memory:['"]$|^IN_MEMORY$/.test(args)) direct.push([path, args]);
      }
      if (/(?<!function )\bopenDatabase\s*\(/.test(source)) callers.push(path);
    }
  }
  assert.deepEqual(files.sort(), ['bin/dacs-check-v4-orders.mjs', 'scripts/probe-candidate-contract.mjs', 'src/ops/health.mjs', 'src/store/database.mjs', 'src/store/older-purchases.mjs']);
  assert.deepEqual(direct, [['src/store/database.mjs', 'path'], ['src/store/older-purchases.mjs', "file + '?mode=rw'"]]);
  assert.deepEqual(callers.sort(), ['src/app.mjs', 'src/sdk/restart-readback.mjs']);
});

const id = 'purchase', wallet = '0x' + '3'.repeat(64), target = '0x' + '4'.repeat(64), key = '5'.repeat(64);
const at = new Date().toISOString();
function savedPayment(db) {
  seedPurchase(db, { operationId: id, wallet });
  const terms = { network: 'testnet', protocol: { profile: AGREEMENT_PROFILE }, buyer: { wallet }, seller: { payee: target }, price: { amountOs: '1' } };
  const payload = { content: { nonce: 1, from: wallet, to: target, amount: '1' } }, payloadHash = sha256Hex(canonicalize(payload));
  db.prepare('UPDATE operations SET terms=?,terms_hash=?').run(JSON.stringify(terms), contentHash(terms));
  db.prepare("INSERT INTO challenges VALUES ('challenge','nonce','approve',null,'{}','approval',?,?,null,null)").run(at, at);
  db.prepare("INSERT INTO approvals VALUES ('approval',?,'challenge',?,?,'fixture',?)").run(id, wallet, contentHash(terms), at);
  db.prepare(`INSERT INTO write_coordinates (operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,amount_os,payload,payload_hash,saved_at)
    VALUES (?,'dem-transfer','testnet',?,0,1,?,'1',?,?,?)`).run(id, wallet, target, JSON.stringify(payload), payloadHash, at);
  db.prepare("INSERT INTO operation_events VALUES (?,1,?,'created','{}'),(?,2,?,'payment_handoff',?)")
    .run(id, at, id, at, JSON.stringify({ nonceFence: 0, expectedNonce: 1, payloadHash }));
  db.prepare(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
    VALUES (?,?,'acct-relay',?,'pay',?,'handoff',5)`).run(key, id, wallet, payloadHash);
}

test('direct cancellation checks the signing time, admissions and consecutive payment events', t => {
  const db = openDatabase(file(t));
  t.after(() => db.close());
  assert.equal(installed(db), 1);
  savedPayment(db);
  const cancel = () => db.exec("UPDATE operations SET status='cancelled'");
  const admission = phase => db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,1)').run(sha256Hex(phase), key, key, phase);
  function refused(edit) {
    db.exec('SAVEPOINT original');
    edit();
    assert.throws(cancel, { code: 'ERR_SQLITE_ERROR', errcode: 1811, message: 'native_payment_cancel_unproven' });
    assert.equal(db.prepare('SELECT status FROM operations').get().status, 'payment_handoff');
    db.exec('ROLLBACK TO original; RELEASE original');
  }
  refused(() => db.prepare(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
    SELECT ?,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at FROM signed_relay_grants`).run(sha256Hex(key)));
  refused(() => db.exec('UPDATE signed_relay_grants SET signed_at=1'));
  for (const phase of ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx']) refused(() => admission(phase));
  refused(() => db.exec('DELETE FROM operation_events WHERE seq=1'));
  db.exec('SAVEPOINT original');
  cancel();
  db.exec('ROLLBACK TO original; RELEASE original');
  db.exec("UPDATE signed_relay_grants SET lane_stage='signed',first_signed_phase='bind',signed_at=1; UPDATE signed_relay_grants SET expires_at=0");
  db.prepare("INSERT INTO operation_events VALUES (?,3,?,'payment_close_checked','{}')").run(id, at);
  refused(() => {});
  admission('bind');
  refused(() => db.exec("UPDATE operation_events SET type='payment_signed_copy_saved' WHERE seq=1"));
  refused(() => db.prepare("INSERT INTO purchase_wallet_reports VALUES (?,1,?,?,NULL,NULL,?)").run(id, key, key, at));
  refused(() => {
    for (let i = 1; i <= 16; i++) db.prepare("INSERT INTO signed_relay_auth VALUES (?,?,?,'bind',1)").run(sha256Hex(String(i)), key, key);
  });
  for (const field of ['auth_hash', 'request_hash']) refused(() => db.exec(`UPDATE signed_relay_auth SET ${field}='x'`));
  refused(() => admission('broadcast'));
  refused(() => db.exec('UPDATE signed_relay_auth SET admitted_at=2'));
  cancel();
});

function failedPayment(db) {
  savedPayment(db);
  db.prepare(`UPDATE signed_relay_grants SET lane_stage='signed',first_signed_phase='bind',signed_at=1,
    lease_hash=?,confirmed_hash=?,confirmed_canonical_hash=?`).run(key, key, key);
  const proof = failureProof(key);
  db.prepare('UPDATE write_coordinates SET reported_tx_hash=?,observation=?').run(key, JSON.stringify(proof));
  saveFailureCheck(db, id, at, proof);
}

test('direct cancellation of a failed payment checks the admission order and accepts a retained lease after cleanup', t => {
  const db = openDatabase(file(t));
  t.after(() => db.close());
  failedPayment(db);
  const cancel = () => db.exec("UPDATE operations SET status='cancelled'");
  for (const tail of [['confirmTx', 'signature'], ['signature', 'confirmTx', 'broadcast', 'confirmTx'],
    ['signature', 'confirmTx', 'broadcastTx'], ['signature', 'confirmTx', 'broadcast', 'broadcastTx', 'broadcastTx']]) {
    db.exec('SAVEPOINT original');
    ['bind', ...tail].forEach((phase, i) => db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,1)').run(sha256Hex(String(i)), key, key, phase));
    assert.throws(cancel, /native_payment_cancel_unproven/, tail.join(' '));
    db.exec('ROLLBACK TO original; RELEASE original');
  }
  db.exec('SAVEPOINT original');
  db.prepare('UPDATE signed_relay_grants SET expires_at=?').run(Date.now() + 60000);
  assert.throws(cancel, /native_payment_cancel_unproven/);
  db.exec('ROLLBACK TO original; RELEASE original');
  cancel();
});

test('a process exit between payment events leaves only the committed event', t => {
  const path = file(t), db = openDatabase(path);
  savedPayment(db);
  db.exec("DELETE FROM signed_relay_grants; UPDATE operation_events SET type='payment_handout_marked', data='{\"markId\":\"saved\"}' WHERE seq=1");
  db.close();
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/payment-event-exit.mjs', import.meta.url)), path],
    { timeout: 30000, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const reopened = openDatabase(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.prepare('SELECT type FROM operation_events WHERE seq>=3').all().map(row => row.type), ['payment_handout_ungranted']);
  reopened.exec("INSERT INTO operation_events VALUES ('purchase',4,'now','payment_handout_closed','{}')");
  const cancel = () => reopened.exec("UPDATE operations SET status='cancelled'");
  assert.throws(cancel, /native_payment_cancel_unproven/);
  reopened.exec('DELETE FROM operation_events WHERE seq=3');
  assert.throws(cancel, /native_payment_cancel_unproven/);
  reopened.exec('UPDATE operation_events SET seq=3 WHERE seq=4');
  cancel();
});
