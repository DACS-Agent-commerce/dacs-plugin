import assert from 'node:assert/strict';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createAnchoredTemplate, LISTING_ID, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const order = { operationId: 'pur_0000000000000001', listingId: LISTING_ID, version: 1, payment: 'unknown' };
const changed = () => { throw new OperationError('open_paid_order', 'open_paid_order', { openPaidOrders: [order] }); };
let template;

for (const [when, decision] of [['challenge', 'approve'], ['handoff', 'approve'], ['handoff', 'expire'], ['handoff', 'deny'], ['handoff', 'pending']]) {
  test(`Review at the ${when} with one saved Pay approval and a temporary Listing error: ${decision}`, async t => {
    const accepted = [], reviews = [], early = when === 'challenge', paying = decision === 'approve';
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
      serviceMethods: { acknowledgePaidOrders({ operationId, operationIds }) { accepted.push([operationId, operationIds]); } },
      answer(page, current) {
        if (!page.html.includes(order.operationId)) return 'approve';
        reviews.push(page);
        if (decision === 'expire') current.advance(page.expiresAt - current.clock.now());
        return ['deny', 'pending'].includes(decision) ? 'deny' : 'approve';
      },
    });
    const { id, operation } = anchored, before = await world.saved(id);
    const resume = () => world.buyer.resume({ purchaseId: id });
    const proof = () => world.argsOf('wallet.request').filter(([r]) => r.method === 'sign').length;
    const counts = () => [world.count('service.approve'), proof(), world.effects().signatures, world.node.broadcasts,
      world.count('guard.claimPreparedWrite'), world.count('service.reportWalletResult'), world.count('service.cancel')];
    let reads = 0;
    issuance.read = () => snapshot(operation, ++reads === 1 && decision === 'pending' ? 'unknown' : 'never-issued');
    world.on(early ? 'service.issueApprovalChallenge' : 'service.prepareHandoff', run => accepted.length ? run() : changed());
    // The client saves the proof, then needs another Listing read to hand out the payment.
    world.on('service.approve', async run => {
      world.verifierState.override = () => { throw new OperationError('rpc_unavailable', 'rpc_unavailable'); };
      try { return await run(); } finally { world.verifierState.override = null; }
    });
    const first = await world.pay(anchored), saved = await world.saved(id);
    assert.deepEqual([first.code, first.value?.outcome.code, world.readers.operation(id).status], [null, 'rpc_unavailable', 'approved']);
    assert.equal(saved.approval2.closed, false);
    assert.deepEqual(saved.debits, before.debits);
    assert.deepEqual(counts(), [1, 1, 0, 0, 0, 0, 0]);
    assert.deepEqual(accepted, early ? [[id, [order.operationId]]] : []);
    let view = await resume();
    assert.equal(reviews.length, 1);
    assert.ok(reviews[0].html.includes('Payment not known'));
    assert.deepEqual(accepted, paying ? [[id, [order.operationId]]] : []);
    if (decision === 'pending') {
      assert.equal(view.outcome.class, 'unknown');
      assert.equal(view.message, 'This call paid nothing. The purchase could not be ended yet. To try again, call dacs_buy with this purchase ID.');
      assert.deepEqual([reads, counts(), (await world.saved(id)).debits], [1, [1, 1, 0, 0, 0, 0, 0], before.debits]);
      view = await resume();
    }
    const after = await world.saved(id);
    assert.equal(view.status, paying ? 'settled_verified' : 'order_recorded_never_paid');
    assert.deepEqual(after.held, paying ? ['anchor'] : ['anchor', 'payment']);
    assert.equal(after.entry.payment, paying ? 'done' : 'failed');
    assert.equal(after.approval2.closed, true);
    assert.equal(after.approval2.binding, saved.approval2.binding);
    assert.equal(after.debits.length, 2);
    assert.deepEqual(after.debits.find(r => r.stage === 'anchor'), before.debits.find(r => r.stage === 'anchor'));
    if (paying) assert.equal(after.debits.find(r => r.stage === 'payment').settlements.length, 1);
    else assert.deepEqual(after.debits, before.debits);
    await resume();
    assert.deepEqual((await world.saved(id)).debits, after.debits);
    assert.deepEqual(counts(), paying ? [1, 1, 1, 1, 1, 1, 0] : [1, 1, 0, 0, 0, 0, 1]);
    assert.equal(reads, paying ? 0 : decision === 'pending' ? 2 : 1);
    assert.equal(world.count('service.prepareHandoff'), !early && paying ? 2 : 1);
    assert.equal(world.count('guard.recordApproval2'), 1);
    assert.deepEqual(world.pages.filter(p => !reviews.includes(p)).map(p => p.kind), paying ? ['pay-approval', 'payment'] : ['pay-approval']);
    assert.equal(reviews.length, 1);
  });
}

test('A changing list at the payment handoff gives the fixed review limit with the ending', async t => {
  let reviews = 0;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
    serviceMethods: { acknowledgePaidOrders() { reviews++; } },
  });
  const { id, operation } = anchored;
  issuance.read = () => snapshot(operation);
  world.on('service.approve', () => {
    if (reviews > 3) throw new Error('request limit');
    changed();
  });
  const { value } = await world.pay(anchored);
  const { sayStart } = await import('../../src/outcomes.mjs');
  const view = await sayStart(value, async () => ({ operation: world.readers.operation(id), history: world.readers.history(id), snapshot: await world.journal.read() }));
  assert.deepEqual([reviews, world.count('service.approve'), world.count('wallet.request'), world.node.broadcasts], [3, 4, 1, 0]);
  assert.match(view.message, /^Open orders changed too many times to continue this purchase\. The order/);
  assert.equal(view.status, 'order_recorded_never_paid');
  assert.equal(world.count('service.cancel'), 1);
});
