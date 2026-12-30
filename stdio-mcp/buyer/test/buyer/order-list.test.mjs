import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, LISTING_ID } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');
const order = n => ({ operationId: 'pur_' + String(n).padStart(16, '0'), listingId: LISTING_ID, version: 1, payment: 'paid' });

for (const missing of [true, false]) test(`Start ends when the list is unavailable at ${missing ? 'preparation' : 'acknowledgement'}`, async t => {
  const world = await createPayWorld(t, {
    serviceMethods: { acknowledgePaidOrders() { throw new OperationError('open_paid_order_unknown', 'store detail'); } },
  });
  world.on('service.prepare', async run => {
    const {openPaidOrders, ...prepared} = await run();
    assert.deepEqual(openPaidOrders, []);
    return missing ? prepared : {...prepared, openPaidOrders: [order(1)]};
  });
  const answer = await createPurchaseTools(world.buyer).buy(world.requestOf());
  assert.deepEqual(answer, { isError: true, result: { code: 'open_paid_order_unknown', message: 'Open orders could not be read. The purchase cannot continue.' } });
  assert.equal(world.pages.length, missing ? 0 : 1);
  assert.deepEqual([world.count('service.cancel'), world.newest().status], [1, 'cancelled']);
  assert.deepEqual([world.ledger.keyedAll(), world.count('wallet.request'), world.node.broadcasts], [[], 0, 0]);
});

test('Three changed acknowledgements give the purchase tool one fixed sentence', async t => {
  let round = 1, current = order(round);
  const world = await createPayWorld(t, {
    answer() { current.payment = 'unknown'; return 'approve'; },
    serviceMethods: { acknowledgePaidOrders({ operationIds }, reviewedOrders) {
      assert.deepEqual(operationIds, [current.operationId]);
      assert.deepEqual(reviewedOrders, [order(round)]);
      current = order(++round);
      return { refused: 'open_paid_order', details: { openPaidOrders: [current] } };
    } },
  });
  world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: [current] }));
  const { connectTools, expectResult } = await import('../helpers/tool-client.mjs');
  const { createBuyerServer } = await import('../../src/server.mjs');
  const call = await connectTools(t, createBuyerServer({
    buyer: world.buyer, directoryClient: { search: assert.fail }, getListing: assert.fail, projectListing: assert.fail,
  }));
  expectResult(await call('dacs_buy', world.requestOf()), {
    code: 'open_paid_order', message: 'Open orders changed too many times to continue this purchase.',
  }, true);
  assert.deepEqual([round, world.pages.length, world.count('service.cancel'), world.newest().status], [4, 3, 1, 'cancelled']);
  assert.deepEqual([world.ledger.keyedAll(), world.count('wallet.request')], [[], 0]);
});

test('A partial list offers only Deny and gives only the denial instruction', async t => {
  const world = await createPayWorld(t, { serviceMethods: { acknowledgePaidOrders: assert.fail }, answer: () => 'deny' });
  world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: Array.from({ length: 11 }, (_, i) => order(i + 1)) }));
  await world.buy();
  const { html } = world.pages[0];
  assert.match(html, /press Deny/i);
  assert.doesNotMatch(html, /approve|approval is unavailable|would need its own approval/i);
  assert.equal(world.count('service.acknowledgePaidOrders'), 0);
});

test('The page resolves an approve request for a partial list as a denial', async t => {
  const world = await createPayWorld(t, { serviceMethods: { acknowledgePaidOrders: assert.fail } });
  world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: Array.from({ length: 11 }, (_, i) => order(i + 1)) }));
  await world.buy();
  assert.equal(world.pages[0].card.ordersOmitted, true);
  assert.equal(await world.pages[0].handle.decision, false);
});

test('The adapter declines a partial list even with an affirmative page result', async t => {
  const world = await createPayWorld(t, { serviceMethods: { acknowledgePaidOrders: assert.fail } });
  world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: Array.from({ length: 11 }, (_, i) => order(i + 1)) }));
  world.on('page.prepare', async run => {
    const handle = await run();
    return { ...handle, decision: handle.decision.then(() => true) };
  });
  await world.buy();
  assert.equal(world.newest().status, 'cancelled');
  assert.deepEqual([world.count('service.acknowledgePaidOrders'), world.ledger.keyedAll(), world.count('wallet.request')], [0, [], 0]);
});

for (const stop of [true, false]) test(stop ? 'A stop after acknowledgement ends review before a new wallet pass'
  : 'A client request can ask for three changed lists', async t => {
  let attempts = 0, passes;
  const world = await createPayWorld(t, {
    serviceMethods: { acknowledgePaidOrders() {
      passes = world.count('wallet.runStep');
      if (stop) world.stop('stop');
    } },
  });
  world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: [] }));
  world.on('service.agreementPlan', () => {
    if (++attempts > 4) throw new Error('request limit');
    throw new OperationError('open_paid_order', 'open_paid_order', { openPaidOrders: [order(attempts)] });
  });
  const result = await world.buy();
  assert.equal(attempts, stop ? 1 : 4);
  assert.equal(world.count('service.acknowledgePaidOrders'), stop ? 1 : 3);
  assert.equal(world.count('wallet.runStep'), passes + (stop ? 0 : 1));
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.node.broadcasts], [0, 0]);
  if (stop) assert.equal(world.count('service.cancel'), 0);
  else assert.equal(result.value.message, 'Open orders changed too many times to continue this purchase.');
});
