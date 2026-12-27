// A fetched Agreement request without a relay grant: its lane is not known, and only the whole proof that the request is spent ends it.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { fetched } = await import('./helpers/sign-repeat-matrix.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const hash = 'ac'.repeat(32), UNKNOWN = { code: 'signed_relay_recovery_unavailable' };

async function ungranted(t) {
  const w = await installedStart(t, { ungranted: true }), claim = await fetched(w), { id } = w.purchase, { db, delivery } = w;
  const { content } = JSON.parse(Buffer.from(claim.request, 'base64')).transaction, row = db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id = ?').get(id);
  const whole = { nonce: { planned: content.nonce, transaction: { hash, blockNumber: 3 } }, absence: { storageAddress: content.to, blockNumber: 4 } };
  assert.equal(db.prepare('SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id = ?').get(id).n, 0);
  return { w, id, db, delivery, row, whole, lane: () => createSignedLaneReader({ db })({ operationId: id, kind: 'create' }),
    release: () => delivery.releaseRecord({ accountId: row.account_id, operationId: id }),
    retire: proof => delivery.retire({ operationId: id, hash: null, history: [], lane: 'TEST', proof }) };
}

test('a fetched request without a grant stays held until the whole proof is saved', async t => {
  const { w, id, db, delivery, row, whole, lane, release, retire } = await ungranted(t);
  const held = { operationId: id, complete: false, delivery: null };
  assert.equal(lane(), 'unknown');
  assert.deepEqual(release(), held);
  for (const proof of [null, { nonce: whole.nonce }, { absence: whole.absence }, { ...whole, absence: { ...whole.absence, blockNumber: 2 } }]) {
    assert.deepEqual([retire(proof), w.purchase.status(), release(), delivery.unsignedRequest(id)], [{ state: 'pending-retirement' }, 'agreement_pending', held, null]);
  }
  assert.deepEqual([retire(whole), w.purchase.status()], [{ state: 'retired' }, 'cancelled']);
  assert.deepEqual(release(), { operationId: id, complete: true, delivery: { state: 'retired', requestHash: row.request_hash } });
  assert.equal(lane(), 'unknown');
  const events = delivery.events(row.delivery_id);
  assert.deepEqual([retire(whole), delivery.events(row.delivery_id)], [{ state: 'retired' }, events]);
  // A later record that names a signature takes the proof's answer back.
  delivery.appendEvent({ deliveryId: row.delivery_id, kind: 'result', body: { state: 'submitted', hash } });
  assert.deepEqual(release(), held);
  assert.equal(db.prepare('SELECT count(*) AS n FROM signed_relay_grants').get().n, 0);
});

test('a saved stage or a result of a request without a grant refuses its retirement', async t => {
  for (const [kind, body] of [['browser-stage', { stage: 'dispatch-started', passId: 'TEST', hash }], ['result', { state: 'submitted', hash }]]) {
    const { w, delivery, row, whole, lane, release, retire } = await ungranted(t);
    delivery.appendEvent({ deliveryId: row.delivery_id, kind, body });
    assert.throws(() => retire(whole), { code: 'readback_only' });
    assert.deepEqual([lane(), release().complete, w.purchase.status()], ['unknown', false, 'agreement_pending']);
  }
});

test('a grant that does not agree with the fetched request refuses its retirement also with the whole proof', async t => {
  const { w, id, db, whole, lane, release, retire } = await ungranted(t);
  db.prepare(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
    SELECT ?,operation_id,account_id,wallet,'create',?,'claim',1 FROM agreement_create_deliveries WHERE operation_id = ?`).run(hash, hash, id);
  assert.throws(() => retire(whole), UNKNOWN);
  assert.deepEqual([lane(), release().complete, w.purchase.status()], ['unknown', false, 'agreement_pending']);
});
