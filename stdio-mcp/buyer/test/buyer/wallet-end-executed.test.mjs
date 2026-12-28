import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, DAY } from '../helpers/pay-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const options = { keyless: true, confirmOrderRead: true };
const repeat = (world, purchaseId) => world.buyer.resume({ purchaseId });

async function recorded(t) {
  const world = await createPayWorld(t, options);
  const anchored = await world.startAnchored(), { id, operation } = anchored;
  const signed = world.effects().signatures;
  world.on('wallet.authorizePaidWrite', () => {
    world.on('wallet.preparePaidWrite', () => { throw new OperationError('rpc_unavailable', 'rpc_unavailable'); });
    throw new OperationError('paid_approval_stale', 'paid_approval_stale');
  });
  const first = await world.pay(anchored);
  world.on('wallet.authorizePaidWrite');
  world.on('wallet.preparePaidWrite');
  assert.equal(first.value?.outcome.code, 'rpc_unavailable', first.error?.stack);
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
  const agreement = doubles.agreements.get(operation.terms.protocol.jobId);
  world.on('service.nativePaymentLane', async run => {
    const { hash } = agreement;
    agreement.hash = 'e'.repeat(64);
    try { return await run(); } finally { agreement.hash = hash; }
  });
  const held = await repeat(world, id);
  world.on('service.nativePaymentLane');
  assert.equal(held.outcome.code, 'agreement_unverified');
  const saved = await world.saved(id), anchor = saved.debits.find(row => row.stage === 'anchor');
  assert.deepEqual(saved.held, ['payment']);
  const intent = (await world.journal.read()).settlementIntents.find(row => row.key === anchor.key);
  assert.equal(intent.state, 'done');
  assert.equal(anchor.settlements.length, 1);
  assert.equal(anchor.settlements[0].id, `${id}:anchor:${intent.historySeq}:executed`);
  assert.equal(world.count('service.approve'), 1);
  assert.equal(world.effects().signatures, signed);
  assert.equal(world.node.broadcasts, 1);
  world.advance(Date.parse(operation.expiresAt) - world.clock.now() + 1);
  return { world, id, anchor };
}

for (const timing of ['same day', 'after midnight', 'after restart']) {
  test(`an executed order keeps its charge when the payment ends ${timing}`, async t => {
    let { world, id, anchor } = await recorded(t);
    if (timing === 'after midnight') {
      world.advance(DAY);
      await world.journal.withLock(owner => world.lane.rolloverIfDue(owner, { purchaseId: id, moveId: 'next-day' }));
    }
    if (timing === 'after restart') {
      await world.close();
      world = await createPayWorld(t, { ...options, home: world.home, startAt: world.clock.now() + 100 });
    }
    const before = world.effects();
    for (let turn = 0; turn < 2; turn++) {
      const result = await repeat(world, id);
      assert.equal(result.outcome.code, 'order_recorded_never_paid');
      const saved = await world.saved(id), payment = saved.debits.find(row => row.stage === 'payment');
      assert.deepEqual(saved.debits.find(row => row.stage === 'anchor'), anchor);
      assert.equal(payment.day !== anchor.day, timing === 'after midnight');
      assert.deepEqual(saved.held, []);
      assert.equal(payment.settlements.length, 1);
      assert.ok(Object.values(payment.remaining).every(amount => amount === 0n));
      const charge = Object.values(anchor.remaining).reduce((sum, amount) => sum + amount, 0n);
      assert.equal(world.ledger.spentToday(), timing === 'after midnight' ? 0n : charge);
      assert.equal(world.count('service.cancel'), 1);
      assert.deepEqual(world.effects(), before);
    }
  });
}

test('the wallet requires a single matching executed order with a done intent', async t => {
  const { world, id, anchor } = await recorded(t);
  for (const change of ['missing intent', 'different purchase', 'second settlement', 'partial settlement', 'different retained amount']) {
    let refused;
    world.on('walletEnding.end', async (run, scope, guard) => {
      const view = structuredClone(scope.journal.liveView()), debits = structuredClone(scope.ledger.keyedAll());
      const debit = debits.find(row => row.key === anchor.key), [event] = debit.settlements;
      const intent = view.settlementIntents.find(row => row.key === anchor.key);
      if (change === 'missing intent') view.settlementIntents = [];
      if (change === 'different purchase') event.id = intent.settlementId = `other:anchor:${intent.historySeq}:executed`;
      if (change === 'second settlement') debit.settlements.push(event);
      if (change === 'partial settlement') event.released = false;
      if (change === 'different retained amount') intent.retained.priceOs = '1';
      const journal = { ...scope.journal, liveView: () => view };
      const ledger = { keyedAll: () => debits };
      try { return await run({ ...scope, journal, ledger }, guard); }
      catch (error) { refused = error; throw error; }
    });
    const closes = world.count('guard.closeBinding'), before = world.effects(), result = await repeat(world, id);
    assert.equal(refused?.message, 'wallet_close_unproven', change);
    assert.equal(world.count('guard.closeBinding'), closes, change);
    assert.equal(result.outcome.class, 'unknown');
    assert.deepEqual((await world.saved(id)).held, ['payment']);
    assert.equal(world.count('service.cancel'), 0);
    assert.deepEqual(world.effects(), before);
  }
});
