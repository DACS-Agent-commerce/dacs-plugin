import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

const ended = { entries: 1, checked: 1, cancelled: 1, released: true };
test('a wallet repeat closes one transfer and returns its debit to its original day', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  let failure;
  world.on('reconciliation.endWallet', async run => {
    try { return await run(); } catch (error) { failure = error; throw error; }
  });
  await world.buyer.status(id);
  await check(world);
  await repeat(world);
  if (failure) throw failure;
  await check(world, { ...ended, calls: 1 });
  const saved = await world.saved(id);
  assert.deepEqual([saved.approval2.closed, saved.entry.payment, saved.record.payment], [true, 'failed', 'approved']);
  await repeat(world);
  await check(world, { ...ended, calls: 1 });
  const next = await restart();
  await check(next, ended);
  await repeat(next);
  await check(next, ended);
});

test('the purchase scan can ask again after an unavailable or earlier nonce', async t => {
  const { world, restart, check } = await hold(t);
  const nonce = world.node.nonce;
  for (const [index, value] of [null, nonce - 1].entries()) {
    world.node.nonce = value;
    await assert.rejects(world.payDriver.endUnclaimed());
    await check(world, { calls: index + 1 });
  }
  world.node.nonce = nonce;
  const next = await restart();
  await check(next);
  await next.payDriver.endUnclaimed();
  await check(next, { ...ended, calls: 1 });
});

test('the client retains a used nonce across an older answer and restart', async t => {
  const { world, id, restart, check, repeat } = await hold(t);
  world.node.nonce++;
  await repeat(world);
  await check(world, { calls: 1 });
  assert.ok(world.history(id).includes('payment_nonce_used'));
  const next = await restart();
  await repeat(next);
  await check(next);
});
