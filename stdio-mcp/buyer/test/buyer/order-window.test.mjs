// The same client history records the order check and the time left for payment.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate } from '../helpers/pay-world.mjs';

const SHORT = 'payment_time_too_short', CHECK = 'commitment_recheck_refused';
let template;
const open = async t => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
const remaining = (world, anchored, minutes) =>
  world.advance(anchored.operation.state.protocol.sessionDelegation.payload.expiresAt - minutes * 60_000 - world.clock.now());

async function check(world, id, debits, proofs, cancels, status) {
  const { signatures, confirms, broadcasts, messages } = world.effects(), saved = await world.saved(id);
  assert.deepEqual([messages, signatures, confirms, broadcasts, world.count('service.cancel')], [proofs, 0, 0, 0, cancels]);
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.history(id).includes('payment_handoff')], [0, false]);
  assert.deepEqual([world.readers.operation(id).status, saved.entry.payment], [status, status === 'cancelled' ? 'failed' : 'approved']);
  assert.deepEqual(saved.held, ['anchor', 'payment']);
  assert.deepEqual(saved.debits, debits);
}

async function repeat(t, world, id, debits, proofs, cancels, status, code) {
  await check(world, id, debits, proofs, cancels, status);
  const read = async buyer => {
    const view = await buyer.buyer.resume({ purchaseId: id });
    assert.equal(view.outcome.code, code);
    if (!cancels) assert.equal(view.outcome.class, 'unknown');
    await check(buyer, id, debits, buyer === world ? proofs : 0, buyer === world ? cancels : 0, status);
  };
  await read(world);
  await world.close();
  const restarted = await createPayWorld(t, { home: world.home, startAt: world.clock.now() + 2000, allowAnchorHold: true });
  await read(restarted);
  assert.equal(restarted.pages.length, 0);
}

for (const reason of ['commitment_unverified', 'agreement_unverified']) {
  test(`a saved ${reason} before the first payment question holds across a shorter window`, async t => {
    const { world, anchored } = await open(t), { id } = anchored, { debits } = await world.saved(id);
    world.ops.record(id, CHECK, { stage: 'pre-approval', reason });
    remaining(world, anchored, 6);
    world.ops.record(id, CHECK, { stage: 'pre-approval', reason: SHORT });
    await repeat(t, world, id, debits, 0, 0, 'awaiting_approval', reason);
    assert.equal(world.pages.length, 0);
  });

  test(`a saved ${reason} after the receipt time check holds before the first payment question`, async t => {
    const { world, anchored } = await open(t), { id } = anchored, { debits } = await world.saved(id);
    remaining(world, anchored, 6);
    world.on('protocol.assertSellerReceiptReservation', run => {
      try { return run(); } finally { world.ops.record(id, CHECK, { stage: 'pre-approval', reason }); }
    });
    const { value } = await world.pay(anchored);
    assert.deepEqual([value?.outcome.class, value?.outcome.code], ['unknown', reason]);
    assert.equal(world.pages.length, 0);
    await repeat(t, world, id, debits, 0, 0, 'awaiting_approval', reason);
  });

  for (const [stage, service, status, proofs] of [
    ['pre-approval', 'service.issueApprovalChallenge', 'awaiting_approval', 0],
    ['handoff', 'service.approve', 'approved', 1],
  ]) {
    for (const orderFirst of [true, false]) {
      test(`${stage} holds an open order with ${reason} ${orderFirst ? 'before' : 'after'} the client time check`, async t => {
        const { world, anchored } = await open(t), { id } = anchored, { debits } = await world.saved(id);
        remaining(world, anchored, 8);
        const hold = () => world.ops.record(id, CHECK, { stage, reason });
        world.on(service, async run => {
          if (orderFirst) hold();
          remaining(world, anchored, 6.9);
          try { return await run(); } finally { if (!orderFirst) hold(); }
        });
        const { value, error } = await world.pay(anchored);
        const checks = world.readers.history(id).filter(row => row.type === CHECK).map(row => row.data);
        const pair = [{ stage, reason }, { stage, reason: SHORT }];
        assert.deepEqual(checks, orderFirst ? pair : pair.reverse());
        assert.deepEqual([value?.outcome.class, value?.outcome.code], ['unknown', reason], error?.stack);
        await repeat(t, world, id, debits, proofs, 0, status, reason);
      });
    }
  }
}

for (const [stage, service, proofs] of [['pre-approval', 'service.issueApprovalChallenge', 0], ['handoff', 'service.approve', 1]]) {
  test(`the saved unpaid ending at ${stage} remains saved but a later order check prevents proof`, async t => {
    const { world, anchored } = await open(t), { id } = anchored, { debits } = await world.saved(id);
    remaining(world, anchored, 8);
    world.on(service, run => { remaining(world, anchored, 6.9); return run(); });
    const { value } = await world.pay(anchored);
    assert.deepEqual([value.outcome.code, value.outcome.cause], ['order_recorded_never_paid', 'approval_expired']);
    assert.deepEqual(world.readers.history(id).findLast(row => row.type === CHECK).data, { stage, reason: SHORT });
    assert.equal((await world.buyer.resume({ purchaseId: id })).outcome.code, 'order_recorded_never_paid');
    world.ops.record(id, CHECK, { stage, reason: 'agreement_unverified' });
    await repeat(t, world, id, debits, proofs, 1, 'cancelled', 'purchase_release_unproven');
  });
}

test('the receipt time check requires complete history before cancellation', async t => {
  const { world, anchored } = await open(t), { id } = anchored, { debits } = await world.saved(id);
  remaining(world, anchored, 6);
  world.ops.record(id, CHECK, { stage: 'pre-approval', reason: 'agreement_unverified' });
  world.ops.record(id, CHECK, { stage: 'pre-approval', reason: SHORT });
  world.on('readers.history', run => run().filter(row => row.data?.reason !== 'agreement_unverified'));
  const { value } = await world.pay(anchored);
  assert.equal(value?.outcome.class, 'unknown');
  assert.equal(world.pages.length, 0);
  await check(world, id, debits, 0, 0, 'awaiting_approval');
});
