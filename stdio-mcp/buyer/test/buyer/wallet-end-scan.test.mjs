import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

test('a purchase scan completes a saved wallet cancellation only with its original source entry', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  const proof = { cancelled: 1, checked: 1, calls: 1 };
  let key, saved;
  world.on('service.cancel', async run => {
    const reply = await run();
    [key, saved] = (await world.durableJournal.entries()).find(([, row]) => row.transfers?.some(entry => entry.operationId === id));
    await world.durableJournal.put(key, { ...saved, transfers: [] });
    return reply;
  });
  const result = await repeat(world);
  assert.equal(result.outcome.class, 'unknown');
  await check(world, proof);
  const blocked = () => assert.rejects(world.payDriver.endUnclaimed(), error => error.details?.operationId === id);
  await blocked();
  const [entry] = saved.transfers;
  for (const transfers of [[entry, entry], [{ ...entry, payloadDigest: 'a'.repeat(64) }], [{ ...entry, nonce: entry.nonce + 1 }]]) {
    await world.durableJournal.put(key, { ...saved, transfers });
    await blocked();
    await check(world, { ...proof, entries: transfers.length });
  }
  await world.durableJournal.put(key, saved);
  await world.payDriver.endUnclaimed();
  await check(world, { ...proof, entries: 1, released: true });
  const next = await restart();
  await check(next, { ...proof, entries: 1, released: true, calls: 0 });
});

test('a later order record has its own wallet history after a verified close', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  const proof = { cancelled: 1, checked: 1, entries: 1, released: true };
  await repeat(world);
  await check(world, { ...proof, calls: 1 });
  const later = await world.startAnchored('second-report', { newPurchase: true });
  assert.equal(later.startRes.code, null, later.startRes.error?.stack);
  assert.notEqual(later.id, id);
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts, world.count('service.cancel')], [1, 1, 1, 1]);
  const next = await restart();
  await check(next, proof);
  assert.notEqual(next.reconciliation.heldStep(id), 'unmatched-reservation');
  assert.equal((await repeat(next)).status, 'order_recorded_never_paid');
  await check(next, proof);
});

test('the locked scan reports the read error for an already checked wallet ending', async t => {
  const { world, repeat, check } = await hold(t);
  const unavailable = new Error('journal unavailable');
  const failOnce = () => world.on('journal.read', () => {
    world.on('journal.read');
    throw unavailable;
  });
  failOnce();
  await assert.rejects(world.payDriver.endUnclaimed(), error => error !== unavailable && error.code === 'unresolved_payment');
  await check(world);
  assert.equal((await repeat(world)).status, 'order_recorded_never_paid');
  failOnce();
  await assert.rejects(world.payDriver.endUnclaimed(), error => error === unavailable);
  await world.payDriver.endUnclaimed();
  await check(world, { entries: 1, checked: 1, cancelled: 1, released: true, calls: 1 });
});
