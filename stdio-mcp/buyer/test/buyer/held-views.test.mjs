import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate } from '../helpers/pay-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

const { createColdStatus } = await import('../../src/cold-status.mjs');
const { KEPT } = await import('../../src/outcomes.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');
let template;

for (const event of ['service.issueApprovalChallenge', 'service.approve', 'service.nativePaymentLane']) {
  test(`status and a repeated Listing show the order held at ${event}`, async t => {
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
    const { id: purchaseId, operation } = anchored;
    const agreement = doubles.agreements.get(operation.terms.protocol.jobId);
    world.on(event, async run => {
      const { hash } = agreement;
      agreement.hash = 'e'.repeat(64);
      try { return await run(); } finally { agreement.hash = hash; }
    });
    const first = await world.pay(anchored);
    world.on(event);
    assert.equal(first.value?.outcome.code, 'agreement_unverified');
    const before = world.effects();
    const status = createColdStatus({ keystorePath: world.keystorePath, chainRpcUrl: 'https://example.invalid' }, () => null);
    const unused = () => assert.fail('unexpected request');
    const call = await connectTools(t, createBuyerServer({ directoryClient: { search: unused }, getListing: unused, projectListing: unused, buyer: { ...world.buyer, status } }));
    for (const [tool, input] of [['dacs_purchase_status', { purchaseId }], ['dacs_buy', world.requestOf()]]) {
      const reply = await call(tool, input), view = reply.structuredContent;
      expectResult(reply, view);
      assert.equal(view.purchaseId, purchaseId);
      assert.equal(view.labels.status, 'The recorded order is on hold.');
      assert.equal(view.message, `${first.value.message} ${KEPT}`);
      assert.doesNotMatch(JSON.stringify(reply), /approval link/i);
      if (tool === 'dacs_purchase_status') assert.equal(view.verified, false);
    }
    const blocked = await call('dacs_buy', { ...world.requestOf('second-report'), new_purchase: true });
    expectResult(blocked, blocked.structuredContent, true);
    assert.equal(blocked.structuredContent.blockingPurchaseId, purchaseId);
    assert.ok(blocked.structuredContent.message.includes(purchaseId));
    assert.deepEqual(world.effects(), before);
    assert.equal(world.count('service.cancel'), 0);
    assert.deepEqual((await world.saved(purchaseId)).held, ['anchor', 'payment']);
  });
}

test('a separate purchase stays identifiable by its ID alone', async t => {
  const world = await createPayWorld(t);
  const order = await world.startAnchored(undefined, { newPurchase: true });
  const agreement = doubles.agreements.get(order.operation.terms.protocol.jobId);
  world.on('service.issueApprovalChallenge', async run => {
    const { hash } = agreement;
    agreement.hash = 'e'.repeat(64);
    try { return await run(); } finally { agreement.hash = hash; }
  });
  const before = world.effects();
  const view = (await world.pay(order)).value;
  assert.ok(view.message.includes(order.operation.expiresAt));
  assert.doesNotMatch(view.message, /repeat|new purchase|listing|link/i);
  const repeat = await world.buy();
  assert.equal(repeat.details?.operationId, order.id);
  assert.equal(world.newest().id, order.id);
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts, world.count('service.cancel')], [before.signatures, before.confirms, before.broadcasts, 0]);
  assert.deepEqual((await world.saved(order.id)).held, ['anchor', 'payment']);
});
