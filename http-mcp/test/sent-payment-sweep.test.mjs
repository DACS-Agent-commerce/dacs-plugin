// What the sweep of old relay admissions leaves of a payment that was sent: its one admitted broadcast. The purchase record reads
// it as signed activity, a payment that failed on the network can still end, and what is left takes no room of the next sweep.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { failureProof, saveFailureCheck } from './helpers/payment-failure-proof.mjs';

const { openDatabase } = await import('../src/store/database.mjs');
const { AUTH_RETENTION_MS, relayRecord } = await import('../src/wallet/relay-record.mjs');
const { admissionOver, closeParts, otherBuyer, payGrant } = await import('./helpers/payment-close-world.mjs');

const SENT = ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx'];

test('a sent payment keeps its broadcast across the sweep, reads as signed and can end when it failed', async t => {
  const db = openDatabase(':memory:'), at = Date.now(), old = at - AUTH_RETENTION_MS - 1000, now = () => at;
  t.after(() => db.close());
  const { accounts } = closeParts(db, { now }), id = 'sent', key = sha256Hex(id), hash = sha256Hex('confirmed');
  await otherBuyer({ db, id, accountId: id, now, network: 'testnet' });
  const grant = (name, kind, time = old) => db.prepare(`INSERT INTO signed_relay_grants
    SELECT ?,?,account_id,json_extract(terms,'$.buyer.wallet'),?,(SELECT payload_hash FROM write_coordinates WHERE operation_id=operations.id),?,?,'signed','bind',?,?,?,?,NULL,NULL
    FROM operations WHERE id=?`).run(sha256Hex(name), name, kind, kind === 'pay' ? 'handoff' : 'claim', old, time, hash, hash, hash, id);
  const admit = (name, phase, time = old) => db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)').run(sha256Hex(name + phase), sha256Hex(name), hash, phase, time);
  const phases = name => db.prepare('SELECT phase FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid').all(sha256Hex(name)).map(({ phase }) => phase);
  // More and older sent purchases than one sweep deletes rows. Each has only its broadcast left.
  for (let index = 0; index < 201; index += 1) { grant(`swept-${index}`, 'create', old - 1); admit(`swept-${index}`, 'broadcastTx', old - 1); }
  grant(id, 'pay');
  for (const phase of SENT) admit(id, phase);
  const proof = failureProof(hash);
  db.prepare('UPDATE write_coordinates SET reported_tx_hash=?,observation=? WHERE operation_id=?').run(hash, JSON.stringify(proof), id);

  const change = (sql, lane, ends) => {
    db.exec('SAVEPOINT original');
    if (sql) db.exec(sql);
    assert.equal(relayRecord(db, id, 'pay', { at }).lane, lane, sql);
    saveFailureCheck(db, id, new Date(at).toISOString(), proof);
    const cancel = () => db.prepare("UPDATE operations SET status='cancelled' WHERE id=?").run(id).changes;
    if (ends) assert.equal(cancel(), 1); else assert.throws(cancel, /native_payment_cancel_unproven/, sql);
    db.exec('ROLLBACK TO original; RELEASE original');
  };
  change(null, 'signed', true);

  const admission = admissionOver(db, { accounts, now }), buyer = await otherBuyer({ db, id: 'next', accountId: 'next', now, network: 'testnet', admission });
  payGrant({ db, now, admission }, buyer).bind();
  assert.deepEqual(phases(id), ['broadcastTx']);
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_auth JOIN signed_relay_grants USING(capability_hash) WHERE operation_id LIKE 'swept-%'").get().n, 201);
  change(null, 'signed', true);

  const row = `capability_hash='${key}'`;
  change(`INSERT INTO signed_relay_auth VALUES ('${sha256Hex('another')}','${key}','${hash}','broadcastTx',${old})`, 'unknown', false);
  change(`UPDATE signed_relay_auth SET request_hash='other' WHERE ${row}`, 'unknown', false);
  change(`UPDATE signed_relay_auth SET admitted_at=${old - 1} WHERE ${row}`, 'unknown', false);
  change(`UPDATE signed_relay_auth SET phase='broadcast' WHERE ${row}`, 'unknown', false);
});
