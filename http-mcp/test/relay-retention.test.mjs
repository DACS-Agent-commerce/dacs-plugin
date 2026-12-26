import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { cancel, fetchedOrder, newLink, outside } = await import('./helpers/relinked-purchase-world.mjs');
const { admissionOver, otherBuyer, payGrant } = await import('./helpers/payment-close-world.mjs');
const { AUTH_RETENTION_MS, relayRecord } = await import('../src/wallet/relay-record.mjs');

async function sweep(db, accounts, at = Date.now()) {
  const now = () => at, admission = admissionOver(db, { accounts, now });
  const buyer = await otherBuyer({ db, now, network: 'testnet', admission });
  payGrant({ db, now, admission }, buyer).bind();
}

for (const relink of [false, true]) test(`cancellation after a leased CREATE is swept ${relink ? 'with a new wallet link' : 'while waiting for the seller'}`, async t => {
  const w = await startToDeliveryWorld(t), order = await fetchedOrder(w, 'order'), { id } = order;
  await w.sendFetched(order.fetched, order.content);
  if (relink) w.saveCommitment(order, 'awaiting_approval');
  const { db, services: { accounts, switchOn: sdk } } = w.h.app;
  const lane = () => sdk.signedLane({ operationId: id, kind: 'create' });
  const grant = db.prepare("SELECT * FROM signed_relay_grants WHERE kind='create' AND operation_id=?").get(id);
  const rows = () => db.prepare('SELECT phase FROM signed_relay_auth WHERE capability_hash=?').all(grant.capability_hash);
  assert.ok(grant.lease_hash && rows().length >= 2);
  assert.equal(lane(), 'signed');
  const at = Date.now(), old = at - AUTH_RETENTION_MS - 1;
  db.prepare('UPDATE signed_relay_grants SET signed_at=?, expires_at=? WHERE capability_hash=?').run(old, at, grant.capability_hash);
  db.prepare('UPDATE signed_relay_auth SET admitted_at=? WHERE capability_hash=?').run(old, grant.capability_hash);
  await sweep(db, accounts, at);
  assert.deepEqual(rows(), []);
  assert.equal(relayRecord(db, id, 'create', { at: at - 1 }).lane, 'unknown');
  assert.equal(lane(), 'signed');
  assert.equal(sdk.delivery.unsignedRequest(id), null);
  if (relink) await newLink(w);
  const before = outside(w);
  assert.equal((await cancel(w, order)).cancelled, true);
  assert.equal(w.status(order), 'cancelled');
  assert.deepEqual(outside(w), before);
  assert.equal(lane(), 'signed');
});
