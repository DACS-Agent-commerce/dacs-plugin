import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { FREED, HELD, handOutWithoutGrant, handoffInChild, readPage, assertPageHeldUnknown } = await import('./helpers/ungranted-handout.mjs');

const hash = 'ad'.repeat(32);
const payment = "WHERE kind='pay'";
const change = sql => db => db.exec(sql);
const set = assignment => change(`UPDATE signed_relay_grants SET ${assignment} ${payment}`);
const noGrant = change(`DELETE FROM signed_relay_grants ${payment}`);
const missingEvent = change("DELETE FROM operation_events WHERE type='payment_handout_marked'");
const records = {
  'one grant': change(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
    SELECT '${hash}',operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at FROM signed_relay_grants ${payment}`),
  'the saved account': set("account_id='another'"),
  'the payer': set(`wallet='0x${hash}'`),
  'the approved hash': set(`approved_hash='${hash}'`),
  'the issuer': set("issuer='claim'"),
  'the signing time': set('signed_at=1'),
  'the expiry type': set("expires_at='later'"),
  ...Object.fromEntries(['lease_hash', 'confirmed_hash', 'confirmed_canonical_hash'].map(key => [key, set(`${key}='${hash}'`)])),
  'the first admission': change(`INSERT INTO signed_relay_auth SELECT '${hash}', capability_hash, '${hash}', 'bind', 1 FROM signed_relay_grants ${payment}`),
  'the event sequence': missingEvent,
  'the handoff coordinates': change("UPDATE operation_events SET data='{}' WHERE type='payment_handoff'"),
  'the saved approval': change('DELETE FROM approvals'),
  'a report beside a mark': (db, id) => {
    noGrant(db);
    db.prepare("INSERT INTO purchase_wallet_reports (operation_id,seq,report_digest,wallet_error,recorded_at) VALUES (?,1,?,'stopped','now')").run(id, hash);
  },
  'a saved hash beside a mark': db => { noGrant(db); db.prepare('UPDATE write_coordinates SET reported_tx_hash=?').run(hash); },
  'a signed copy beside a mark': (db, id, ops) => { noGrant(db); ops.record(id, 'payment_signed_copy_saved', {}); },
  'the mark before an ungranted answer': (db, id, ops) => {
    noGrant(db);
    ops.record(id, 'payment_handout_ungranted', {});
    ops.record(id, 'note', {});
    db.exec("DELETE FROM operation_events WHERE type='payment_handout_ungranted'");
  },
};

async function handoff(w) {
  const { operation: { id }, approvalUrl } = await w.prepare('payment');
  return w.payable({ id, approvalUrl });
}

test('payment cancellation checks the grant, the handoff and every saved event', async t => {
  for (const [name, edit] of Object.entries(records)) await t.test(name, async t => {
    const w = await declinedPaymentWorld(t), order = await handoff(w), { db, services } = w.h.app;
    assert.equal(w.laneOf(order), 'unsigned');
    edit(db, order.id, services.ops);
    assert.equal(w.laneOf(order), 'unknown');
    assert.deepEqual(await w.cancel(order), HELD);
    if (name === 'the first admission') {
      assertPageHeldUnknown(await readPage(w, order), order.id, 'payment_uncertain');
      assert.notEqual((await order.steps.bind()).status, 200);
    }
  });
  const w = await declinedPaymentWorld(t), order = await handoff(w);
  assert.deepEqual(await w.cancel(order), FREED);
});

test('the client can cancel on either side of the handoff transaction after a process exit', async t => {
  for (const stop of ['asked', 'handed-out']) await t.test(stop, async t => {
    const w = await declinedPaymentWorld(t), order = await handOutWithoutGrant(w, 'stop', { status: 'approved' });
    await handoffInChild(t, w, order, { stop });
    assert.equal(w.laneOf(order), 'unsigned');
    assert.deepEqual(await w.cancel(order), FREED);
  });
});

test('a lane needs a purchase and a readable record', async t => {
  const w = await declinedPaymentWorld(t), { db } = w.h.app, read = createSignedLaneReader({ db });
  for (const kind of ['pay', 'create']) assert.equal(read({ operationId: 'absent', kind }), 'unknown');
  assert.throws(() => read({ operationId: '', kind: 'pay' }), TypeError);
  const { operation: { id } } = await w.prepare('prepared'), lane = () => read({ operationId: id, kind: 'pay' });
  assert.equal(lane(), 'unsigned');
  db.prepare("UPDATE operation_events SET data='{' WHERE operation_id=?").run(id);
  assert.equal(lane(), 'unknown');
  db.exec('ALTER TABLE operations RENAME TO other_operations');
  assert.throws(lane, /no such table/i);
});
