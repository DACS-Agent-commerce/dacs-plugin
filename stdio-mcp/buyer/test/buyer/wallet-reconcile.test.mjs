import assert from 'node:assert/strict';
import { readFileSync, unlinkSync } from 'node:fs';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

const saved = { entries: 1, checked: 1, cancelled: 1 };
const ended = { ...saved, released: true };
const payment = rows => rows.find(row => row.stage === 'payment');
const total = parts => Object.values(parts).reduce((sum, amount) => sum + BigInt(amount), 0n);
const days = world => JSON.parse(readFileSync(world.ledgerFile, 'utf8')).days;

async function recover(world, purchaseId) {
  await world.journal.withLock(async owner => {
    await world.reconciliation.recheckPayments(owner, purchaseId);
    await world.reconciliation.run(owner, { purchaseId });
  });
}

test('the open order check and wallet hold keep both reservations until the client saves its answer', async t => {
  const { world, id, repeat, check } = await hold(t);
  await recover(world, id);
  assert.equal(world.reconciliation.heldStep(id), 'anchor-readback-unavailable');
  assert.equal((await world.buyer.status(id)).outcome.class, 'unknown');
  await check(world);
  world.on('service.cancel', () => { throw new Error('unavailable'); });
  assert.equal((await repeat(world)).outcome.class, 'unknown');
  await recover(world, id);
  assert.equal(world.readers.operation(id).status, 'payment_handoff');
  await check(world, { calls: 1 });
  world.on('service.cancel');
  assert.equal((await repeat(world)).status, 'order_recorded_never_paid');
  await check(world, { ...ended, calls: 2 });
});

test('a payment recheck during wallet settlement shares the run under the same owner', async t => {
  const { world, id, repeat, check } = await hold(t);
  const before = days(world);
  let concurrent, during;
  world.on('laneJournal.updateUnderOwner', async (run, owner) => {
    const result = await run();
    if (payment(world.journal.liveView().settlementIntents)?.state === 'open') {
      await world.reconciliation.recheckPayments(owner, id);
      concurrent = world.reconciliation.run(owner, { purchaseId: id });
      concurrent.catch(() => {});
      during = [days(world), payment(world.ledger.keyedAll()).settlements.length];
    }
    return result;
  });
  await repeat(world);
  await concurrent;
  assert.deepEqual(during, [before, 0]);
  assert.equal(world.count('service.protocolRecheck'), 0);
  assert.equal(world.count('lane.settleStage'), 1);
  await check(world, { ...ended, calls: 1 });
});

test('restart checks an open wallet intent against the original proof before the ledger event', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  const states = async buyer => (await buyer.journal.read()).settlementIntents.filter(row => row.purchaseId === id && row.stage === 'payment').map(row => row.state);
  world.on('laneJournal.updateUnderOwner', async run => {
    const result = await run();
    if (payment(world.journal.liveView().settlementIntents)?.state === 'open') {
      unlinkSync(world.keystorePath + '.purchase-lock');
      world.journal.isLockLost();
    }
    return result;
  });
  await repeat(world);
  assert.deepEqual(await states(world), ['open']);
  await check(world, { ...saved, calls: 1 });
  const held = await restart(world, { readbackEnding: ending => ({
    ...ending, verify() { throw new Error('unavailable'); },
  }) });
  await recover(held, id);
  assert.equal(held.reconciliation.heldStep(id), 'unmatched-reservation');
  assert.deepEqual(await states(held), ['open']);
  await check(held, saved);
  const next = await restart(held);
  await recover(next, id);
  assert.deepEqual(await states(next), ['closed-refused', 'done']);
  await check(next, ended);
});

test('a wallet cancellation and an issued payment for another listing settle on their own days', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  await repeat(world);
  await check(world, { ...ended, calls: 1 });
  const original = (await world.saved(id)).debits;
  const second = await world.startAnchored('second-report', { newPurchase: true });
  assert.equal(second.startRes.code, null, second.startRes.error?.stack);
  assert.notEqual(second.operation.terms.listing.listingId, world.readers.operation(id).terms.listing.listingId);
  world.on('service.reportWalletResult', () => { world.stop('stop'); throw new Error('stopped'); });
  await world.pay(second);
  const before = await world.saved(second.id);
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts, world.count('service.cancel')], [2, 2, 2, 1]);
  assert.equal(before.entry.payment, 'issued');
  const { day } = payment(before.debits);
  assert.notEqual(day, payment(original).day);
  assert.equal(BigInt(days(world)[day]), before.debits.reduce((sum, row) => sum + total(row.parts), 0n));
  const next = await restart();
  await recover(next, id);
  await recover(next, second.id);
  const after = await next.saved(second.id);
  assert.equal(after.entry.payment, 'done');
  assert.equal(payment(after.debits).settlements.length, 1);
  assert.ok(total(payment(after.debits).remaining) > 0n);
  assert.equal(BigInt(days(next)[day]), after.debits.reduce((sum, row) => sum + total(row.remaining), 0n));
  await recover(next, second.id);
  assert.deepEqual((await next.saved(second.id)).debits, after.debits);
  assert.deepEqual((await next.saved(id)).debits, original);
  await check(next, ended);
});

test('recovery reads the completed wallet release again from matching records', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  await repeat(world);
  await check(world, { ...ended, calls: 1 });
  const before = await world.saved(id);
  const next = await restart();
  await check(next, ended);
  await recover(next, id);
  assert.equal((await repeat(next)).status, 'order_recorded_never_paid');
  assert.equal((await next.buyer.status(id)).status, 'order_recorded_never_paid');
  assert.deepEqual((await next.saved(id)).debits, before.debits);
  assert.equal(next.count('lane.settleStage'), 0);
  await check(next, ended);
});
