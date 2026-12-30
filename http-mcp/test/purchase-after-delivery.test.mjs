// A buyer pays once, the page's check saves the seller's delivery, and the same buyer buys again. The page, the enabled app and the installed client run
// over one database; the chain and the seller answer from fixtures.
import './helpers/lift-purchase-hold.mjs';
import './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidDeliveryWorld } = await import('./helpers/node-change-delivery-world.mjs');
const { recheckClick } = await import('./helpers/node-change-world.mjs');
const { finished } = await import('./helpers/relinked-purchase-world.mjs');

test('the page saves the delivery of a paid purchase, and the next purchase of the same buyer pays once', async t => {
  const { h, world, buyer, purchase, protocol, wallets, txHash, report, shows } = await paidDeliveryWorld(t);
  const { operationId: id } = purchase, { ops } = h.app.services;
  const settled = order => ops.history(order).filter(({ type }) => type === 'settled_verified').map(({ data }) => (typeof data === 'string' ? JSON.parse(data) : data).txHash);
  shows();
  const click = await finished(() => recheckClick(h, id));
  assert.equal(click.status, 200);
  assert.deepEqual([protocol().stage, protocol().delivery?.report, settled(id)], ['delivered', report, [txHash]]);
  assert.deepEqual(wallets(), [0, 0, 0, 0]);
  const first = world.coordinates.get(id);

  // The seller answers the next order with its ordinary answers. Its Agreement takes the number after the first payment's.
  world.answer = null;
  const next = await world.order(buyer);
  await world.handedOff(next, { createNonce: first.expectedNonce + 1 });
  const paid = await world.pay(next, 'included');
  world.resolve = () => undefined;
  await world.facade.reportWalletResult({ ...next.args, txHash: paid });
  assert.equal(world.coordinates.get(next.id).expectedNonce, first.expectedNonce + 2);
  assert.deepEqual([world.row(next).status, settled(next.id), world.coordinates.get(next.id).handoffs], ['settled_verified', [paid], 1]);
  assert.deepEqual([world.coordinates.get(id), settled(id), protocol().stage], [first, [txHash], 'delivered']);
  assert.deepEqual([[...world.transfers.keys()], world.forbidden], [[txHash, paid], []]);
});
