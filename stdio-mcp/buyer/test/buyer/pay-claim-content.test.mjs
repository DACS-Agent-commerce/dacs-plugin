// The wallet receives a claimed request at a later block, with one payment value changed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

let template;
const changes = {
  amount(node, tx) { tx.amount = tx.data[1].args[1] = String(BigInt(tx.amount) + 1n); },
  payee(node, tx) { tx.to = tx.data[1].args[0] = '0x' + '3'.repeat(64); },
  nonce(node) { node.nonce++; },
  fee(node) { node.networkFee++; },
};
for (const [field, change] of Object.entries(changes)) {
  test(`a new block and a different ${field} at wallet entry leave the claimed payment unsigned`, async t => {
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
      answer: page => page.kind === 'payment' && page.number === 2 ? 'deny' : 'approve',
    });
    const refusals = [];
    world.on('wallet.request', async (run, request, options) => {
      if (request.method !== 'sendTransaction') return run();
      const submitted = structuredClone(request);
      world.node.height++;
      change(world.node, submitted.params[0].content);
      const result = await run(submitted, options);
      refusals.push(result.error?.code);
      return result;
    });
    const { value } = await world.pay(anchored), saved = await world.saved(anchored.id);
    const attempts = ['amount', 'payee'].includes(field) ? 5 : 1;
    assert.deepEqual(refusals, Array(attempts).fill(field === 'nonce' ? 'stale_plan' : 'paid_approval_mismatch'));
    const uncertain = field === 'nonce';
    assert.deepEqual([value.status, value.outcome.class, value.outcome.cause], [
      uncertain ? 'payment_uncertain' : 'cancelled', uncertain ? 'unknown' : 'readback-only', field === 'fee' ? 'approval_declined' : 'buyer_operation_refused',
    ]);
    assert.deepEqual([world.count('service.nativePaymentLane'), world.count('guard.claimPreparedWrite'), world.count('guard.withdrawPreparedWrite')], [1, attempts, attempts]);
    assert.equal(world.pages.filter(page => page.kind === 'payment').length, field === 'fee' ? 2 : 1);
    assert.deepEqual([saved.entry.payment, saved.held], uncertain ? ['approved', ['anchor', 'payment']] : ['failed', ['anchor']]);
    const resumed = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
    assert.equal(resumed.value?.status, value.status);
    assert.deepEqual((await world.saved(anchored.id)).debits, saved.debits);
    assert.deepEqual([world.count('service.cancel'), world.count('guard.claimPreparedWrite'), world.rig.counts().signatures, world.node.broadcasts], [1, attempts, 0, 0]);
  });
}
