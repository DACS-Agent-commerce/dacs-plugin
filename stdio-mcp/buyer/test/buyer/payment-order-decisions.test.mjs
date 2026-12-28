import assert from 'node:assert/strict';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError, SellerRefusedError } = await import('@kynesyslabs/dacs-client');
let template;

for (const code of ['approval_declined', 'approval_expired']) for (const seller of [true, false]) {
  test(`Pay handles ${code} from ${seller ? 'the seller' : 'a local decision'} at handoff`, async t => {
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
      serviceMethods: { acknowledgePaidOrders: assert.fail },
    });
    const { id, operation } = anchored;
    issuance.read = () => snapshot(operation);
    // Keep the accepted approval proof while the Listing is unavailable.
    world.on('service.approve', async run => {
      world.verifierState.override = () => { throw new OperationError('rpc_unavailable', 'rpc_unavailable'); };
      try { return await run(); } finally { world.verifierState.override = null; }
    });
    await world.pay(anchored);
    const before = await world.saved(id);
    assert.deepEqual([world.readers.operation(id).status, before.approval2.closed], ['approved', false]);
    world.on('service.prepareHandoff', () => {
      throw seller ? new SellerRefusedError(code, 'seller reply', 409) : new OperationError(code, code);
    });
    const view = await world.buyer.resume({ purchaseId: id }), after = await world.saved(id);
    assert.equal(world.count('service.prepareHandoff'), 1);
    assert.deepEqual([world.count('service.approve'), world.count('wallet.request'), world.node.broadcasts], [1, 1, 0]);
    assert.deepEqual(after.debits, before.debits);
    if (seller) {
      assert.equal(world.count('service.cancel'), 0);
      assert.equal(world.readers.operation(id).status, 'approved');
      assert.deepEqual(after.approval2, before.approval2);
      assert.equal(view.outcome.code, 'buyer_operation_refused');
    } else {
      assert.equal(world.count('service.cancel'), 1);
      assert.equal(view.status, 'order_recorded_never_paid');
      assert.equal(after.approval2.closed, true);
    }
  });
}
