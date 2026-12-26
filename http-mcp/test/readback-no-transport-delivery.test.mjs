// A payment that is read back in a buyer session without a seller transport, with the installed client's own step after settlement: the
// payment is saved as settled, the seller is asked nothing, and the delivery follows once a session has a transport.
import './helpers/lift-purchase-hold.mjs';
import './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { endSession, transportHeld } = await import('./helpers/no-transport-world.mjs');
const { paidDeliveryWorld } = await import('./helpers/node-change-delivery-world.mjs');

test('a payment that is read back without a seller transport is settled once, and its delivery follows in a session that has one', async (t) => {
  const client = { transportRefusal: transportHeld() }, d = await paidDeliveryWorld(t, { client, verified: false }), { world, h, purchase, txHash } = d, { ops } = h.app.services;
  const check = (given) => h.app.services.purchases.verifyDeal({ accountId: purchase.accountId, operationId: purchase.operationId, attachOnly: true, ...given });
  const settled = () => ops.history(purchase.operationId).filter(({ type }) => type === 'settled_verified').length;
  d.shows();
  world.forget();
  assert.equal((await check({ txHash })).verification.outcome, 'verified');
  const { status, state } = ops.get(purchase.accountId, purchase.operationId);
  assert.deepEqual([status, settled(), state.protocol.delivery ?? null, world.sends, d.wallets()], ['settled_verified', 1, null, [], [0, 0, 0, 0]]);
  // A settled purchase needs the seller, so the next check gets the refusal of the transport.
  await assert.rejects(check(), { code: 'profile_not_admitted' });
  assert.deepEqual([settled(), world.sends], [1, []]);

  await endSession({ w: d.w, ...purchase });
  client.transportRefusal = null;
  await check();
  assert.deepEqual([d.protocol().delivery.report, settled(), world.sends.length, d.wallets()], [d.report, 1, 1, [0, 0, 0, 0]]);
});
