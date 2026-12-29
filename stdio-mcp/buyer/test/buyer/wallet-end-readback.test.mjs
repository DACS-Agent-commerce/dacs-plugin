import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

const saved = { entries: 1, checked: 1, cancelled: 1 };
for (const at of [1, 2, 3, 'current']) test(`wallet proof read ${at} can keep a single cancellation pending at startup`, async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  world.on('service.cancel', async run => {
    const result = await run();
    world.stop('stop');
    return result;
  });
  await repeat(world);
  await check(world, { ...saved, calls: 1 });
  let reads = 0;
  const next = await restart(world, { readbackEnding: ending => ({
    ...ending, async verify(...args) {
      if (++reads === at) throw new Error('proof read unavailable');
      const current = await ending.verify(...args);
      return at === 'current' && reads === 3 ? () => false : current;
    },
  }) });
  assert.equal(reads, at === 'current' ? 3 : at);
  assert.equal(next.reconciliation.heldStep(id), 'unmatched-reservation');
  const held = await next.buyer.status(id);
  assert.equal(held.outcome.class, 'held');
  assert.equal(held.outcome.code, 'purchase_held_unmatched');
  assert.doesNotMatch(held.message, /proof read unavailable|seller was not paid/);
  await check(next, saved);
  const last = await restart(next);
  await check(last, { ...saved, released: true });
  assert.equal((await repeat(last)).status, 'order_recorded_never_paid');
});
