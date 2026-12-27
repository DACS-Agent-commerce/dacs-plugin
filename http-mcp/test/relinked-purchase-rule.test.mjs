// What must be unchanged for an action to pass a new link of the same wallet: a recovery row that is active or recovered, the ids of
// the delivery and of its Start, and a hold that names nothing but the restart or the new link. Each is changed alone and put back.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { cancel, CHANGED, HELD, newLink, outside, paidOrder } = await import('./helpers/relinked-purchase-world.mjs');

/** Asserts that the cancel of `order` refuses with `code` and that nothing is saved or asked. */
async function refuses(w, order, code) {
  const before = await w.saved(), quiet = outside(w);
  await assert.rejects(cancel(w, order), { code });
  assert.deepEqual([await w.saved(), outside(w)], [before, quiet]);
}
// Writes the recovery row anew with `state`, since a saved row takes only the next steps of a recovery.
function writeState(w, order, state) {
  const { db } = w.h.app, row = { ...w.recovery(order), state }, names = Object.keys(row);
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(order.id);
  db.prepare(`INSERT INTO purchase_session_recovery (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
}
// A request is bound to a Start together with the time at which that Start ends.
const startOf = (w, order, id) => w.h.app.db.prepare('UPDATE agreement_create_deliveries SET start_record_id = ?, claim_expires_at = ? WHERE operation_id = ?').run(id, String(Date.now() + 60_000), order.id);

test('after the same wallet is linked again the cancel passes only with an active or recovered row and the reserved ids', async (t) => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first'), { start_id: reserved } = w.recovery(order);
  await newLink(w);
  for (const state of ['recovering', 'terminal']) await t.test(`a row that is ${state}`, async () => { writeState(w, order, state); await refuses(w, order, CHANGED); });
  writeState(w, order, 'recovered');
  await t.test('a request that is bound to another Start', async () => { startOf(w, order, 'TEST-other-start'); await refuses(w, order, CHANGED); });
  startOf(w, order, reserved);
  await t.test('a delivery under another id', async () => {
    const row = w.recovery(order), put = (id) => { const { db } = w.h.app, changed = { ...row, delivery_id: id }, names = Object.keys(changed);
      db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(order.id);
      db.prepare(`INSERT INTO purchase_session_recovery (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(changed)); };
    put('TEST-other-delivery');
    await refuses(w, order, CHANGED);
    put(row.delivery_id);
  });
  // A saved pause refuses this cancel only on a purchase that a restart holds.
  w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'TEST')").run(order.id, new Date().toISOString());
  await t.test('the same purchase with its row recovered and its ids unchanged, paused and not held', async () => { assert.equal((await cancel(w, order)).cancelled, true); });
});

test('a request that is fetched while the cancel of a held purchase waits under a new link refuses it with the code of the hold', async (t) => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first'), expected = await newLink(w, 'after');
  let left = null;
  w.hooks.beforeSource = async () => {
    w.h.app.db.prepare("UPDATE agreement_create_deliveries SET state = 'claimed', journal_capability_hash = ?, claimed_at = ? WHERE operation_id = ?").run('ab'.repeat(32), new Date().toISOString(), order.id);
    left = [w.purchase(order), w.history(order), w.recovery(order), outside(w)];
  };
  await assert.rejects(cancel(w, order), { code: expected });
  assert.equal(expected, HELD);
  assert.deepEqual([w.purchase(order), w.history(order), w.recovery(order), outside(w)], left);
});

test('a purchase that a restart holds because its ids had changed is not cancelled under a new link of the wallet', async (t) => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first'), { start_id: reserved } = w.recovery(order);
  startOf(w, order, 'TEST-other-start');
  await newLink(w, 'before');
  // The ids fit again, so the cause that the restart found is all that speaks against the cancel.
  startOf(w, order, reserved);
  await refuses(w, order, HELD);
  await w.restartApp();
  assert.equal((await cancel(w, order)).cancelled, true, 'the next restart names the new link alone');
});

test('the withdrawal of an approval and the buyer\'s No on the page pass a new link of the same wallet, and the No ends the purchase', async (t) => {
  for (const restart of [undefined, 'after']) await t.test(restart ? 'and a restart' : 'without a restart', async (t) => {
    const w = await startToDeliveryWorld(t), order = await w.issued('first'), quiet = outside(w);
    await newLink(w, restart);
    const withdrawn = await w.route(order, 'withdraw-approval'), no = await w.route(order, 'decline', { page: 'agreement' });
    assert.deepEqual([withdrawn.status, withdrawn.body.withdrawn], [200, true], JSON.stringify(withdrawn.body));
    assert.deepEqual([no.status, no.body.ended?.state, w.status(order)], [200, 'ended', 'cancelled'], JSON.stringify(no.body.ended ?? no.body.error));
    assert.deepEqual(outside(w), quiet, 'nothing is signed or sent');
  });
});

test('the delivery of a paid purchase is checked under a new link only while its recovery row is open and its payment is verified', async (t) => {
  const w = await startToDeliveryWorld(t), { order } = await paidOrder(w), { db } = w.h.app, recheck = async () => { const { status, body } = await w.route(order, 'protocol/recheck'); return [status, body.error]; };
  const refused = async () => { const before = await w.saved(), quiet = outside(w); assert.deepEqual(await recheck(), [409, CHANGED]); assert.deepEqual([await w.saved(), outside(w)], [before, quiet]); };
  await newLink(w);
  assert.equal((await recheck())[0], 200);
  await t.test('not beside a status from before the payment was settled', async () => {
    const set = db.prepare('UPDATE operations SET status = ? WHERE id = ?');
    set.run('payment_uncertain', order.id);
    await refused();
    set.run('settled_verified', order.id);
  });
  await t.test('not without the time at which the payment was verified', async () => {
    const { at } = db.prepare('SELECT verified_at AS at FROM write_coordinates WHERE operation_id = ?').get(order.id), set = db.prepare('UPDATE write_coordinates SET verified_at = ? WHERE operation_id = ?');
    set.run(null, order.id);
    await refused();
    set.run(at, order.id);
  });
  assert.equal((await recheck())[0], 200);
  writeState(w, order, 'terminal');
  await t.test('not once its recovery row ended', refused);
});
