// A purchase whose seller closed the connection instead of answering, continued by its ID after a restart, through the real purchase factory and the client's
// own seller connector. Both purchase switches are open in this file.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.NODE_ENV = 'test';
// This one comes before the world, whose own double of the whole connector then stays out.
await import('../helpers/seller-connector-hook.mjs');
const { answeredPurchase, PAID } = await import('../helpers/answered-purchase.mjs');
const { settle } = await import('../helpers/factory-world.mjs');
const { BOTH_HELD, countedOf } = await import('../helpers/purchase-rows.mjs');

test('after a bad seller answer and a restart a purchase is only read back', async t => {
  for (const [name, request, status, amounts] of [['the start of the session', 'bootstrap', 'agreement_pending', BOTH_HELD], ['the payment command', 'payments', 'settled_verified', PAID]]) await t.test(name, async t => {
    const { w, view, id, asked, left } = await answeredPurchase(t, request, () => ({ close: true })), before = left();
    assert.deepEqual([view.status, view.outcome.class, asked.length, countedOf(w, id)], [status, 'unknown', 1, amounts]);
    await w.factory.close();
    const { adapter } = await w.openFactory().factory.get();
    for (const when of ['after the restart', 'once more']) {
      const { value: again, error } = await settle(adapter.resume({ purchaseId: id }));
      await Promise.allSettled(w.visits);
      assert.deepEqual([again?.purchaseId, again?.status, again?.outcome.class], [id, status, 'unknown'], error?.stack ?? when);
      assert.deepEqual([left(), countedOf(w, id)], [before, amounts], `${when} it asks the seller and the person for nothing, signs nothing and sends nothing`);
    }
  });
});
