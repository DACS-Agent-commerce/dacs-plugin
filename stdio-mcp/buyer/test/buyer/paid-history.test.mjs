import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, DAY, START } from '../helpers/pay-world.mjs';

test('a verified purchase keeps its order amount on the original UTC day across a restart and a repeat read', async t => {
  const world = await createPayWorld(t), anchored = await world.startAnchored(), { id } = anchored;
  const paid = await world.pay(anchored);
  assert.equal(paid.value?.status, 'settled_verified', paid.message);
  const before = await world.saved(id);
  assert.deepEqual([before.entry.agreementAnchor, before.entry.payment, before.held], ['done', 'done', ['anchor']]);
  const order = before.debits.find(row => row.stage === 'anchor');
  assert.equal(order.day, new Date(START).toISOString().slice(0, 10));
  assert.ok(order.remaining.storageFeeOs > 0n);
  assert.deepEqual(order.remaining, order.parts);
  assert.deepEqual(order.settlements, []);
  const payment = before.debits.find(row => row.stage === 'payment');
  assert.deepEqual([payment.released, payment.settlements.length], [true, 1]);
  await world.close();

  const next = await createPayWorld(t, { home: world.home, startAt: START + DAY });
  const unchanged = async () => {
    const saved = await next.saved(id);
    assert.equal(next.readers.operation(id).status, 'settled_verified');
    assert.deepEqual(saved.held, ['anchor']);
    assert.deepEqual(saved.debits, before.debits);
    assert.deepEqual(saved.reservations, before.reservations);
    const { signatures, confirms, broadcasts } = next.effects();
    assert.deepEqual([signatures, confirms, broadcasts], [0, 0, 0]);
  };
  await unchanged();
  await next.journal.withLock(owner => next.reconciliation.run(owner, { purchaseId: id }));
  await unchanged();
});
