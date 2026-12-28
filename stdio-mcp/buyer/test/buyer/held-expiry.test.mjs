import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate } from '../helpers/pay-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

const { toolRefusal } = await import('../../src/outcomes.mjs');
const stages = [
  ['pre-approval', 'service.issueApprovalChallenge', 'awaiting_approval', 'expired'],
  ['handoff', 'service.approve', 'approved', 'cancelled'],
  ['wallet', 'service.nativePaymentLane', 'payment_handoff', null],
];
let template;

async function hold(t, event) {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id, operation } = anchored, agreement = doubles.agreements.get(operation.terms.protocol.jobId);
  world.on(event, async run => {
    const { hash } = agreement;
    agreement.hash = 'e'.repeat(64);
    try { return await run(); } finally { agreement.hash = hash; }
  });
  const result = await world.pay(anchored);
  world.on(event);
  assert.equal(result.value?.outcome.code, 'agreement_unverified', result.error?.stack);
  return { world, id, end: Date.parse(operation.expiresAt) };
}

async function counts(world, id, cancels, transfers = 0) {
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts, world.count('service.cancel')], [transfers, transfers, transfers, cancels]);
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
}

async function blocked(world, id, status, cancels = 0) {
  const next = await world.buy('second-report', { newPurchase: true });
  assert.equal(next.details?.operationId, id, next.error?.stack);
  const refusal = toolRefusal(next.error);
  assert.deepEqual([refusal.code, refusal.blockingPurchaseId], ['purchase_in_progress', id]);
  assert.ok(refusal.message.includes(id));
  assert.equal(world.readers.operation(id).status, status);
  await counts(world, id, cancels);
}

for (const [stage, event, status, ending] of stages) {
  test(`an order held at ${stage} names the purchase and checks its saved proof after restart`, async t => {
    const { world, id, end } = await hold(t, event), saved = await world.saved(id);
    assert.deepEqual([saved.entry.agreementAnchor, saved.entry.payment, saved.active], ['done', 'approved', null]);
    assert.deepEqual([saved.approval2?.closed, saved.slots['2:approval-proof']?.closed, saved.slots['2:payment']?.writeState],
      [stage === 'pre-approval' ? undefined : true, stage === 'pre-approval' ? undefined : true, ending ? undefined : 'approved']);
    assert.equal(world.history(id).includes('payment_handoff'), !ending);
    assert.equal(world.history(id).includes('protocol_native_wallet_guard_issued'), false);
    await blocked(world, id, status);
    await world.close();
    const restarted = await createPayWorld(t, { home: world.home, startAt: end + 1, allowAnchorHold: true });
    if (!ending) {
      await blocked(restarted, id, status);
      await blocked(restarted, id, status);
      return;
    }
    const next = await restarted.startAnchored('second-report', { newPurchase: true });
    assert.equal(next.startRes.code, null, next.startRes.error?.stack);
    assert.notEqual(next.id, id);
    assert.equal(restarted.readers.operation(id).status, ending);
    await counts(restarted, id, 1, 1);
    restarted.advance(-120_000);
    const read = await restarted.buyer.resume({ purchaseId: id });
    assert.equal(read.status, 'order_recorded_never_paid');
    assert.equal(restarted.history(id).filter(type => type === ending).length, 1);
    await counts(restarted, id, 1, 1);
  });

  if (ending) test(`an elapsed ${stage} order waits for readable records and the saved ending`, async t => {
    const { world, id, end } = await hold(t, event);
    world.advance(end - world.clock.now() + 1);
    world.stop('kill');
    assert.equal((await world.buy('second-report', { newPurchase: true })).code, 'writes_stopped');
    world.stop(null);
    await counts(world, id, 0);
    for (const [port, fail] of [
      ['readers.history', () => { throw new Error('unreadable'); }],
      ['readers.history', () => []],
      ['journal.withLock', () => { throw Object.assign(new Error('busy'), { code: 'journal_locked' }); }],
      ['reconciliation.heldStep', () => 'unmatched-reservation'],
    ]) {
      world.on(port, fail);
      const refused = await world.buy('second-report', { newPurchase: true });
      world.on(port);
      assert.equal(toolRefusal(refused.error).blockingPurchaseId, id, port);
      assert.equal(world.readers.operation(id).status, status);
      await counts(world, id, 0);
    }
    world.on('service.cancel', () => undefined);
    await blocked(world, id, status, 1);
    world.on('service.cancel', () => { throw new Error('busy'); });
    await blocked(world, id, status, 2);
    world.on('service.cancel');
    const next = await world.startAnchored(undefined, { newPurchase: true });
    assert.equal(next.startRes.code, null, next.startRes.error?.stack);
    assert.notEqual(next.id, id);
    assert.equal(world.readers.operation(id).status, ending);
    await counts(world, id, 3, 1);
  });
}

for (const timing of ['lock acquisition', 'reservation check']) {
  test(`an elapsed order stays held when writes stop during the ${timing}`, async t => {
    const { world, id, end } = await hold(t, 'service.approve');
    world.advance(end - world.clock.now() + 1);
    const before = await world.saved(id);
    let checks = 0;
    world.on('journal.withLock', (run, work) => run(owner => {
      if (timing === 'lock acquisition') world.stop('kill');
      return work(owner);
    }));
    world.on('reconciliation.heldStep', run => {
      checks++;
      world.stop('kill');
      return run();
    });
    const result = await world.buy('second-report', { newPurchase: true });
    assert.equal(result.code, 'writes_stopped');
    assert.equal(checks, timing === 'lock acquisition' ? 0 : 1);
    assert.equal(world.readers.operation(id).status, 'approved');
    await counts(world, id, 0);
    assert.deepEqual(await world.saved(id), before);
  });
}

test('an elapsed order stays held when both reads spell its UTC offset as +00:00', async t => {
  const { world, id, end } = await hold(t, 'service.issueApprovalChallenge');
  world.advance(end - world.clock.now() + 1);
  const { debits } = await world.saved(id);
  const expiresAt = new Date(end).toISOString().replace(/Z$/, '+00:00');
  assert.equal(Date.parse(expiresAt), end);
  const reads = [];
  let locked = false;
  world.on('journal.withLock', async run => {
    locked = true;
    try { return await run(); } finally { locked = false; }
  });
  world.on('readers.operation', run => {
    const current = run();
    if (current?.id !== id) return current;
    reads.push(locked);
    return { ...current, expiresAt };
  });
  const refused = await world.buy('second-report', { newPurchase: true });
  world.on('readers.operation');
  world.on('journal.withLock');
  assert.ok(reads.includes(false) && reads.includes(true));
  await counts(world, id, 0);
  assert.deepEqual((await world.saved(id)).debits, debits);
  const refusal = toolRefusal(refused.error);
  assert.deepEqual([refusal.code, refusal.blockingPurchaseId], ['purchase_in_progress', id]);
  assert.equal(world.readers.operation(id).status, 'awaiting_approval');
});

for (const missing of ['locked recheck', 'journal read', 'payment evidence']) {
  test(`an elapsed order stays named and held on inconsistent records (${missing})`, async t => {
    const { world, id, end } = await hold(t, 'service.issueApprovalChallenge');
    world.advance(end - world.clock.now() + 1);
    let locked = false;
    world.on('journal.withLock', run => { locked = true; return run(); });
    if (missing === 'locked recheck') world.on('readers.history', run => locked ? run().filter(row => row.type !== 'commitment_recheck_refused') : run());
    if (missing === 'journal read') world.on('journal.read', () => { throw new Error('unreadable'); });
    if (missing === 'payment evidence') world.on('readers.operation', run => {
      const current = run();
      return { ...current, state: { ...current.state, protocol: { ...current.state.protocol, payment: { txHash: 'a'.repeat(64) } } } };
    });
    const refused = await world.buy('second-report', { newPurchase: true });
    for (const port of ['readers.history', 'journal.withLock', 'journal.read', 'readers.operation']) world.on(port);
    assert.equal(toolRefusal(refused.error).blockingPurchaseId, id);
    assert.equal(world.readers.operation(id).status, 'awaiting_approval');
    await counts(world, id, 0);
  });
}

test('a repeated Listing keeps the approval hold on the saved view up to the deadline', async t => {
  const { world, id, end } = await hold(t, 'service.issueApprovalChallenge');
  world.on('service.prepare', run => {
    world.advance(end - world.clock.now() + 1);
    return run();
  });
  const result = await world.buy();
  assert.equal(result.value?.status, 'awaiting_approval');
  assert.equal(result.value.labels.status, 'The recorded order is on hold.');
  assert.equal(world.count('service.prepare'), 0);
  await counts(world, id, 0);
  world.advance(end - world.clock.now() + 1);
  world.on('service.prepare');
  assert.equal((await world.buy()).value?.status, 'order_recorded_never_paid');
  await counts(world, id, 1);
});
