import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { createLeaseReturn } = await import('../src/wallet/lease-return.mjs');

test('the page and chat share the saved review for the named purchase', async t => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first');
  await w.pay(order, { last: 'signature' });
  const { db, services } = w.h.app, { portal } = services.switchOn.routeInputs;
  const lane = { operationId: order.id, accountId: w.buyer.accountId, kind: 'pay' };
  const returns = createLeaseReturn({ db, giveBackLease: async () => ({ ended: true }) });
  assert.deepEqual(returns.giveBack(lane), { givenBack: true });
  assert.deepEqual(await returns.endLease(lane), { ended: true });
  const shown = () => ({ ...lane, status: w.status(order) });
  assert.equal(services.shownPurchase(shown()).paymentReview, undefined);
  const hash = 'ad'.repeat(32);
  db.prepare('INSERT INTO returned_payment_reviews VALUES (?,?)').run(order.id, hash);
  const text = `A payment was found for purchase ${order.id} and needs to be checked. Do not pay again.`;
  for (const view of [services, portal]) assert.equal(view.shownPurchase(shown()).paymentReview, text);
  const page = await w.recheck(order);
  assert.equal(page.verification.outcome, 'payment_to_check');
  assert.equal(page.paymentStatus, 'A payment was found for this purchase and needs to be checked. Do not pay again.');
  assert.equal(w.events(order, 'cancelled').length, 0);
});
