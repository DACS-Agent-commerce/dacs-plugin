// A cancel that is asked again for a purchase that a cancel ended says so, writes nothing and keeps every pause. The answer is the
// same in the running server, after a new link of the wallet, after a restart and while the purchase is paused.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { toolRaw } = await import('./helpers/flows.mjs');
const { cancel, newLink, outside } = await import('./helpers/relinked-purchase-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

const ask = (w, { id }) => toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: id });
const pausesOf = (w) => w.h.app.db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all().map((row) => row.operation_id);
const pause = (w, { id }) => w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'TEST')").run(id, new Date().toISOString());
const heldNow = async (w, { id }) => (await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: id })).structuredContent.recoveryHeld ?? false;

/** Asserts that the repeated cancel of `order` says so and changes nothing outside this process. */
async function saysSo(w, order) {
  const before = await w.saved(), quiet = outside(w), { isError, content, structuredContent } = await ask(w, order);
  assert.ok(!isError, JSON.stringify(content));
  assert.deepEqual([structuredContent, content[0].text], [{ operationId: order.id, status: 'cancelled', cancelled: true }, `Already cancelled: ${order.id}.`]);
  assert.deepEqual([await w.saved(), outside(w)], [before, quiet]);
}

test('a purchase that the client cancelled says so when it is asked again', async (t) => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first');
  assert.equal((await cancel(w, order)).cancelled, true);
  await t.test('in the running server', () => saysSo(w, order));
  pause(w, order);
  await t.test('while it is paused', () => saysSo(w, order));
  await w.restartApp();
  await t.test('while it is paused and held after a restart, whose hold stays', async () => {
    await saysSo(w, order);
    assert.deepEqual([await heldNow(w, order), pausesOf(w)], [true, [order.id]]);
  });
  await t.test('but not once a hash was reported for it', async () => {
    w.h.app.db.prepare('INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)').run(order.id, 'd1'.repeat(32), 'e'.repeat(64), new Date().toISOString());
    assert.equal(JSON.parse((await ask(w, order)).content[0].text).error, 'recovery_held');
  });
});

test('a purchase that was cancelled under a new link of the wallet says so when it is asked again', async (t) => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first');
  await newLink(w);
  assert.equal((await cancel(w, order)).cancelled, true);
  await t.test('in the running server', () => saysSo(w, order));
  await w.restartApp();
  await t.test('after a restart', async () => { await saysSo(w, order); assert.equal(await heldNow(w, order), true); });
  pause(w, order);
  await t.test('while it is paused', () => saysSo(w, order));
});

test('a purchase that was cancelled after a restart says so when it is asked again, also after a start under the stop file paused it', async (t) => {
  const w = await startToDeliveryWorld(t), { operation: { id } } = await w.prepare('first'), order = { id }, kill = join(w.h.config.dataDir, 'KILL');
  await w.restartApp();
  assert.match((await ask(w, order)).content[0].text, /Nothing was signed, claimed, issued or sent/);
  await t.test('at once', () => saysSo(w, order));
  writeFileSync(kill, '');
  await w.restartApp();
  assert.deepEqual(pausesOf(w), ['*', id]);
  assert.equal(JSON.parse((await ask(w, order)).content[0].text).error, 'writes_stopped');
  unlinkSync(kill);
  await w.restartApp();
  await t.test('paused and held, and the hold ends', async () => {
    assert.equal(await heldNow(w, order), true);
    await saysSo(w, order);
    assert.deepEqual([await heldNow(w, order), pausesOf(w)], [false, ['*', id]]);
  });
  await w.relinkBuyer();
  await w.restartApp();
  await t.test('after a new link of the wallet and a restart, whose hold stays', async () => { await saysSo(w, order); assert.equal(await heldNow(w, order), true); });
});
