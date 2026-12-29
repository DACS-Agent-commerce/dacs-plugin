import assert from 'node:assert/strict';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const options = { keyless: true, confirmOrderRead: true };

// Let the order read settle first and leave the payment at the wallet recheck.
export async function recordedOrder(t) {
  const world = await createPayWorld(t, options);
  const anchored = await world.startAnchored(), { id, operation } = anchored;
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
  const resume = buyer => buyer.buyer.resume({ purchaseId: id });
  const held = await resume(world);
  world.on('service.nativePaymentLane');
  assert.equal(held.outcome.code, 'agreement_unverified');
  assert.deepEqual((await world.saved(id)).held, ['payment']);
  world.advance(Date.parse(operation.expiresAt) - world.clock.now() + 1);
  const restart = async (before = world) => {
    await before.close();
    return createPayWorld(t, { ...options, home: before.home, startAt: before.clock.now() + 100 });
  };
  return { world, id, restart, resume };
}
