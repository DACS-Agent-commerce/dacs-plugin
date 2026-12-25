// A seller or a node that does not answer while a payment that was sent is read, over the real factory, the real server and local connections. One test
// holds the doubles of the Directory and the node instead.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createFactoryWorld, forget, observed, settle } from '../helpers/factory-world.mjs';
import { connectorTo, silentNode, SILENT_SELLERS } from '../helpers/silent-servers.mjs';

const { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { createPurchaseFactory } = await import('../../src/runtime.mjs');
const { stopWithClient } = await import('../../src/server.mjs');

const PAYMENT_READS = ['getTransactionStatus', 'getTxByHash'], OUT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'];
const COMMANDS = `POST ${DACS_SELLER_SESSION_PATHS.commands}`, CLOSE_MS = 10_000;
test.beforeEach(forget);

/** Whether the node is asked for the payment, the second transaction it got. While a world is being made there is none yet. */
const isPaymentRead = (name, world) => world?.node.broadcasts === 2 && PAYMENT_READS.includes(name);

/** A world whose node shows a sent payment only once `show()` was called. */
async function hiddenPaymentWorld(t, { onRead, ...options } = {}) {
  let isShown = false;
  const w = await createFactoryWorld(t, { ...options, onRead(name, world, init) {
    if (!isShown && isPaymentRead(name, world)) throw new TypeError('fetch failed');
    return onRead?.(name, world, init);
  } });
  return Object.assign(w, { show() { isShown = true; } });
}
/** Sends each payment command of the newest seller through the client's own connector to `server`. */
async function sendPaymentsTo(w, server) {
  const { routes } = w.sellers.at(-1), answer = routes[COMMANDS], connector = await connectorTo(server.port);
  // The double has run the checks before the send already.
  routes[COMMANDS] = options => JSON.parse(Buffer.from(options.body).toString()).body.route === DACS_SELLER_HTTP_PATHS.payments
    ? connector.send({ ...options, prepareTransmit: undefined, beforeTransmit: undefined }) : answer(options);
}
const journalOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
const isLocked = w => existsSync(`${w.keystorePath}.purchase-lock`);
const paymentRow = (w, id) => w.reserved().find(row => row.purchaseId === id && row.stage === 'payment');
/** Everything that left the wallet or was sent for it. */
const sentBy = w => { const { messages, transactions, confirms, broadcasts } = w.effects(); return [messages, transactions, confirms, broadcasts]; };
/** Waits for `work`, but not longer than a close may take. Then the open connections are cut, so that the test ends too. */
async function withinClose(server, work) {
  const start = performance.now();
  let timer;
  const isInTime = await Promise.race([work.then(() => true), new Promise(resolve => { timer = setTimeout(resolve, CLOSE_MS, false); })]);
  clearTimeout(timer);
  if (!isInTime) { server.drop(); await work; }
  assert.equal(isInTime, true, `it took longer than ${CLOSE_MS} ms`);
  return performance.now() - start;
}
/** A payment that was sent once and has no result yet. */
async function payWithoutResult(t, world = hiddenPaymentWorld(t)) {
  const w = await world, { adapter } = await w.factory.get(), { code, value } = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.deepEqual([code, OUT.includes(value?.status), value?.outcome.class], [null, true, 'unknown'], JSON.stringify(value));
  return { w, adapter, id: value.purchaseId, sent: sentBy(w) };
}
/** The purchase is paid once, its amount stays counted, and nothing was signed or sent for it since `sent`. */
function assertPaidOnce({ w, id, sent }, view) {
  assert.deepEqual([view.status, view.outcome.class, journalOf(w).entries[id].payment], ['settled_verified', 'unknown', 'done'], JSON.stringify(view));
  const row = paymentRow(w, id);
  assert.deepEqual([row.settlements.length, row.settlements[0].retained], [1, row.parts], 'the whole amount stays counted, once');
  assert.deepEqual(sentBy(w), sent, 'nothing was signed or sent again');
}

for (const [name, open] of Object.entries(SILENT_SELLERS)) {
  test(`a close during a repeat ends in time and gives the wallet lock back when the seller ${name}`, async t => {
    const bought = await payWithoutResult(t), { w, adapter, id } = bought, server = await open(t);
    await sendPaymentsTo(w, server);
    w.show();
    const repeat = settle(adapter.buy(w.request));
    await server.asked(1);
    assert.equal(isLocked(w), true, 'the repeat reads under the wallet lock');
    await withinClose(server, Promise.all([repeat, w.factory.close()]));
    assert.equal(isLocked(w), false);
    await server.ended();
    assert.equal(server.count(), 1);

    // What the chain proved before the seller was asked is saved. The next opening finishes the journal and asks nobody.
    const next = w.openFactory(), { adapter: later } = await next.factory.get();
    assertPaidOnce(bought, await later.status(id));
    assert.deepEqual(w.sellers.at(-1).requests, []);
  });
}

test('a payment is shown as paid soon after its send, and its seller is asked once, when that seller does not finish its answer', async t => {
  const w = await hiddenPaymentWorld(t), { adapter } = await w.factory.get(), server = await SILENT_SELLERS['sends the head of its answer and then stops'](t);
  await sendPaymentsTo(w, server);
  w.show();
  const buying = settle(adapter.buy(w.request));
  await Promise.race([server.asked(1), buying]);
  await withinClose(server, buying);
  const { code, value } = await buying, id = value?.purchaseId, sent = sentBy(w);
  assert.equal(code, null);
  assert.equal(server.count(), 1, 'one request to the seller for one payment');
  assertPaidOnce({ w, id, sent }, value);
  // No answer is neither a refusal nor a missing delivery.
  assert.doesNotMatch(JSON.stringify([value.outcome, value.message, value.stage]), /reject|refus|fail/i);
  const again = await adapter.buy(w.request);
  assertPaidOnce({ w, id, sent }, again);
  assert.equal(server.count(), 1, 'a repeat of a paid purchase asks the seller nothing');
});

for (const held of ['Directory', 'node']) test(`a close ends the read of the Listing that checks who answered for a seller, while the ${held} is asked`, async t => {
  let isRepeat = false, isAsking = false, noteAsked;
  const asked = new Promise(resolve => { noteAsked = resolve; });
  const hold = init => isAsking && new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    noteAsked(init.signal);
  });
  const w = await hiddenPaymentWorld(t, held === 'node' ? { onRead: (_name, _world, init) => hold(init) } : { onDirectory: hold }), build = observed.change.buildPurchaseService;
  // The client asks for the seller's keys when that seller has answered. Here the read of the payment does so itself.
  const askKeys = (operation, request) => {
    isAsking = true;
    return observed.calls.createStdioAuthoritySources.at(-1).made.participantImplementations
      .entriesFor(w.request.seller, { sessionId: operation(request.operationId).terms.protocol.jobId });
  };
  observed.change.buildPurchaseService = (real, options) => {
    const built = build(real, options), { service, readers } = built;
    return options.dacsProtocol.sellerRequestTimeoutMs === undefined ? built
      : { ...built, service: { ...service, protocolRecheck: request => isRepeat ? askKeys(readers.operation, request) : service.protocolRecheck(request) } };
  };
  const { adapter } = await payWithoutResult(t, w);
  isRepeat = true;
  const repeat = settle(adapter.buy(w.request)), signal = await Promise.race([asked, repeat]);
  assert.equal(signal.aborted, false, 'the read waits for an answer');
  // The client ends such a request itself after a while, so only the state right after the call shows what the close did.
  const closing = w.factory.close(), isEnded = signal.aborted;
  await Promise.all([repeat, closing]);
  assert.equal(isEnded, true);
  assert.equal(isLocked(w), false);
});

test('a payment without a result is told to its seller by the repeat that proves it, once', async t => {
  const bought = await payWithoutResult(t), { w, adapter } = bought, { requests } = w.sellers.at(-1), before = requests.length;
  await adapter.buy(w.request);
  assert.equal(requests.length, before, 'without a proof the seller is asked nothing');
  w.show();
  assertPaidOnce(bought, await adapter.buy(w.request));
  assert.deepEqual(requests.slice(before), [DACS_SELLER_HTTP_PATHS.payments]);
});

test('a close during an opening ends the open request to the node, and the next opening reads the payment', async t => {
  const bought = await payWithoutResult(t), { w, id } = bought, node = await silentNode(t), { fetchImpl: nodeFetch } = w.runtimeDeps;
  await w.factory.close();
  w.show();
  const before = [journalOf(w).entries[id], paymentRow(w, id)];
  const fetchImpl = (input, init) => PAYMENT_READS.some(name => init?.body?.includes(name)) ? globalThis.fetch(`http://127.0.0.1:${node.port}/`, { method: 'POST', body: init.body, signal: init.signal }) : nodeFetch(input, init);
  const never = what => () => assert.fail(what), factory = createPurchaseFactory(Object.freeze({ ...w.purchaseConfig }), { fetchImpl, chainFetchImpl: fetchImpl, directoryFetchImpl: never('the Directory was asked'), clock: w.clock,
    stepFeeCeilings, terminal: { acquire: never('a person was asked') }, disconnect: new AbortController(), stopWithClient, exit: never('the program had to be ended') });
  t.after(() => factory.close());
  const opening = settle(factory.get());
  await node.asked(1);
  const took = await withinClose(node, Promise.all([opening, factory.close()]));
  assert.ok(took < 3_000, `the close took ${took} ms`);
  await node.ended();
  assert.notEqual((await opening).code, null, 'nothing was opened');
  assert.equal(isLocked(w), false);
  assert.deepEqual([journalOf(w).entries[id], paymentRow(w, id)], before, 'the saved state and the amounts are as before');

  const { adapter } = await w.openFactory().factory.get();
  assertPaidOnce(bought, await adapter.status(id));
});

test('while an opening reads a payment, the other tools answer, and the purchase says that its payment is not confirmed', async t => {
  let release, noteReading, isHeld = false;
  const held = new Promise(resolve => { release = resolve; }), reading = new Promise(resolve => { noteReading = resolve; });
  const w = await createFactoryWorld(t, { async onRead(name, world) {
    if (!isPaymentRead(name, world)) return;
    if (isHeld) { noteReading(); await held; }
    throw new TypeError('fetch failed');
  } });
  t.after(() => release());
  const { value: { purchaseId } } = await settle((await w.factory.get()).adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  await w.factory.close();
  isHeld = true;
  const call = await w.serverTools(), order = [], buying = call('dacs_buy', w.request).then(result => { order.push('dacs_buy'); return result; });
  await reading;
  const status = await call('dacs_purchase_status', { purchaseId });
  for (const [name, args] of [['dacs_search', {}], ['dacs_get_listing', w.request]]) assert.notEqual((await call(name, args)).isError, true, name);
  assert.deepEqual(order, [], 'the opening still reads');
  release();
  for (const { structuredContent: view } of [status, await buying]) {
    assert.deepEqual([view.purchaseId, OUT.includes(view.status), view.outcome.class], [purchaseId, true, 'unknown'], JSON.stringify(view));
    assert.doesNotMatch(JSON.stringify([view.outcome, view.message]), /fail|reject/i);
  }
});

test('only the requests for a payment have the short time limit', async t => {
  const bought = await payWithoutResult(t), limits = observed.calls.buildPurchaseService.map(({ args: [{ dacsProtocol }] }) => dacsProtocol.sellerRequestTimeoutMs);
  assert.deepEqual(limits, [undefined, 7_000], 'the service of the Start keeps the client\'s own limit');
  const [first, second] = observed.calls.buildPurchaseService.map(({ args: [options] }) => options);
  for (const name of ['db', 'store', 'coordinates', 'admission', 'stopped', 'chain', 'buyerAccess']) assert.equal(second[name], first[name], name);
  assert.equal(second.dacsProtocol.sellerTransport, first.dacsProtocol.sellerTransport);
  assert.ok(bought.id);
});
