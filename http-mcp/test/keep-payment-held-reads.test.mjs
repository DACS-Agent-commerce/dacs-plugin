import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');

async function assertHeld(w, order) {
  const { id } = order, coordinates = w.coordinates(order), seen = w.seen();
  const { isError, content, structuredContent } = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: id });
  assert.notEqual(isError, true);
  assert.deepEqual(structuredContent, { operationId: id, status: 'payment_uncertain', cancelled: false });
  assert.deepEqual(content.map(item => item.text), [
    `Not cancelled: nothing shows that this payment was never sent. ${id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`,
  ]);
  assert.equal(w.status(order), 'payment_uncertain');
  assert.equal(w.events(order, 'payment_uncertain').length, 1);
  assert.deepEqual(w.events(order, 'cancelled'), []);
  assert.deepEqual(w.coordinates(order), coordinates);
  await assert.rejects(w.prepare('next'), { code: 'unresolved_payment', details: { operationId: id, status: 'payment_uncertain' } });
  assert.deepEqual(w.seen(), seen);
  assert.deepEqual([seen.signatures, seen.confirms, seen.broadcasts], [0, [], []]);
}

test('cancel keeps the payment held while the relay table is unreadable and releases it once on saved proof', async t => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first'), { db } = w.h.app;
  await w.pay(order, { fails: { step: 'fee', code: 'upstream_unavailable' } });
  db.exec('ALTER TABLE signed_relay_grants RENAME TO unreadable_grants');
  assert.equal((await w.report(order, 'upstream_unavailable')).status, 'payment_uncertain');
  await assertHeld(w, order);
  const warning = w.h.logs.map(line => JSON.parse(line)).find(entry => entry.event === 'purchase_recovery_lane_unreadable');
  assert.deepEqual([warning?.level, warning?.operationId, warning?.cause], ['warn', order.id, 'ERR_SQLITE_ERROR']);
  db.exec('ALTER TABLE unreadable_grants RENAME TO signed_relay_grants');
  assert.equal(w.laneOfApp(order), 'unsigned');
  assert.deepEqual(await w.cancel(order), { cancelled: true, status: 'cancelled' });
  assert.equal(w.events(order, 'cancelled').length, 1);
  assert.equal((await w.prepare('next')).created, true);
  assert.deepEqual(w.seen(), { dialogs: 0, signatures: 0, relayed: 0, confirms: [], broadcasts: [] });
});
