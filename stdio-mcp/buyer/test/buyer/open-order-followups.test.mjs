import assert from 'node:assert/strict';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createAnchoredTemplate, createPayWorld, LISTING_ID, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { HEIGHT_REFUSED_TEXT, KEPT, plainRefusal, sayStart, UNSIGNED_PAYMENT_TEXT } = await import('../../src/outcomes.mjs');
const order = { operationId: 'pur_0000000000000001', listingId: LISTING_ID, version: 1, payment: 'unknown' };
const changed = (extra = {}) => { throw new OperationError('open_paid_order', 'open_paid_order', { openPaidOrders: [order], ...extra }); };
const unmatchedText = plainRefusal('purchase_held_unmatched');
const limitText = plainRefusal('open_paid_order');
const readContext = (world, id) => async () => ({
  operation: world.readers.operation(id),
  history: world.readers.history(id),
  snapshot: await world.journal.read(),
});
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

test('Bound decision refusal for purchase_charge_cap preserves the unmatched record message', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id, operation } = anchored;
  let unmatched = false;
  issuance.read = () => snapshot(operation);
  world.on('reconciliation.heldStep', (run, target) => target === id && unmatched ? 'unmatched-reservation' : run());
  world.on('wallet.authorizePaidWrite', () => {
    unmatched = true;
    throw new OperationError('purchase_charge_cap', 'purchase_charge_cap');
  });
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'purchase_held_unmatched');
  assert.equal(value.message, unmatchedText);
  assert.equal(value.outcome.cause, undefined);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Bound decision refusal for paid_approval_stale preserves the unmatched record message', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id, operation } = anchored;
  let unmatched = false;
  issuance.read = () => snapshot(operation);
  world.on('reconciliation.heldStep', (run, target) => target === id && unmatched ? 'unmatched-reservation' : run());
  world.on('wallet.preparePaidWrite', () => {
    unmatched = true;
    throw new OperationError('paid_approval_stale', 'paid_approval_stale');
  });
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'purchase_held_unmatched');
  assert.equal(value.message, unmatchedText);
  assert.equal(value.outcome.cause, undefined);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Bound decision refusal for approval_declined after payment handoff preserves the unmatched record message', async t => {
  let moving = true, unmatched = false;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
    answer(page) {
      if (page.kind === 'payment' && page.number === 2) {
        moving = false;
        unmatched = true;
        return 'deny';
      }
      return 'approve';
    },
  });
  const { id, operation } = anchored;
  issuance.read = () => snapshot(operation);
  world.on('reconciliation.heldStep', (run, target) => target === id && unmatched ? 'unmatched-reservation' : run());
  // A new quote changes the preview the buyer must approve, even when the height can be renewed.
  world.on('wallet.authorizePaidWrite', run => {
    if (moving) { world.node.height++; world.node.networkFee++; }
    return run();
  });
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'purchase_held_unmatched');
  assert.equal(value.message, unmatchedText);
  assert.equal(value.outcome.cause, undefined);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('A payment that turns out during cancellation check does not keep the refusal reason', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id, operation } = anchored;
  let issued = false, flipped = false;
  issuance.read = () => {
    if (!flipped) {
      flipped = true;
      issued = true;
    }
    return snapshot(operation);
  };
  world.on('journal.approvalView', run => {
    const view = structuredClone(run());
    if (issued && view.useIntents[id]?.['2:payment']) {
      view.useIntents[id]['2:payment'] = { ...view.useIntents[id]['2:payment'], writeState: 'issued' };
    }
    return view;
  });
  world.on('wallet.authorizePaidWrite', () => {
    throw new OperationError('purchase_charge_cap', 'purchase_charge_cap');
  });
  const first = await world.pay(anchored);
  assert.equal(flipped, true);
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

test('Open order review limit keeps the unmatched record message when records stop matching during cancellation check', async t => {
  let unmatched = false;
  const { world, anchored, id, operation } = await orderLimitWorld(t);
  world.on('reconciliation.heldStep', (run, target) => target === id && unmatched ? 'unmatched-reservation' : run());
  issuance.read = () => {
    unmatched = true;
    return snapshot(operation);
  };
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'purchase_held_unmatched');
  assert.equal(value.message, unmatchedText);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Open order review limit does not apply the limit sentence when payment turns out during cancellation check', async t => {
  let issued = false;
  const { world, anchored, id, operation } = await orderLimitWorld(t);
  world.on('journal.approvalView', run => {
    const view = structuredClone(run());
    if (issued) {
      view.useIntents[id] ??= {};
      view.useIntents[id]['2:payment'] = { ...view.useIntents[id]['2:payment'], writeState: 'issued' };
    }
    return view;
  });
  issuance.read = () => {
    issued = true;
    return snapshot(operation);
  };
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.code, 'purchase_release_unproven');
  assert.equal(value.message, null);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Open order review limit does not apply the limit sentence when payment turns out during reconciliation', async t => {
  let issued = false, handoff = false, reconciled = false;
  const { world, anchored, id } = await orderLimitWorld(t, () => {
    handoff = true;
  });
  world.on('readers.operation', run => {
    const op = run();
    if (handoff && op.id === id && op.status === 'awaiting_approval') {
      return { ...op, status: 'payment_handoff' };
    }
    return op;
  });
  world.on('readers.history', run => {
    const list = run();
    return handoff && Array.isArray(list) ? [...list, { seq: list.length + 1, type: 'payment_handoff', data: {} }] : list;
  });
  world.on('journal.approvalView', run => {
    const view = structuredClone(run());
    if (issued) {
      view.useIntents[id] ??= {};
      view.useIntents[id]['2:payment'] = { ...view.useIntents[id]['2:payment'], writeState: 'issued' };
    }
    return view;
  });
  world.on('service.cancel', async run => {
    handoff = false;
    return run();
  });
  world.on('reconciliation.run', async run => {
    reconciled = true;
    issued = true;
    return run();
  });
  const { value } = await world.pay(anchored);
  assert.equal(reconciled, true);
  assert.equal(value.status, 'order_recorded_never_paid');
  assert.equal(value.message, UNSIGNED_PAYMENT_TEXT);
  assert.notEqual(value.message, limitText);
  assert.equal(world.node.broadcasts, 0);

  const saved = await readContext(world, id)(), useIntents = structuredClone(saved.snapshot.useIntents);
  useIntents[id]['2:payment'] = { ...useIntents[id]['2:payment'], writeState: 'issued' };
  const shown = await sayStart(value, () => ({ ...saved, snapshot: { ...saved.snapshot, useIntents } }));
  assert.deepEqual([shown.outcome.class, shown.outcome.code, shown.message], ['unknown', 'purchase_release_unproven', 'The payment status is unknown. All reserved amounts stay held.']);
});

test('Open order review limit does not apply the limit sentence for a seller answer', async t => {
  let reviews = 0;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
    serviceMethods: { acknowledgePaidOrders() { reviews++; } },
  });
  const { id, operation } = anchored;
  issuance.read = () => snapshot(operation);
  world.on('service.approve', () => {
    if (reviews < 3) changed();
    changed({ status: 409 });
  });
  const { value } = await world.pay(anchored);
  assert.equal(value.status, 'order_recorded_never_paid');
  assert.equal(value.outcome.code, 'order_recorded_never_paid');
  assert.equal(value.outcome.cause, 'buyer_operation_refused');
  assert.notEqual(value.message, limitText);
  assert.equal(value.message.startsWith(`The order for purchase ${id} was recorded but never paid.`), true);
  const shown = await sayStart(value, readContext(world, id));
  assert.equal(shown.message.includes(limitText), false);
  assert.equal(world.node.broadcasts, 0);
});

test('Open order review limit does not apply the limit sentence when status turns settled after closing', async t => {
  let closed = false;
  const { world, anchored, id } = await orderLimitWorld(t);
  world.on('guard.closeBinding', async run => {
    const result = await run();
    closed = true;
    return result;
  });
  world.on('readers.operation', run => {
    const op = run();
    if (closed && op.id === id && op.status === 'cancelled') {
      return { ...op, status: 'settled_verified', state: { ...op.state, protocol: { ...op.state.protocol, stage: 'completed' } } };
    }
    return op;
  });
  const { value } = await world.pay(anchored);
  assert.equal(closed, true);
  assert.equal(value.status, 'settled_verified');
  assert.equal(value.message, null);
  assert.notEqual(value.message, limitText);
  assert.equal(world.node.broadcasts, 0);
});

test('Recorded ending after declined payment states the unsigned payment once', async t => {
  let moving = true;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
    answer(page) {
      if (page.kind === 'payment' && page.number === 2) {
        moving = false;
        return 'deny';
      }
      return 'approve';
    },
  });
  const { id, operation } = anchored;
  issuance.read = () => snapshot(operation);
  // A new quote changes the preview the buyer must approve, even when the height can be renewed.
  world.on('wallet.authorizePaidWrite', run => {
    if (moving) { world.node.height++; world.node.networkFee++; }
    return run();
  });
  const { value } = await world.pay(anchored);
  assert.equal(value.status, 'order_recorded_never_paid');
  assert.equal(value.outcome.cause, 'approval_declined');
  assert.equal(value.message, UNSIGNED_PAYMENT_TEXT);

  const shown = await sayStart(value, readContext(world, id));
  assert.equal(shown.message.includes('The payment was not signed or sent.'), false);
  assert.equal(shown.message.split('No payment was signed or sent.').length - 1, 1);

  const withKept = await sayStart({ ...value, message: `${UNSIGNED_PAYMENT_TEXT} ${KEPT}` }, readContext(world, id));
  assert.equal(withKept.message.includes('The payment was not signed or sent.'), false);
  assert.equal(withKept.message.split('No payment was signed or sent.').length - 1, 1);

  const pending = await sayStart(
    { ...value, status: 'payment_handoff', outcome: { class: 'unknown', code: 'purchase_release_unproven', retry: 'none', transportInvoked: null } },
    readContext(world, id),
  );
  assert.equal(pending.message.split('The payment was not signed or sent.').length - 1, 1);
  assert.equal(pending.message.includes('No payment was signed or sent.'), false);

  const pendingKept = await sayStart(
    { ...value, status: 'payment_handoff', message: `${UNSIGNED_PAYMENT_TEXT} ${KEPT}`, outcome: { class: 'unknown', code: 'purchase_release_unproven', retry: 'none', transportInvoked: null } },
    readContext(world, id),
  );
  assert.equal(pendingKept.message, pending.message);
});

for (const reason of ['paid_approval_stale', 'purchase_charge_cap']) {
  test(`A payment refused for ${reason} after another transaction settled it keeps the settled view`, async t => {
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t))), { id, operation } = anchored;
    let settled = false;
    issuance.read = () => snapshot(operation);
    world.on('wallet.preparePaidWrite', () => { settled = true; throw new OperationError(reason, reason); });
    world.on('readers.operation', run => {
      const op = run();
      return settled && op.id === id ? { ...op, status: 'settled_verified', state: { ...op.state, protocol: { ...op.state.protocol, stage: 'completed' } } } : op;
    });
    const { value } = await world.pay(anchored);
    assert.deepEqual([value.status, value.message, value.outcome.cause], ['settled_verified', null, undefined]);
    assert.deepEqual([world.count('service.cancel'), world.node.broadcasts], [0, 0]);
  });
}

test('A payment claim withdrawn after the client issued its guard ends once by the cancel of the client, and only the payment amount is freed', async t => {
  // The wallet took back each claim before its key was used. The client then reads the chain and its own journal before it cancels.
  let heights = 0;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t))), { id, operation } = anchored;
  issuance.read = () => snapshot(operation);
  world.on('wallet.request', (run, request) => {
    if (request.method !== 'sendTransaction') return run();
    heights++;
    world.rawGuard.finalCheck({ phase: 'sign' });
    throw new OperationError('paid_approval_height', 'paid_approval_height');
  });
  const { value } = await world.pay(anchored), saved = await world.saved(id);
  assert.equal(heights, 3);
  assert.equal(world.count('guard.withdrawPreparedWrite'), 3);
  assert.deepEqual([value.outcome.class, value.outcome.code, value.outcome.cause, world.readers.operation(id).status], ['readback-only', 'cancelled', 'paid_approval_height', 'cancelled']);
  assert.deepEqual([saved.held, world.count('service.cancel'), world.node.broadcasts, world.effects().signatures], [['anchor'], 1, 0, 0]);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.slots['2:payment'].closed], ['failed', 'approved', true]);
  const [checked, cancelled] = world.readers.history(id).slice(-2);
  assert.deepEqual([checked.type, cancelled.type, cancelled.data.txHash, cancelled.data.nonceFence], ['payment_close_checked', 'cancelled', undefined, checked.data.nonceFence]);
  const shown = await sayStart(value, readContext(world, id));
  assert.equal(shown.message, HEIGHT_REFUSED_TEXT);
});

test('Start submit attaches a refusal code when the prepared write is claimed before review', async t => {
  const world = await createPayWorld(t, { serviceMethods: { acknowledgePaidOrders() {} } });
  world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: [] }));
  let claimBefore = 0, retainedBefore = 0, triggered = false;
  world.on('bridgeWallet.request', run => {
    if (!triggered) {
      triggered = true;
      claimBefore = world.count('guard.claimPreparedWrite');
      retainedBefore = world.count('guard.retained');
      return Promise.reject(new Error('abort-submit'));
    }
    return run();
  });
  world.on('service.agreementSubmit', async run => {
    if (!world.pages.some(p => p.kind === 'anchor')) return run();
    try {
      const result = await run();
      if (triggered) changed();
      return result;
    } catch (error) {
      if (triggered) changed();
      throw error;
    }
  });
  const res = await world.buy();
  assert.equal(triggered, true);
  assert.ok(claimBefore >= 1);
  assert.equal(world.count('guard.retained'), retainedBefore);
  assert.equal(res.value?.outcome.class, 'unknown');
  assert.equal(res.value?.outcome.code, 'approval_write_spent');
  assert.equal(world.pages.filter(p => p.html.includes('Open orders changed')).length, 0);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});
