// What a payment that was refused before its claim shows with the installed client, when the saved purchase says more than the refusal.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const client = await import('@kynesyslabs/dacs-client');
const { plainRefusal } = await import('../../src/outcomes.mjs');
const coded = code => new client.OperationError(code, code);
let template;
const open = async (t, options) => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), options);

for (const reason of ['purchase_charge_cap', 'paid_approval_stale', 'approval_declined']) {
  for (const isEnded of [true, false]) {
    test(`a purchase whose records do not match keeps that answer after ${reason}, ${isEnded ? 'ended' : 'still open'}`, async t => {
      assert.equal(typeof client.readPurchaseIssuance, 'function');
      let unmatched = false;
      const { world, anchored } = await open(t), { id } = anchored;
      world.on('reconciliation.heldStep', (run, target) => target === id && unmatched ? 'unmatched-reservation' : run());
      // A mismatch before cancellation prevents the call. For an ended order,
      // make the mismatch visible on the first read after the saved cancellation.
      world.on('wallet.preparePaidWrite', () => { unmatched = !isEnded; throw coded(reason); });
      world.on('service.cancel', async run => {
        if (!isEnded) throw coded('cancel_lost');
        const result = await run();
        unmatched = true;
        return result;
      });
      const { value } = await world.pay(anchored);
      assert.deepEqual([value.outcome.class, value.outcome.code, value.outcome.cause, value.message], ['held', 'purchase_held_unmatched', undefined, plainRefusal('purchase_held_unmatched')]);
      assert.equal(world.readers.operation(id).status, isEnded ? 'cancelled' : 'payment_handoff');
      assert.equal(world.count('service.cancel'), isEnded ? 1 : 0);
      assert.equal(world.node.broadcasts, 0);
    });
  }
}

for (const reason of ['paid_approval_stale', 'approval_declined']) {
  test(`a purchase that is settled when its payment is refused for ${reason} shows only the settled purchase`, async t => {
    let settled = false;
    const { world, anchored } = await open(t), { id } = anchored;
    world.on('wallet.preparePaidWrite', () => { throw coded(reason); });
    world.on('service.cancel', () => { settled = true; throw coded('invalid_state'); });
    world.on('readers.operation', run => {
      const op = run();
      return settled && op.id === id ? { ...op, status: 'settled_verified', state: { ...op.state, protocol: { ...op.state.protocol, stage: 'completed' } } } : op;
    });
    const { value } = await world.pay(anchored);
    assert.equal(settled, true);
    assert.deepEqual([value.status, value.message, value.outcome.cause], ['settled_verified', null, undefined]);
    assert.equal(world.node.broadcasts, 0);
  });
}
