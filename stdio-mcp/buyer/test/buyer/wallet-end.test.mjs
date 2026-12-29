import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';
import { createPayWorld } from '../helpers/pay-world.mjs';

const ended = { entries: 1, checked: 1, cancelled: 1, released: true };
test('a session that expires at the lane check needs the checked closing pair', async t => {
  const world = await createPayWorld(t, { keyless: true, deadlineSecAfterCommit: 3600, capDelegationToDeadline: true });
  const anchored = await world.startAnchored(), { id, operation } = anchored, { protocol } = operation.state;
  const end = Math.min(Date.parse(operation.terms.approvalExpiresAt), Date.parse(operation.expiresAt),
    protocol.sessionBegin.scope.expiresAt, protocol.sessionDelegation.payload.expiresAt);
  const before = world.effects();
  world.on('service.nativePaymentLane', run => {
    world.advance(end - world.clock.now() + 1);
    return run();
  });
  await world.pay(anchored);
  const check = world.readers.history(id).at(-1);
  assert.equal(check.type, 'commitment_recheck_refused');
  assert.deepEqual(check.data, { stage: 'wallet-native-lane-read', reason: 'session_key_expired' });
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
  assert.equal(world.count('service.cancel'), 0);
  world.advance(Math.max(0, Date.parse(operation.expiresAt) - world.clock.now() + 1));
  await world.buyer.resume({ purchaseId: id });
  assert.deepEqual(world.history(id).slice(-2), ['payment_close_checked', 'cancelled']);
  assert.deepEqual((await world.saved(id)).held, ['anchor']);
  assert.equal(world.effects().broadcasts, before.broadcasts);
  assert.equal(world.effects().signatures, before.signatures);
});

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
