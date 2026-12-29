import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

test('a wallet hold needs the checked transfer and its source entry at startup', async t => {
  const { world, id, restart, check } = await hold(t);
  world.ops.transition(id, 'payment_handoff', 'cancelled', { data: { reason: 'cancelled' } });
  await check(world, { cancelled: 1 });
  const next = await restart();
  await check(next, { cancelled: 1 });
  assert.equal(next.reconciliation.heldStep(id), 'unmatched-reservation');
});

test('the checked event and cancellation name the same source transfer', async t => {
  const { world, id, restart, check } = await hold(t);
  const { payloadHash, nonceFence } = world.readers.history(id).find(row => row.type === 'payment_handoff').data;
  world.ops.record(id, 'payment_close_checked', { payloadHash, nonceFence });
  world.ops.transition(id, 'payment_handoff', 'cancelled', { data: { nonceFence } });
  await check(world, { checked: 1, cancelled: 1 });
  const next = await restart();
  await check(next, { checked: 1, cancelled: 1 });
  assert.equal(next.reconciliation.heldStep(id), 'unmatched-reservation');
});
