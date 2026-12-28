import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { failureProof, saveFailureCheck } from './helpers/payment-failure-proof.mjs';

const { openDatabase } = await import('../src/store/database.mjs');
const { createRecoveryReaders } = await import('../src/sdk/purchase-recovery.mjs');
const { createSignedLaneReader, hasPayGrant } = await import('../src/wallet/signed-relay-admission.mjs');
const { AUTH_RETENTION_MS, relayRecord } = await import('../src/wallet/relay-record.mjs');
const { admissionOver, closeParts, otherBuyer, payGrant } = await import('./helpers/payment-close-world.mjs');

for (const limit of [false, true]) test(`a failed payment keeps its whole proof across ${limit ? 'the sweep row limit' : 'the newest admission deadline'}`, async t => {
  const db = openDatabase(':memory:'), at = Date.now(), old = at - AUTH_RETENTION_MS - 1000;
  let clock = at;
  const now = () => clock;
  t.after(() => db.close());
  const { accounts } = closeParts(db, { now });
  const bind = async id => {
    const admission = admissionOver(db, { accounts, now });
    const buyer = await otherBuyer({ db, id, accountId: id, now, network: 'testnet', admission });
    payGrant({ db, now, admission }, buyer).bind();
  };
  const id = 'failed', key = sha256Hex(id), hash = sha256Hex('confirmed');
  await otherBuyer({ db, id, accountId: id, now, network: 'testnet' });
  const grant = (name, lease, time, confirmation = null) => db.prepare(`INSERT INTO signed_relay_grants
    SELECT ?,?,account_id,json_extract(terms,'$.buyer.wallet'),'create',terms_hash,'claim',?,'signed','bind',?,?,?,?,NULL,NULL
    FROM operations WHERE id=?`).run(sha256Hex(name), name, old, time, lease, confirmation, confirmation, id);
  const admit = (name, phase, time, index = 0) => db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)')
    .run(sha256Hex(name + phase + index), sha256Hex(name), hash, phase, time);
  const count = name => db.prepare('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?').get(sha256Hex(name)).n;
  grant('bound', null, old - 2);
  admit('bound', 'bind', old - 2);
  grant('open', hash, old - 1);
  admit('open', 'bind', old - 1);
  admit('open', 'signature', old - 1);
  if (limit) {
    for (let left = 199; left > 0; left -= 16) {
      const name = 'leased-' + left;
      grant(name, hash, old - 1, hash);
      for (let i = 0; i < Math.min(left, 16); i++) admit(name, i === Math.min(left, 16) - 1 ? 'confirmTx' : i === 1 ? 'signature' : 'bind', old - 1, i);
    }
  }
  db.prepare(`INSERT INTO signed_relay_grants
    SELECT ?,operation_id,?,from_address,'pay',payload_hash,'handoff',?,'signed','bind',?,?,?,?,NULL,NULL FROM write_coordinates WHERE operation_id=?`)
    .run(key, id, at - AUTH_RETENTION_MS + 1, old, hash, hash, hash, id);
  const proof = failureProof(hash);
  db.prepare('UPDATE write_coordinates SET reported_tx_hash=?,observation=? WHERE operation_id=?')
    .run(hash, JSON.stringify(proof), id);
  admit(id, 'bind', old);
  admit(id, 'signature', old);
  admit(id, 'confirmTx', limit ? old : at - AUTH_RETENTION_MS);
  const { readRestartProof } = createRecoveryReaders({ db, accounts, signedLane: createSignedLaneReader({ db, now }),
    hasPayGrant, releaseRecord: () => ({ complete: true, delivery: { state: 'claimed' } }) });
  const cancellable = () => {
    assert.equal(readRestartProof(id).paymentHandedOut, true);
    assert.equal(relayRecord(db, id, 'pay').lane, 'signed');
    db.exec('SAVEPOINT original');
    saveFailureCheck(db, id, new Date(now()).toISOString(), proof);
    assert.equal(db.prepare("UPDATE operations SET status='cancelled' WHERE id=?").run(id).changes, 1);
    db.exec('ROLLBACK TO original; RELEASE original');
  };
  cancellable();
  await bind('first');
  assert.equal(count('bound'), 1);
  assert.equal(count(id), 3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_auth JOIN signed_relay_grants USING(capability_hash) WHERE operation_id LIKE 'leased-%'").get().n, 0);
  cancellable();
  clock += 60001;
  await bind('second');
  assert.equal(count('bound'), 1);
  assert.equal(count('open'), 2);
  assert.equal(count(id), 0);
  cancellable();
});
