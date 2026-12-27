import assert from 'node:assert/strict';
import test from 'node:test';
import { LISTING } from '../helpers/admitted-inputs.mjs';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');
const { createBuyerAdapter, unboundPurchasePorts } = await import('../../src/buyer-adapter.mjs');

test('a stop while reading an overdue order ends the Listing check before inspecting its reservations', async () => {
  const ports = unboundPurchasePorts(), reads = [], checks = [];
  const orders = ['a', 'b', 'c'].map(letter => ({
    id: 'pur_' + letter.repeat(16), status: 'awaiting_approval', expiresAt: new Date(0).toISOString(),
    state: { protocol: { agreement: { anchorReceipt: {} } } },
  }));
  const [first, second] = orders;
  let stopped = false;
  const buyer = createBuyerAdapter({
    ...ports, getListing: assert.fail, clock: { now: () => 1 },
    // The wallet's own journal has no order on hold.
    journal: { ...ports.journal, read: async () => ({ entries: {} }) },
    guards: { effectsStopped: () => stopped, effectsStoppedReason: () => 'kill' },
    purchasesOf: () => orders,
    readers: { ...ports.readers, operation(id) {
      reads.push(id);
      if (id === second.id) stopped = true;
      return orders.find(order => order.id === id);
    } },
    reconciliation: { ...ports.reconciliation, heldStep(id) {
      checks.push(id);
      return 'unmatched-reservation';
    } },
  });
  await assert.rejects(buyer.buy({ ...LISTING, newPurchase: true }), { code: 'writes_stopped' });
  assert.deepEqual(reads, [first.id, second.id]);
  assert.deepEqual(checks, [first.id]);
});
