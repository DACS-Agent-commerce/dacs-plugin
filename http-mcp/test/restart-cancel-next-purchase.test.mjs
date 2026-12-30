// After a restart the buyer cancels a payment that stopped before signing. The saved record shows that this payment can never be
// sent, so the client asks for no review of the ended order when the same Listing is bought again. The web page offers no such review.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { FREED, unresolved } = await import('./helpers/ungranted-handout.mjs');

test('an unsigned payment cancelled after a restart leaves no order to review before the next purchase of the same Listing', { timeout: 180_000 }, async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('stopped');
  assert.equal((await order.steps.bind()).status, 200);
  await w.restart();
  await assert.rejects(w.prepare('while-held'), unresolved(order));
  assert.deepEqual(await w.cancel(order), FREED);

  const { operation, openPaidOrders } = await w.prepare('next');
  assert.notEqual(operation.id, order.id);
  assert.deepEqual(openPaidOrders, []);
  const { nonceFence, payloadHash } = w.coordinates(order), [check, end] = w.h.app.services.ops.history(order.id).slice(-2);
  assert.deepEqual([check.type, check.data], ['payment_close_checked', { payloadHash, nonceFence }]);
  assert.deepEqual([end.type, end.data.nonceFence], ['cancelled', nonceFence]);

  // A repeated cancel still knows this record, also after another restart.
  assert.deepEqual(await w.cancel(order), FREED);
  await w.restart();
  assert.deepEqual(await w.cancel(order), FREED);
});
