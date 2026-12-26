// The relay saves one grant for each lane of a purchase. These are the rows that the mounted relay and the shipped wallet session
// save step by step, in the form that the cases of signed-relay-admission.test.mjs use, and what a second grant for a lane does.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { pageWallet } = await import('./helpers/page-wallet.mjs');

const SENT = ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx'];
const HASH = /^[0-9a-f]{64}$/;
/** Every grant of one lane, with what it keeps of the signature and the phases that its admissions name in order. */
function lane({ h }, { id }, kind) {
  const admissions = h.app.db.prepare('SELECT * FROM signed_relay_auth WHERE capability_hash = ? ORDER BY rowid');
  return h.app.db.prepare('SELECT * FROM signed_relay_grants WHERE operation_id = ? AND kind = ?').all(id, kind).map(grant => {
    const rows = admissions.all(grant.capability_hash);
    assert.equal(new Set(rows.map(row => row.auth_hash)).size, rows.length, 'every admission has its own request');
    if (rows.length) assert.deepEqual([rows[0].phase, rows[0].admitted_at], ['bind', grant.signed_at], 'the first bind signs the lane');
    for (const key of ['lease_hash', 'confirmed_hash', 'confirmed_canonical_hash']) if (grant[key] !== null) assert.match(grant[key], HASH, key);
    return { issuer: grant.issuer, stage: grant.lane_stage, first: grant.first_signed_phase, leased: grant.lease_hash !== null,
      confirmed: grant.confirmed_hash !== null && grant.confirmed_canonical_hash !== null, returned: grant.given_back_at !== null || grant.lease_ended_at !== null, phases: rows.map(({ phase }) => phase) };
  });
}
const signed = (issuer, phases) => [{ issuer, stage: 'signed', first: 'bind', leased: phases.includes('signature'), confirmed: phases.includes('confirmTx'), returned: false, phases }];

test('the steps of a payment save one grant and their admissions in order', async t => {
  const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), p = await pageWallet(w);
  assert.deepEqual(lane(w, order, 'create'), signed('claim', SENT), 'the Agreement CREATE was sent');
  assert.deepEqual(lane(w, order, 'pay'), [{ issuer: 'handoff', stage: 'unsigned', first: null, leased: false, confirmed: false, returned: false, phases: [] }]);
  const answer = await p.pay(order, { async approve() {
    assert.deepEqual(lane(w, order, 'pay')[0].phases, [], 'nothing is admitted before the buyer approves');
    return true;
  } });
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.deepEqual(lane(w, order, 'pay'), signed('handoff', SENT));
  assert.deepEqual(lane(w, order, 'create'), signed('claim', SENT));
});

for (const [last, phases] of [['bind', ['bind']], ['signature', ['bind', 'signature']], ['confirmTx', ['bind', 'signature', 'confirmTx']], ['claim', ['bind', 'signature', 'confirmTx', 'broadcast']]]) {
  test(`a payment that ends after ${last} keeps its one grant, and another handout adds none`, async t => {
    const w = await startToDeliveryWorld(t), order = await w.handedOut('first');
    await w.pay(order, { last });
    const kept = signed('handoff', phases);
    assert.deepEqual([lane(w, order, 'pay'), w.laneOfApp(order)], [kept, 'signed']);
    const { status, body } = await w.route(order, 'handoff');
    assert.deepEqual([status, body.payload, lane(w, order, 'pay')], [409, undefined, kept]);
  });
}

test('a second grant makes the lane unknown, and the relay admits and sends nothing for either', async t => {
  const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), { db } = w.h.app;
  assert.equal(w.laneOfApp(order), 'unsigned');
  const kept = 'operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at';
  assert.equal(db.prepare(`INSERT INTO signed_relay_grants (capability_hash, ${kept}) SELECT ?, ${kept} FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'`)
    .run('c'.repeat(64), order.id).changes, 1);
  assert.equal(w.laneOfApp(order), 'unknown');
  const before = lane(w, order, 'pay'), outside = w.seen();
  const { refused } = await w.pay(order);
  assert.deepEqual(refused, ['bind', 403, 'relay_access_denied']);
  const after = w.seen();
  assert.deepEqual([lane(w, order, 'pay'), after.signatures, after.confirms, after.broadcasts], [before, outside.signatures, outside.confirms, outside.broadcasts]);
});
