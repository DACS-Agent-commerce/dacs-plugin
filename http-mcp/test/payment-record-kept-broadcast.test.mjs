import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { AGREEMENT_PROFILE } from '../src/sdk/purchase-hold.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { failureProof, saveFailureCheck } from './helpers/payment-failure-proof.mjs';
import { seedPurchase } from './helpers/relay-world.mjs';

const id = 'purchase', wallet = '0x' + '3'.repeat(64), target = '0x' + '4'.repeat(64), key = '5'.repeat(64), txHash = '6'.repeat(64);
const at = new Date().toISOString();
const RETENTION_MS = 720_000;

/** A payment that its wallet signed and the relay admitted up to its broadcast, `age` ms ago, and that was then read back as `txStatus`. */
function admittedPayment({ age, txStatus = 'failed' }) {
  const db = openDatabase(':memory:'), signedAt = Date.now() - age;
  seedPurchase(db, { operationId: id, wallet });
  const terms = { network: 'testnet', protocol: { profile: AGREEMENT_PROFILE }, buyer: { wallet }, seller: { payee: target }, price: { amountOs: '1' } };
  const payload = { content: { nonce: 1, from: wallet, to: target, amount: '1' } }, payloadHash = sha256Hex(canonicalize(payload));
  const proof = failureProof(txHash);
  db.prepare('UPDATE operations SET terms=?,terms_hash=?').run(JSON.stringify(terms), contentHash(terms));
  db.prepare(`INSERT INTO write_coordinates (operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,amount_os,payload,payload_hash,saved_at,reported_tx_hash,observation)
    VALUES (?,'dem-transfer','testnet',?,0,1,?,'1',?,?,?,?,?)`).run(id, wallet, target, JSON.stringify(payload), payloadHash, at, txHash, JSON.stringify({ ...proof, txStatus }));
  db.prepare("INSERT INTO operation_events VALUES (?,1,?,'created','{}'),(?,2,?,'payment_handoff',?)")
    .run(id, at, id, at, JSON.stringify({ nonceFence: 0, expectedNonce: 1, payloadHash }));
  db.prepare(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
    VALUES (?,?,'acct-relay',?,'pay',?,'handoff',?)`).run(key, id, wallet, payloadHash, signedAt + 1);
  db.prepare("UPDATE signed_relay_grants SET lane_stage='signed',first_signed_phase='bind',signed_at=?").run(signedAt);
  db.prepare('UPDATE signed_relay_grants SET lease_hash=?').run('7'.repeat(64));
  db.prepare('UPDATE signed_relay_grants SET confirmed_hash=?,confirmed_canonical_hash=?').run(txHash, '8'.repeat(64));
  saveFailureCheck(db, id, at, proof);
  const admit = (phase, name = phase) => db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)').run(sha256Hex(name), key, sha256Hex(name), phase, signedAt);
  return { db, admit, cancel: () => db.exec("UPDATE operations SET status='cancelled'"), status: () => db.prepare('SELECT status FROM operations').get().status };
}

test('a payment read back as failed can be cancelled when only its broadcast admission is still kept', () => {
  const { db, admit, cancel, status } = admittedPayment({ age: RETENTION_MS + 60_000 });
  try {
    admit('broadcastTx');
    cancel();
    assert.equal(status(), 'cancelled');
  } finally { db.close(); }
});

test('a kept broadcast admission alone frees no payment', () => {
  const cases = [
    ['the transaction was not read back as failed', { age: RETENTION_MS + 60_000, txStatus: 'pending' }, () => {}],
    ['the other admissions cannot have been cleared yet', { age: RETENTION_MS - 60_000 }, () => {}],
    ['a second broadcast admission', { age: RETENTION_MS + 60_000 }, ({ admit }) => admit('broadcastTx', 'second')],
    ['another admission without its bind', { age: RETENTION_MS + 60_000 }, ({ db }) => db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)').run(sha256Hex('late'), key, sha256Hex('late'), 'broadcast', Date.now())],
    ['a confirmation that is not saved', { age: RETENTION_MS + 60_000 }, ({ db }) => {
      db.exec('DROP TRIGGER signed_payment_fixed; DROP TRIGGER signed_payment_close_unleased');
      db.exec('UPDATE signed_relay_grants SET confirmed_canonical_hash=NULL');
    }],
  ];
  for (const [name, options, edit] of cases) {
    const world = admittedPayment(options);
    try {
      world.admit('broadcastTx');
      edit(world);
      assert.throws(world.cancel, { code: 'ERR_SQLITE_ERROR' }, name);
      assert.equal(world.status(), 'payment_handoff', name);
    } finally { world.db.close(); }
  }
});
