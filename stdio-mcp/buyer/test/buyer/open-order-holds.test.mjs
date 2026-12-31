import assert from 'node:assert/strict';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createAnchoredTemplate, LISTING_ID, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { plainRefusal, sayStart } = await import('../../src/outcomes.mjs');
const order = { operationId: 'pur_0000000000000001', listingId: LISTING_ID, version: 1, payment: 'unknown' };
const changed = () => { throw new OperationError('open_paid_order', 'open_paid_order', { openPaidOrders: [order] }); };
const pendingText = 'This call paid nothing. The purchase could not be ended yet. To try again, call dacs_buy with this purchase ID.';
const stoppedPendingText = `Purchases are stopped. ${pendingText}`;
const unmatchedText = plainRefusal('purchase_held_unmatched');
let template;

async function orderLimitWorld(t, beforeThrow) {
  let reviews = 0;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
    serviceMethods: { acknowledgePaidOrders() { reviews++; } },
  });
  const { id, operation } = anchored;
  issuance.read = () => snapshot(operation);
  world.on('service.approve', () => {
    if (reviews < 3) changed();
    beforeThrow?.({ world, id, operation });
    changed();
  });
  return { world, anchored, id, operation };
}

test('Open order review limit preserves the unmatched record message', async t => {
  const { world, anchored } = await orderLimitWorld(t, ({ world: current, id }) => {
    current.on('reconciliation.heldStep', (run, target) => target === id ? 'unmatched-reservation' : run());
  });
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'purchase_held_unmatched');
  assert.equal(value.message, unmatchedText);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Open order review limit preserves a stop started during cancellation check', async t => {
  const { world, anchored, id, operation } = await orderLimitWorld(t);
  issuance.read = () => { world.stop('stop'); return snapshot(operation); };
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'writes_stopped');
  assert.equal(value.message, null);
  const shown = await sayStart(value, async () => ({ operation: world.readers.operation(id), history: world.readers.history(id), snapshot: await world.journal.read() }));
  assert.equal(shown.message, stoppedPendingText);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Open order review limit preserves an unproven release message', async t => {
  const { world, anchored, id, operation } = await orderLimitWorld(t);
  issuance.read = () => snapshot(operation, 'unknown');
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'purchase_release_unproven');
  assert.equal(value.message, null);
  const shown = await sayStart(value, async () => ({ operation: world.readers.operation(id), history: world.readers.history(id), snapshot: await world.journal.read() }));
  assert.equal(shown.message, pendingText);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Open order review limit leaves a payment that is out without the limit sentence', async t => {
  const { world, anchored } = await orderLimitWorld(t, ({ world: current, id }) => {
    current.on('journal.approvalView', run => {
      const view = structuredClone(run());
      view.useIntents[id]['2:payment'] = { writeState: 'issued' };
      return view;
    });
  });
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'open_paid_order');
  assert.equal(value.message, null);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Open order review limit leaves a finished purchase without the limit sentence', async t => {
  const { world, anchored } = await orderLimitWorld(t, ({ world: current, id }) => {
    current.on('readers.operation', run => {
      const op = run();
      return op.id === id ? { ...op, status: 'settled_verified', state: { ...op.state, protocol: { ...op.state.protocol, stage: 'completed' } } } : op;
    });
    current.on('journal.approvalView', run => {
      const view = structuredClone(run());
      for (const record of Object.values(view.approvals[id] ?? {})) record.closed = true;
      return view;
    });
    current.on('journal.liveView', run => {
      const live = structuredClone(run());
      live.entries[id] = { ...live.entries[id], payment: 'done' };
      return live;
    });
  });
  const { value } = await world.pay(anchored);
  assert.equal(value.status, 'settled_verified');
  assert.equal(value.message, null);
  assert.equal(world.count('service.cancel'), 0);
});

test('A stop during a recorded payment end keeps the stop code and message until continuation', async t => {
  let moving = true, reads = 0;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
    answer(page) {
      if (page.kind === 'payment' && page.number === 2) { moving = false; return 'deny'; }
      return 'approve';
    },
  });
  const { id, operation } = anchored;
  // A new quote changes the preview the buyer must approve, even when the height can be renewed.
  world.on('wallet.authorizePaidWrite', run => {
    if (moving) { world.node.height++; world.node.networkFee++; }
    return run();
  });
  issuance.read = () => {
    if (++reads === 1) world.stop('stop');
    return snapshot(operation);
  };
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'writes_stopped');
  assert.equal(value.message, null);
  const shown = await sayStart(value, async () => ({ operation: world.readers.operation(id), history: world.readers.history(id), snapshot: await world.journal.read() }));
  assert.equal(shown.message, stoppedPendingText);
  assert.deepEqual([reads, world.count('service.cancel'), world.count('guard.claimPreparedWrite'), world.node.broadcasts], [1, 0, 0, 0]);

  world.stop(null);
  const after = await world.buyer.resume({ purchaseId: id });
  assert.equal(after.status, 'order_recorded_never_paid');
  assert.equal(after.outcome.cause, 'approval_declined');
  assert.deepEqual([reads, world.count('service.cancel'), world.count('guard.claimPreparedWrite'), world.node.broadcasts], [2, 1, 0, 0]);
});

test('A refusal reason is not remembered for a payment that is out', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id, operation } = anchored;
  let issued = false;
  issuance.read = () => snapshot(operation);
  world.on('journal.approvalView', run => {
    const view = structuredClone(run());
    if (issued && view.useIntents[id]?.['2:payment']) view.useIntents[id]['2:payment'] = { ...view.useIntents[id]['2:payment'], writeState: 'issued' };
    return view;
  });
  world.on('wallet.authorizePaidWrite', () => {
    issued = true;
    throw new OperationError('purchase_charge_cap', 'purchase_charge_cap');
  });
  const first = await world.pay(anchored);
  assert.equal(first.value?.outcome.code, 'purchase_release_unproven');
  assert.equal(first.value?.outcome.cause, undefined);
  assert.equal(first.value?.message, null);
  assert.equal(world.count('service.cancel'), 0);

  issued = false;
  world.on('wallet.authorizePaidWrite');
  const resumed = await world.buyer.resume({ purchaseId: id });
  assert.equal(resumed.status, 'settled_verified');
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 1);
});
