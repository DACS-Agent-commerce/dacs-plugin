// A purchase whose order is recorded and whose payment was not asked for yet, continued by its ID in the process that made it, through the real purchase
// factory: what must still be true of the order, and what no longer matters for it. Both purchase switches are open in this file.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.NODE_ENV = 'test';
const { createFactoryWorld, settle } = await import('../helpers/factory-world.mjs');
const { doubles } = await import('../helpers/purchase-doubles.mjs');
const { BOTH_HELD, countedOf, movableClock } = await import('../helpers/purchase-rows.mjs');
const { isPaymentFeeRead } = await import('../helpers/world-effects.mjs');

// The recorded order settles independently. The whole charge still counts toward the limit.
const ORDERED = [['anchor', true, true], ['payment', false, true]];
const PAID = [['anchor', true, true], ['payment', true, true]], ONE_PAYMENT = { pages: 2, messages: 5, transactions: 1, confirms: 1, broadcasts: 1 };

/** A world with one purchase that stopped right before the question for its payment. `sent()` counts what left the wallet since then. */
async function orderedWorld(t) {
  const clock = movableClock(t);
  let isHeld = true, world = null;
  const w = world = await createFactoryWorld(t, { chain(message) { if (isHeld && isPaymentFeeRead(message, world)) throw new TypeError('fetch failed'); } });
  const { adapter, readers } = await w.factory.get(), { value: open, error } = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.deepEqual([open?.status, w.links.length, w.node.broadcasts], ['awaiting_approval', 2, 1], error?.stack ?? JSON.stringify(open));
  isHeld = false;
  const count = () => ({ pages: w.links.length, messages: w.sigs.messages, transactions: w.sigs.transactions, confirms: w.node.confirms, broadcasts: w.node.broadcasts }), before = count();
  return { w, adapter, readers, clock, id: open.purchaseId, sent: () => Object.fromEntries(Object.entries(count()).map(([name, now]) => [name, now - before[name]])) };
}

test('a payment stops when the recorded order behind it was changed or removed', async t => {
  for (const [name, code, change] of [
    ['the seller recorded another order', 'commitment_unverified', saved => { saved.commitment = { ...saved.commitment, contentHash: 'e'.repeat(64) }; }],
    ['the seller has no recorded order', 'commitment_unverified', (saved, jobId) => { doubles.agreements.delete(jobId); }],
    ['the order record has other content', 'agreement_unverified', saved => { saved.hash = 'e'.repeat(64); }],
    ['nothing was changed', 'settled_verified', () => {}],
  ]) await t.test(name, async t => {
    const { w, adapter, readers, id, sent } = await orderedWorld(t), { jobId } = readers.operation(id).terms.protocol, isPaid = code === 'settled_verified';
    change(doubles.agreements.get(jobId), jobId);
    const { value: view, error } = await settle(adapter.resume({ purchaseId: id }));
    await Promise.allSettled(w.visits);
    assert.deepEqual([view?.purchaseId, view?.status, view?.outcome.class, view?.outcome.code], [id, isPaid ? 'settled_verified' : 'awaiting_approval', 'unknown', code], error?.stack ?? JSON.stringify(view));
    assert.deepEqual(sent(), isPaid ? ONE_PAYMENT : { pages: 1, messages: 0, transactions: 0, confirms: 0, broadcasts: 0 });
    assert.deepEqual(countedOf(w, id), isPaid ? PAID : ORDERED);
    if (isPaid) return;

    const again = async buyer => {
      const next = await buyer.resume({ purchaseId: id });
      await Promise.allSettled(w.visits);
      return [next.purchaseId, next.status, next.outcome.class, next.outcome.code, countedOf(w, id), sent()];
    };
    const held = [id, 'awaiting_approval', 'unknown', code, ORDERED, sent()];
    const calls = [await again(adapter), await again(adapter)];
    await w.factory.close();
    const restarted = await w.openFactory().factory.get();
    calls.push(await again(restarted.adapter));
    assert.deepEqual(calls, [held, held, held]);
  });
});

test('a purchase that already sent its order may go on while the seller is not ready for new ones', async t => {
  const { w, adapter, clock, id, sent } = await orderedWorld(t), seller = w.sellers.at(-1);
  // A buyer may use the seller's description for ten minutes.
  clock.move(600_001);
  seller.describe({ ready: false });
  const { value: paid, error } = await settle(adapter.resume({ purchaseId: id }));
  await Promise.allSettled(w.visits);
  assert.deepEqual([paid?.purchaseId, paid?.status, sent(), countedOf(w, id)], [id, 'settled_verified', ONE_PAYMENT, PAID], error?.stack ?? JSON.stringify(paid));

  const asked = seller.requests.length, { value: next, error: refused } = await settle(adapter.buy({ ...w.request, newPurchase: true }));
  await Promise.allSettled(w.visits);
  assert.deepEqual([next?.status, next?.outcome.class, next?.outcome.code], ['agreement_pending', 'unknown', 'seller_not_ready'], refused?.stack ?? JSON.stringify(next));
  assert.notEqual(next.purchaseId, id);
  assert.deepEqual(seller.requests.slice(asked), ['begin'], 'a new purchase ends at the first answer of the seller');
  assert.deepEqual(sent(), { ...ONE_PAYMENT, pages: 3, messages: 6 }, 'it asked for its start and sent nothing to the node');
  assert.deepEqual(countedOf(w, next.purchaseId), BOTH_HELD);
});
