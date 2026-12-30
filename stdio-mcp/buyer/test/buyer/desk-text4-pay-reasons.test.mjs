// Seller-marked errors never trigger local retry, rethrow, or cancellation branches in the payment step.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { OperationError, SellerRefusedError } = await import('@kynesyslabs/dacs-client');
const { needsWalletProof } = await import('../../src/wallet-ending.mjs');

let template;
const getTemplate = async t => (template ??= await createAnchoredTemplate(t));

test('a seller error with rpc_unavailable after a saved preview does not stay open for retry', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTemplate(t));
  let calls = 0;
  world.on('wallet.authorizePaidWrite', async () => {
    if (++calls === 1) throw new OperationError('paid_approval_stale', 'stale');
    throw new SellerRefusedError('rpc_unavailable', 'seller text', 409);
  });
  const settled = await world.pay(anchored);
  assert.equal(settled.code, null);
  assert.equal(calls, 2);
  const operation = world.readers.operation(anchored.id), history = world.readers.history(anchored.id);
  assert.equal(operation.status, 'cancelled');
  assert.deepEqual(history.slice(-2).map(row => row.type), ['payment_close_checked', 'cancelled']);
  assert.equal(needsWalletProof(operation, history), false);
  const changed = structuredClone(history);
  changed.at(-2).data.nonceFence++;
  assert.equal(needsWalletProof(operation, changed), true);
  assert.equal(settled.value.outcome.code, 'order_recorded_never_paid');
  assert.equal(settled.value.outcome.cause, 'buyer_operation_refused');
  assert.equal(world.count('guard.claimPreparedWrite'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('a seller error with journal_locked after buyer approval is handled as a view instead of rethrown', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTemplate(t));
  world.on('service.approve', () => {
    throw new SellerRefusedError('journal_locked', 'seller text', 409);
  });
  const settled = await world.pay(anchored);
  assert.equal(settled.code, null);
  assert.equal(settled.value.outcome.code, 'order_recorded_never_paid');
  assert.equal(settled.value.outcome.cause, 'buyer_operation_refused');
  assert.equal(world.node.broadcasts, 0);
});

test('a seller error with payment_terms_cancelled while the approval is kept does not end the open purchase', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTemplate(t));
  let first = true;
  world.on('wallet.authorizePaidWrite', async run => {
    if (first) {
      first = false;
      throw new OperationError('rpc_unavailable', 'local fault');
    }
    return run();
  });
  const held = await world.pay(anchored);
  assert.equal(held.code, null);
  assert.equal(world.readers.operation(anchored.id).status, 'payment_handoff');

  world.on('savedPurchases.getCharge', async () => {
    throw new SellerRefusedError('payment_terms_cancelled', 'seller text', 409);
  });
  const again = await settle(world.buyer.resume({ purchaseId: anchored.id }));
  assert.equal(again.code, null);
  assert.equal(world.readers.operation(anchored.id).status, 'payment_handoff');
  assert.equal(again.value.outcome.code, 'buyer_operation_refused');
  assert.equal(world.node.broadcasts, 0);
});

test('a seller error with journal_locked before buyer approval is returned as a view by resume instead of rethrown', async t => {
  const world = await createPayWorld(t);
  const anchored = await world.startAnchored();
  const broadcastsBefore = world.node.broadcasts;
  world.on('guard.startPaymentClock', () => {
    throw new SellerRefusedError('journal_locked', 'seller text', 409);
  });
  const resumed = await settle(world.buyer.resume({ purchaseId: anchored.id }));
  assert.equal(resumed.code, null);
  assert.equal(resumed.value.outcome.code, 'buyer_operation_refused');
  assert.equal(world.node.broadcasts, broadcastsBefore);
});
