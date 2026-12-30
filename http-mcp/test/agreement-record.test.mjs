import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { releaseWorld, strandedAgreement, openPurchase, storeRequest, bindStart } = await import('./helpers/stranded-agreement.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { cancel, fetchedOrder, newLink } = await import('./helpers/relinked-purchase-world.mjs');
const { endRetired } = await import('../src/sdk/unsent-agreement.mjs');
const hash = 'ac'.repeat(32);
const key = (buyer, operationId) => ({ accountId: buyer.accountId, operationId });
const claim = (db, id) => db.prepare("UPDATE operations SET state=json_set(state,'$.protocol.walletAnchorClaimed',json('true')) WHERE id=?").run(id);
const grant = (db, id) => db.prepare(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
  SELECT id,id,account_id,json_extract(terms,'$.buyer.wallet'),'create',terms_hash,'claim',1 FROM operations WHERE id=?`).run(id);

test('ending an Agreement compares the client claim, the request and its delivery history', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), { db, services: { ops, switchOn: sdk } } = w.h.app;
  const end = operationId => sdk.endPurchase({ ...key(buyer, operationId), why: 'agreement' });
  const held = async operationId => {
    assert.equal((await end(operationId)).ended.state, 'record-unreadable');
    assert.equal(ops.get(buyer.accountId, operationId).status, 'agreement_pending');
    assert.equal(sdk.delivery.releaseRecord(key(buyer, operationId)).complete, false);
    assert.equal(sdk.signedLane({ operationId, kind: 'create' }), 'unknown');
    assert.equal(sdk.readRestartProof(operationId).requestFetched, null);
  };
  for (const edit of [claim, grant, (_, id) => ops.record(id, 'protocol_wallet_anchor_claimed', { requestHash: hash }),
    (_, id) => sdk.delivery.appendEvent({ deliveryId: w.row({ operationId: id }).delivery_id, kind: 'browser-stage', body: { hash } })]) {
    const { operationId } = await openPurchase(w, buyer);
    edit(db, operationId);
    await held(operationId);
  }
  for (const column of ['claimed_at', 'journal_capability_hash', 'grant', 'event']) {
    const p = await openPurchase(w, buyer), { operationId } = p;
    await storeRequest(w, buyer, p);
    const start = bindStart(w, buyer, p);
    if (column === 'grant') grant(db, operationId);
    else if (column === 'event') sdk.delivery.appendEvent({ deliveryId: w.delivered(p).delivery_id, kind: 'result', body: {} });
    else db.prepare(`UPDATE agreement_create_deliveries SET ${column}=? WHERE operation_id=?`).run(hash, operationId);
    await held(operationId);
    assert.throws(() => sdk.delivery.claim({ operationId, start, consume: assert.fail, mintRelay: assert.fail }), { code: 'delivery_unbound' });
  }
  for (const issued of [true, false]) {
    const p = await openPurchase(w, buyer);
    if (issued) await storeRequest(w, buyer, p);
    assert.equal((await end(p.operationId)).ended.state, 'ended');
  }
  const p = await openPurchase(w, buyer), { operationId } = p;
  const retire = () => endRetired({ ...key(buyer, operationId), ops, signedLane: sdk.signedLane, now: Date.now });
  ops.record(operationId, 'payment_handoff', {});
  assert.equal(retire(), false);
  db.prepare("DELETE FROM operation_events WHERE operation_id=? AND type='payment_handoff'").run(operationId);
  assert.equal(retire(), true);
});

test('the installed client releases an issued plan only on a complete delivery record', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), p = await strandedAgreement(w, buyer, { read: null });
  const { db } = w.h.app, { operationId } = p;
  w.end(buyer, p, 'cancelled');
  db.prepare('UPDATE agreement_create_deliveries SET claimed_at=? WHERE operation_id=?').run(new Date().toISOString(), operationId);
  await assert.rejects(w.retire(buyer, p), { code: 'agreement_delivery_unproven' });
  assert.equal((await p.plan()).stage, 'handoff-issued');
  db.prepare('UPDATE agreement_create_deliveries SET claimed_at=NULL WHERE operation_id=?').run(operationId);
  assert.deepEqual(await w.retire(buyer, p), { retired: true });
  assert.equal((await p.plan()).stage, 'denied-unsigned');
});

test('a client claim saved before the request holds the plan through release and preparation', async t => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), { db } = w.h.app;
  const p = await strandedAgreement(w, buyer, { read: null, beforeRequest: purchase => {
    claim(db, purchase.operationId);
    w.end(buyer, purchase, 'cancelled');
  } });
  assert.equal(w.delivered(p), undefined);
  assert.deepEqual(await w.nextPrepare(buyer), { purchaseId: p.operationId, state: 'record-unreadable' });
  await assert.rejects(w.retire(buyer, p), { code: 'agreement_delivery_unproven' });
  assert.equal((await p.plan()).stage, 'handoff-issued');
  db.prepare("UPDATE operations SET state=json_remove(state,'$.protocol.walletAnchorClaimed') WHERE id=?").run(p.operationId);
  // Without a row of the host the client has no proof that no request left, so the plan stays.
  await assert.rejects(w.retire(buyer, p), { code: 'agreement_delivery_unproven' });
  assert.equal((await p.plan()).stage, 'handoff-issued');
});

test('cancellation under a new link requires the complete request history', async t => {
  const w = await startToDeliveryWorld(t), { operation: { id } } = await w.prepare('order'), expected = await newLink(w);
  const { db } = w.h.app;
  claim(db, id);
  await assert.rejects(cancel(w, { id }), { code: expected });
  assert.equal(w.status({ id }), 'agreement_pending');
  db.prepare("UPDATE operations SET state=json_remove(state,'$.protocol.walletAnchorClaimed') WHERE id=?").run(id);
  assert.equal((await cancel(w, { id })).cancelled, true);
});

test('a fetched CREATE requires its own grant and consecutive delivery events', async t => {
  const w = await startToDeliveryWorld(t), { id, fetched } = await fetchedOrder(w, 'order');
  const { db, services: { switchOn: sdk } } = w.h.app, { delivery } = sdk;
  const read = () => sdk.signedLane({ operationId: id, kind: 'create' });
  assert.equal(read(), 'unsigned');
  db.exec('SAVEPOINT fetched');
  db.prepare("DELETE FROM signed_relay_grants WHERE operation_id=? AND kind='create'").run(id);
  assert.equal(read(), 'unknown');
  assert.equal(delivery.unsignedRequest(id), null);
  db.exec('ROLLBACK TO fetched');
  db.prepare("UPDATE signed_relay_grants SET lane_stage='signed',first_signed_phase='bind',signed_at=1 WHERE operation_id=?").run(id);
  db.prepare("INSERT INTO signed_relay_auth SELECT ?,capability_hash,approved_hash,'bind',signed_at FROM signed_relay_grants WHERE operation_id=?").run(hash, id);
  assert.equal(delivery.onlyBound(id), true);
  db.exec('SAVEPOINT bound');
  db.prepare("INSERT INTO signed_relay_auth SELECT approved_hash,capability_hash,approved_hash,'confirmTx',signed_at FROM signed_relay_grants WHERE operation_id=?").run(id);
  assert.equal(delivery.onlyBound(id), false);
  db.exec('ROLLBACK TO bound; RELEASE bound');
  db.prepare('UPDATE signed_relay_grants SET confirmed_hash=? WHERE operation_id=?').run(hash, id);
  assert.equal(delivery.onlyBound(id), false);
  db.exec('ROLLBACK TO fetched; RELEASE fetched');
  db.prepare("INSERT INTO agreement_create_events VALUES (?,2,'retirement','{}','now')").run(fetched.delivery.id);
  assert.equal(read(), 'unknown');
  assert.equal(delivery.unsignedRequest(id), null);
  assert.throws(() => delivery.appendPass({ operationId: id }), { code: 'signed_relay_recovery_unavailable' });
  db.prepare('DELETE FROM agreement_create_events WHERE delivery_id=?').run(fetched.delivery.id);
  assert.equal(read(), 'unsigned');
});
