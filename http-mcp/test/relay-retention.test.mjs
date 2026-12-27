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
  // The sweep keeps the one admitted broadcast: it says for good that the transaction may be out.
  assert.deepEqual(rows().map(({ phase }) => phase), ['broadcastTx']);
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

test('a reopened CREATE keeps signing activity with the remaining admissions of an expired grant', async t => {
  const w = await startToDeliveryWorld(t), { id } = await fetchedOrder(w, 'order'), { db } = w.h.app;
  const at = Date.now(), old = at - AUTH_RETENTION_MS - 100;
  const key = db.prepare("SELECT capability_hash FROM signed_relay_grants WHERE kind='create' AND operation_id=?").get(id).capability_hash;
  db.prepare("UPDATE signed_relay_grants SET signed_at=?, first_signed_phase='bind', lane_stage='signed', expires_at=? WHERE capability_hash=?").run(old, old + 50, key);
  for (const [i, phase] of ['bind', 'bind', 'signature'].entries()) {
    db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)').run(String(i).repeat(64), key, key, phase, old + i);
  }
  db.prepare('DELETE FROM signed_relay_auth WHERE admitted_at=?').run(old);
  const { openDatabase } = await import('../src/store/database.mjs');
  const saved = openDatabase(w.h.config.databasePath);
  t.after(() => saved.close());
  const read = (clock = at) => relayRecord(saved, id, 'create', { at: clock }).lane;
  const change = (sql, expected) => {
    saved.exec('SAVEPOINT original');
    saved.exec(sql);
    assert.equal(read(), expected, sql);
    saved.exec('ROLLBACK TO original; RELEASE original');
  };
  assert.equal(read(old + AUTH_RETENTION_MS), 'unknown');
  assert.equal(read(), 'signed');
  change("DELETE FROM signed_relay_auth WHERE phase='signature'", 'signed');
  change("DELETE FROM signed_relay_auth WHERE phase='bind'", 'signed');
  change('DELETE FROM signed_relay_auth', 'signed');
  change("UPDATE signed_relay_auth SET phase='confirmTx' WHERE phase='signature'", 'unknown');
  change("UPDATE signed_relay_auth SET request_hash='other'", 'unknown');
  change('UPDATE signed_relay_grants SET lease_hash=capability_hash', 'unknown');
  change(`UPDATE signed_relay_grants SET expires_at=${at + 1}`, 'unknown');
});
