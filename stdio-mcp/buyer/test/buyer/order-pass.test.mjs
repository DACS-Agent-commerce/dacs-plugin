import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, LISTING_ID, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const order = { operationId: 'pur_0000000000000001', listingId: LISTING_ID, version: 1, payment: 'paid' };
let template;

async function review(t, where, during) {
  const paying = where === 'handoff', reviews = [], calls = [], acks = [];
  let active = false;
  const options = {
    serviceMethods: { acknowledgePaidOrders({ operationIds }) { acks.push(operationIds); } },
    answer(page, current) {
      if (page.html.includes(order.operationId)) {
        reviews.push(active);
        during(current, page);
      }
      return 'approve';
    },
  };
  const { world, anchored } = paying ? await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), options)
    : { world: await createPayWorld(t, options) };
  world.on('wallet.runStep', async run => {
    active = true;
    try { return await run(); } finally { active = false; }
  });
  world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: [] }));
  const step = { plan: 'agreementPlan', record: 'agreementSubmit', handoff: 'approve' }[where];
  world.on('service.' + step, (run, args) => {
    if (where === 'record' && !world.pages.some(p => p.kind === 'anchor')) return run();
    calls.push([world.count('wallet.runStep'), args]);
    if (calls.length === 1) throw new OperationError('open_paid_order', 'open_paid_order', { openPaidOrders: [order] });
    return run();
  });
  if (paying) await world.pay(anchored);
  else await world.startAnchored();
  assert.deepEqual(reviews, [false]);
  const signed = world.argsOf('wallet.request').filter(([r]) => r.method === 'sign').map(([r]) => r.params[0]);
  assert.equal(new Set(signed).size, signed.length);
  return { world, calls, acks, signed };
}

for (const where of ['plan', 'record', 'handoff']) {
  for (const delay of [11_000, 240_000]) test(`Review before ${where} takes ${delay} ms outside the wallet pass`, async t => {
    const { world, calls, acks, signed } = await review(t, where, current => current.advance(delay));
    const paying = where === 'handoff';
    assert.equal(signed.length, paying ? 1 : 4);
    if (paying && delay === 240_000) {
      // The final minute of the payment challenge is outside the signing window.
      assert.deepEqual([calls.length, acks, world.node.broadcasts, world.count('guard.claimPreparedWrite')], [1, [], 0, 0]);
      assert.equal(world.newest().status, 'cancelled');
      return;
    }
    assert.deepEqual(acks, [[order.operationId]]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0][1], calls[1][1]);
    assert.ok(calls[1][0] > calls[0][0]);
    assert.deepEqual([world.node.broadcasts, world.rig.counts().signatures, world.count('guard.claimPreparedWrite')], [1, 1, 1]);
    assert.equal(world.newest().status, paying ? 'settled_verified' : 'awaiting_approval');
  });
}

for (const where of ['plan', 'record', 'handoff']) for (const change of ['terms', 'stop', 'deadline']) test(`Review checks the ${change} before ${where}`, async t => {
  const { world, calls, acks, signed } = await review(t, where, (current, page) => {
    if (change === 'terms') current.on('readers.operation', run => ({ ...run(), termsHash: 'b'.repeat(64) }));
    if (change === 'stop') current.stop('kill');
    if (change === 'deadline') current.advance(page.expiresAt - current.clock.now());
  });
  assert.equal(signed.length, { plan: 3, record: 4, handoff: 1 }[where]);
  assert.deepEqual([calls.length, acks, world.node.broadcasts, world.count('guard.claimPreparedWrite')], [1, [], 0, 0]);
});
