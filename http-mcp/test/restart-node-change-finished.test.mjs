// The delivery of a paid purchase up to its saved report after the server's node address was changed on the same chain. The seller,
// its answer and its published records are those of helpers/node-change-delivery-world.mjs; the checks go through the app's own routes.
import './helpers/lift-purchase-hold.mjs';
import './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidDeliveryWorld } = await import('./helpers/node-change-delivery-world.mjs');
const { OTHER_ORIGIN, assertOthersRefused, isPaused, recheckClick, stopFile } = await import('./helpers/node-change-world.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');
const { finished } = await import('./helpers/relinked-purchase-world.mjs');

const readbacks = (h) => h.logs.map((line) => JSON.parse(line)).filter(({ event }) => event === 'purchase_restart_readback').map(({ outcome }) => outcome);

for (const restarts of [1, 2]) test(`the click finishes the delivery after ${restarts} start(s) at another node address, the first one under the stop file`, async (t) => {
  const { world, w, h, moved, purchase, report, shows, protocol, wallets } = await paidDeliveryWorld(t), { operationId } = purchase;
  const click = (given) => finished(() => recheckClick(h, operationId, given), () => recheckClick(h, operationId)), stop = stopFile(h);
  // The first check keeps the seller's answer, but the chain does not show the delivery yet.
  assert.equal((await click()).status, 200);
  assert.deepEqual([protocol().stage, protocol().delivery ?? null], ['payment-evidenced', null]);
  const asked = wallets();

  stop.put();
  moved.move();
  await w.restart();
  assert.ok(moved.origins.includes(OTHER_ORIGIN));
  await assertOthersRefused(h, purchase, 'writes_stopped');
  stop.remove();
  await until(() => readbacks(h).at(-1) === 'verified');
  if (restarts === 2) {
    const seen = readbacks(h).length;
    await w.restart();
    await until(() => readbacks(h).length > seen);
  }
  assert.equal(isPaused(h, operationId), true);
  await assertOthersRefused(h, purchase);

  world.forget();
  shows();
  const { status, body } = await click({ resume: true });
  assert.deepEqual([status, body.status, isPaused(h, operationId)], [200, 'settled_verified', false], JSON.stringify(body));
  assert.deepEqual([protocol().stage, protocol().delivery.report], ['delivered', report]);
  const saved = protocol().delivery;
  assert.equal((await click()).status, 200);
  assert.deepEqual([protocol().stage, protocol().delivery], ['delivered', saved], 'a later click keeps the one delivery');
  assert.deepEqual([world.sends, wallets()], [[], asked], 'the saved answer is read back; no wallet is asked and nothing is written to the node');
  await assertOthersRefused(h, purchase);
  assert.equal(h.app.services.purchases.status(purchase.accountId, operationId).recoveryHeld, true);
});
