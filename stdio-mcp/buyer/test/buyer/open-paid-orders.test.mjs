import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, LISTING_ID } from '../helpers/pay-world.mjs';
import { first, second, third, order, ids, messages, questions, setup } from '../helpers/order-world.mjs';

test('Start lists each open order in client order and approves just those purchase numbers on the local page', async t => {
  const open = [first, second, third], times = [];
  const { world, client, tools } = await setup(t, open, (page, state) => { times.push(state.calls.length); });
  const result = await tools.buy(world.requestOf());
  const { id } = world.newest(), { html } = world.pages[0];
  assert.equal(result.isError, false);
  assert.match(html, /Open orders/);
  for (const row of open) {
    assert.ok(html.includes(row.operationId) && html.includes(row.paidAt) && html.includes(LISTING_ID + ' v' + row.version));
  }
  assert.ok(html.indexOf(first.operationId) < html.indexOf(second.operationId) && html.indexOf(second.operationId) < html.indexOf(third.operationId));
  assert.match(html, />Paid</i);
  assert.match(html, /payment not known/i);
  assert.match(html, /a different amount was paid/i);
  assert.deepEqual(times, [0, 1, 1, 1]);
  assert.deepEqual(client.calls, [{ operationId: id, token: world.readers.token(id), operationIds: ids(open) }]);
  assert.equal(world.node.broadcasts, 2);
  assert.doesNotMatch(JSON.stringify(result), /operationIds|openPaidOrders|acknowledge|pur_000000/);
});

test('Start keeps the ordinary pages with an empty list and with the installed client', async t => {
  for (const installed of [false, true]) await t.test(installed ? 'installed service' : 'empty list', async t => {
    const world = installed ? await createPayWorld(t) : (await setup(t, [])).world;
    const answer = await world.buy();
    assert.equal(answer.code, null);
    assert.deepEqual(world.pages.map(p => p.kind), ['start', 'anchor', 'pay-approval', 'payment']);
    assert.deepEqual([questions(world).length, world.count('service.acknowledgePaidOrders'), world.node.broadcasts], [0, 0, 2]);
  });
});

test('Only the local Start page can accept an open order, and Deny ends the unanswered purchase', async t => {
  const { world, tools, client } = await setup(t, [first], () => 'deny');
  for (const extra of [{ operationIds: ids([first]) }, { acknowledgePaidOrders: true }, { openPaidOrders: [] }]) {
    const answer = await tools.buy(world.requestOf(undefined, extra));
    assert.equal(answer.isError, true);
    assert.equal(answer.result.code, 'buy_input_invalid');
  }
  assert.equal(world.count('service.prepare'), 0);
  await tools.buy(world.requestOf());
  assert.equal(questions(world).length, 1);
  assert.equal(world.newest().status, 'cancelled');
  assert.deepEqual([client.calls, world.ledger.keyedAll(), messages(world), world.node.broadcasts], [[], [], [], 0]);
});

test('A changed list while Start is on screen gets its own decision and keeps the first set of numbers intact', async t => {
  const { world, client } = await setup(t, [{ ...first }], (page, state) => {
    if (page.number === 1 && page.kind === 'start') state.open.push(second);
    else return 'deny';
  });
  await world.buy();
  const shown = questions(world);
  assert.equal(shown.length, 2);
  assert.ok(!shown[0].html.includes(second.operationId) && shown[1].html.includes(second.operationId));
  assert.deepEqual(client.calls.map(c => c.operationIds), [[first.operationId]]);
  assert.deepEqual([world.ledger.keyedAll(), messages(world), world.node.broadcasts], [[], [], 0]);
});

test('Start asks again when the client returns an updated list with its acknowledgement refusal', async t => {
  const { world, client } = await setup(t, [first], page => page.number === 1 ? 'approve' : 'deny');
  world.on('service.acknowledgePaidOrders', async () => {
    client.open = [first, second];
    return { refused: 'open_paid_order', details: { openPaidOrders: client.open } };
  });
  await world.buy();
  assert.equal(questions(world).length, 2);
  assert.ok(questions(world)[1].html.includes(second.operationId));
  assert.equal(world.count('service.acknowledgePaidOrders'), 1);
  assert.deepEqual([world.ledger.keyedAll(), messages(world), world.node.broadcasts], [[], [], 0]);
});

test('An unreadable order store gives a fixed refusal before the purchase is saved', async t => {
  const { world, tools } = await setup(t, null);
  const answer = await tools.buy(world.requestOf());
  assert.deepEqual(answer, { isError: true, result: { code: 'open_paid_order_unknown', message: 'Open orders could not be read. The purchase cannot continue.' } });
  assert.deepEqual([world.newest(), world.pages.length, world.ledger.keyedAll(), messages(world), world.node.broadcasts], [null, 0, [], [], 0]);
});

test('An unreadable store at acknowledgement stops before the reservation', async t => {
  const { world, tools } = await setup(t, [first], (page, state) => { state.open = null; });
  const answer = await tools.buy(world.requestOf());
  assert.deepEqual(answer, { isError: true, result: { code: 'open_paid_order_unknown', message: 'Open orders could not be read. The purchase cannot continue.' } });
  assert.deepEqual([world.count('service.acknowledgePaidOrders'), world.ledger.keyedAll(), messages(world), world.node.broadcasts], [1, [], [], 0]);
});

test('The page escapes outside text and bounds order details and the number of orders', async t => {
  const open = Array.from({ length: 14 }, (_, i) => order(i + 1));
  open[0].listingId = '<img>\u202e' + 'x'.repeat(5000);
  const { world, client } = await setup(t, open, () => 'deny');
  await world.buy();
  const { html } = world.pages[0];
  assert.match(html, /&lt;img&gt;\[U\+202E\]/);
  assert.doesNotMatch(html, /<img>|\u202e|x{301}|>Approve</);
  assert.match(html, /4 more/);
  assert.ok(html.includes(open[9].operationId) && !html.includes(open[10].operationId));
  assert.deepEqual([client.calls, messages(world), world.node.broadcasts], [[], [], 0]);
});

test('An approve request on a partial list still leaves all orders unacknowledged', async t => {
  const { world, client } = await setup(t, Array.from({ length: 11 }, (_, i) => order(i + 1)));
  await world.buy();
  assert.equal(questions(world).length, 1);
  assert.equal(world.newest().status, 'cancelled');
  assert.deepEqual([client.calls, world.ledger.keyedAll(), messages(world), world.node.broadcasts], [[], [], [], 0]);
});
