// Continuing a purchase that has ended while its closing was not finished: what is open is closed, and only the read frees an amount.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOpenTemplate, openOf } from '../helpers/open-approvals.mjs';
import { openFromTemplate, settle } from '../helpers/pay-world.mjs';

let template = null;
const cut = () => { throw new Error('cut'); }, resume = (world, id) => settle(world.payDriver.resume({ purchaseId: id }));
const recordsOf = (world, id) => world.journal.withLock(async owner => structuredClone(world.journal.approvalView(owner).approvals[id]));
const standing = async (world, id) => ({ saved: await world.saved(id), file: readFileSync(world.journalFile, 'utf8'), ledger: readFileSync(world.ledgerFile, 'utf8'), status: world.readers.operation(id).status, effects: world.effects() });
/** End a purchase by a no on one of its pages and stop everything that follows the saved end. */
async function endedOn(t, kind) {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createOpenTemplate()), { answer: page => page.kind === kind ? 'deny' : 'approve' }), { id } = anchored;
  world.on('service.cancel', async run => { const answer = await run(); world.on('guard.closeBinding', cut); return answer; });
  world.on('journal.updateUnderOwner', cut);
  world.on('reconciliation.run', cut);
  await world.pay(anchored);
  for (const label of ['service.cancel', 'guard.closeBinding', 'journal.updateUnderOwner', 'reconciliation.run']) world.on(label);
  assert.equal(world.readers.operation(id).status, 'cancelled');
  return { world, id, counts: () => ['service.cancel', 'adapter.walletFor', 'page.prepare', 'lane.releaseUnsentStart', 'service.protocolRecheck'].map(world.count) };
}

test('an ended purchase closes every open approval at its next continuation, and its unsent payment is freed by the read alone', async t => {
  const { world, id, counts } = await endedOn(t, 'payment'), from = counts(), effects = world.effects();
  assert.deepEqual([openOf(await recordsOf(world, id)), (await world.saved(id)).held], [['1', '2', 'R'], ['anchor', 'payment']]);
  const runs = world.count('reconciliation.run'), { code, value } = await resume(world, id), after = await standing(world, id);
  assert.deepEqual([code, value.status, value.outcome.class], [null, 'order_recorded_never_paid', 'readback-only']);
  assert.deepEqual([openOf(await recordsOf(world, id)), after.saved.held, world.count('reconciliation.run') - runs, counts(), world.effects()], [[], ['anchor'], 1, from, effects]);
  const again = await resume(world, id);
  assert.deepEqual([again.value, counts(), await standing(world, id)], [value, from, after]);
});

test('a payment that was never handed out keeps its amount, because no read can free it', async t => {
  const { world, id, counts } = await endedOn(t, 'pay-approval'), from = counts();
  assert.deepEqual([openOf(await recordsOf(world, id)), (await world.saved(id)).held], [['1', 'R'], ['anchor', 'payment']]);
  const { value } = await resume(world, id);
  assert.deepEqual([value.status, openOf(await recordsOf(world, id)), (await world.saved(id)).held, counts()], ['order_recorded_never_paid', [], ['anchor', 'payment'], from]);
});

test('a close or a read that fails changes no answer, and the next continuation repeats it', async t => {
  const { world, id } = await endedOn(t, 'payment');
  world.on('guard.closeBinding', (run, _owner, { approval }) => { if (approval === 1) cut(); return run(); });
  world.on('reconciliation.run', cut);
  const first = await resume(world, id);
  assert.deepEqual([first.code, openOf(await recordsOf(world, id)), (await world.saved(id)).held], [null, ['1'], ['anchor', 'payment']]);
  for (const label of ['guard.closeBinding', 'reconciliation.run']) world.on(label);
  assert.deepEqual([(await resume(world, id)).value, openOf(await recordsOf(world, id)), (await world.saved(id)).held], [first.value, [], ['anchor']]);
});

test('a stop that appears after the first look at an ended purchase closes and frees nothing, and the next continuation finishes it', async t => {
  const { world, id, counts } = await endedOn(t, 'payment'), before = await standing(world, id), from = [...counts(), world.count('reconciliation.run')];
  let locks = 0;
  world.on('journal.withLock', run => { if (++locks === 2) world.stop('closing'); return run(); });
  const { code, value } = await resume(world, id);
  world.on('journal.withLock');
  world.stop(null);
  assert.deepEqual([code, value.status, locks], [null, 'order_recorded_never_paid', 2]);
  assert.deepEqual([[...counts(), world.count('reconciliation.run')], await standing(world, id)], [from, before]);
  assert.deepEqual([(await resume(world, id)).code, openOf(await recordsOf(world, id)), (await world.saved(id)).held], [null, [], ['anchor']]);
});

test('an end that the saved purchase does not prove closes nothing', async t => {
  const { world, id } = await endedOn(t, 'payment');
  const handedOut = operation => { operation.state.protocol.nativePaymentLaneIssued = true; }, stillOpen = operation => { operation.status = 'awaiting_approval'; };
  // `from` is the lock at which the change is first seen. With 2 it came after the first look at the purchase.
  for (const [name, change, from] of [['the payment was handed out', handedOut, 1], ['still open', stillOpen, 1], ['handed out in between', handedOut, 2], ['open in between', stillOpen, 2]]) {
    let locks = 0;
    world.on('journal.withLock', run => { locks++; return run(); });
    world.on('readers.operation', run => { const operation = structuredClone(run()); if (locks >= from) change(operation); return operation; });
    world.on('reconciliation.run', async () => undefined);
    await resume(world, id);
    for (const label of ['journal.withLock', 'readers.operation', 'reconciliation.run']) world.on(label);
    assert.deepEqual([openOf(await recordsOf(world, id)), (await world.saved(id)).held], [['1', '2', 'R'], ['anchor', 'payment']], name);
  }
});

for (const reason of ['payee', 'hold', 'move']) {
  test(`a saved ending closes the approvals when a move cannot finish because of the ${reason}`, async t => {
    const { createPayDriver } = await import('../../src/engine-pay.mjs');
    const { world, id, counts } = await endedOn(t, 'pay-approval'), from = counts(), effects = world.effects();
    const { gates, resuming } = world.payDriverPorts;
    const attempts = [];
    const driver = createPayDriver({
      ...world.payDriverPorts,
      gates: { ...gates, payee: () => { if (reason === 'payee') cut(); } },
      resuming: {
        ...resuming, hasOpenMove: () => true,
        finishMove: () => { attempts.push('move'); cut(); },
        reconciliation: { ...resuming.reconciliation, requireReconciled: () => { if (reason === 'hold') cut(); } },
      },
    });
    assert.deepEqual(openOf(await recordsOf(world, id)), ['1', 'R']);
    const result = await driver.resume({ purchaseId: id });
    assert.equal(result.status, 'order_recorded_never_paid');
    assert.deepEqual(attempts, reason === 'move' ? ['move'] : []);
    assert.deepEqual([openOf(await recordsOf(world, id)), (await world.saved(id)).held, counts(), world.effects()], [[], ['anchor', 'payment'], from, effects]);
  });
}
