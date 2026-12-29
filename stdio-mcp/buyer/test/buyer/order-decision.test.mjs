import assert from 'node:assert/strict';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createAnchoredTemplate, createPayWorld, LISTING_ID, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const order = n => ({ operationId: 'pur_' + String(n).padStart(16, '0'), listingId: LISTING_ID, version: 1, payment: 'paid' });

for (const resumed of [false, true]) for (const decision of ['deny', 'expire']) {
  test(`A ${resumed ? 'resumed' : 'fresh'} Start ends on a changed list decision of ${decision}`, async t => {
    let saved = 0, reviews = 0;
    const world = await createPayWorld(t, {
      serviceMethods: { acknowledgePaidOrders() { saved++; } },
      answer(page, current) {
        if (!page.html.includes('Open orders changed') || ++reviews === 1) return 'approve';
        if (decision === 'expire') current.advance(page.expiresAt - current.clock.now());
        return 'deny';
      },
    });
    world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: [] }));
    world.on('readers.history', run => {
      const history = run();
      return saved ? [...history, { seq: history.length + 1, type: 'orders_acknowledged', data: {} }] : history;
    });
    const stage = 'agreementPlan';
    if (resumed) {
      world.on('service.' + stage, () => { world.stop('stop'); throw new OperationError('writes_stopped', 'writes_stopped'); });
      await world.buy();
      assert.equal(world.newest().status, 'agreement_pending');
      world.stop(null);
    }
    world.on('service.' + stage, () => { throw new OperationError('open_paid_order', 'open_paid_order', { openPaidOrders: [order(saved + 1)] }); });
    if (resumed) {
      const { id } = world.newest();
      await world.payDriverPorts.resumeStartStage({ purchaseId: id, operationId: id, stage, approval: 1 });
    } else await world.buy();
    const { id, status } = world.newest();
    assert.deepEqual([reviews, saved, world.node.broadcasts], [2, 1, 0]);
    assert.deepEqual([world.count('service.cancel'), status], [1, decision === 'deny' ? 'cancelled' : 'expired']);
    assert.deepEqual((await world.saved(id)).held, []);
  });
}

test('Declining a renewed payment preview carries through a pending cancellation', async t => {
  let moving = true;
  const { world, anchored } = await openFromTemplate(t, await createAnchoredTemplate(t), {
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
  issuance.read = () => snapshot(operation, 'unknown');
  await world.pay(anchored);
  const before = await world.saved(id);
  assert.equal(moving, false);
  assert.equal(before.slots['2:payment'].writeState, 'approved');
  assert.equal((await world.buyer.resume({ purchaseId: id })).outcome.class, 'unknown');
  assert.deepEqual((await world.saved(id)).debits, before.debits);
  issuance.read = () => snapshot(operation);
  assert.equal((await world.buyer.resume({ purchaseId: id })).status, 'order_recorded_never_paid');
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.node.broadcasts, world.count('service.cancel')], [0, 0, 1]);
  assert.deepEqual((await world.saved(id)).held, ['anchor']);
});
