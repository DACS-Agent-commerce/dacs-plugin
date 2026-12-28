import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { createPaymentReads, paymentRecheckFrom } from '../../src/runtime.mjs';
import { connectorTo, SILENT_SELLERS } from '../helpers/silent-servers.mjs';

test('a close lets a payment report finish within the shared seller deadline', async t => {
  const owner = {}, closing = new AbortController(), end = new AbortController();
  const reads = createPaymentReads(closing.signal), requests = channel('http.client.request.start');
  t.mock.method(AbortSignal, 'timeout', () => end.signal);
  reads.startRound(owner, true);
  const closed = [];
  await reads.read(() => {
    const request = Object.assign(new EventEmitter(), { destroy() { closed.push('report'); this.emit('close'); } });
    requests.publish({ request });
    closing.abort();
    assert.deepEqual(closed, []);
    end.abort();
    assert.deepEqual(closed, ['report']);
  }, owner);
});

test('one opening deadline ends the active payment request and leaves the node available', async t => {
  const server = await SILENT_SELLERS['sends the head of its answer and then stops'](t), connector = await connectorTo(server.port);
  const first = await SILENT_SELLERS['accepts the connection and never answers'](t), initial = await connectorTo(first.port);
  const owner = {}, reads = createPaymentReads(new AbortController().signal), end = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => end.signal);
  reads.startRound(owner, true);
  await reads.read(() => 'first', owner);
  assert.equal(timeout.mock.callCount(), 0);
  const ask = client => reads.read(() => client.send({ origin: 'https://seller.example.com', method: 'POST', path: '/dacs/v1/payments',
    body: Buffer.from('{}'), headers: {}, deadlineMs: 3000, maxResponseBytes: 1024, maxResponseHeaderBytes: 8192 }), owner);
  const pending = ask(initial);
  await Promise.race([first.asked(1), pending.then(() => assert.fail('expected a pending connection'))]);
  first.drop();
  await assert.rejects(pending);
  assert.equal(timeout.mock.callCount(), 1);
  const reading = ask(connector);
  await Promise.race([server.asked(1), reading.then(() => assert.fail('expected a pending payment request'))]);
  timeout.mock.restore();
  const start = performance.now();
  end.abort();
  await assert.rejects(reading);
  assert.ok(performance.now() - start < 1500);
  assert.equal(await reads.read(() => 'node', owner), 'node');
  await assert.rejects(reads.read(() => 'delivery', owner, 15_000), { name: 'AbortError' });
  assert.equal(timeout.mock.callCount(), 1);
  assert.equal(timeout.mock.calls[0].arguments[0], 8000);
});

test('after the opening window only issued payments with retained evidence get a passive check', async () => {
  const owner = {}, reads = createPaymentReads(new AbortController().signal), end = new AbortController(), calls = [];
  reads.startRound(owner, true);
  const service = {
    protocolRecheck: ({ operationId }) => calls.push(['seller', operationId]),
    settleRetainedPayment: ({ operationId, signal }) => calls.push(['node', operationId, signal.aborted]),
  };
  const recheck = paymentRecheckFrom({ readers: { operation: id => ({ id, status: 'broadcast_reported' }) }, accountId: 'account',
    paymentReads: reads, paymentService: () => service, openingService: () => service, deliveryService: assert.fail,
    useRetainedPayment: (operation, candidate) => candidate === service && operation.id === 'issued' });
  const check = (operationId, lock = owner) => reads.read(() => recheck({ operationId, token: 'test' }), lock);
  await check('first');
  reads.opening.deadline = end.signal;
  end.abort();
  await check('issued');
  await check('unknown');
  const later = {};
  reads.startRound(later);
  await check('unknown', later);
  assert.deepEqual(calls, [['seller', 'first'], ['node', 'issued', false], ['seller', 'unknown']]);
});

for (const when of ['before', 'during']) test('closing ' + when + ' an opening delivery ends its request', async () => {
  const owner = {}, closing = new AbortController(), reads = createPaymentReads(closing.signal);
  reads.startRound(owner, true);
  await reads.read(() => {
    const request = Object.assign(new EventEmitter(), { count: 0, destroy() { this.count++; this.emit('close'); } });
    if (when === 'before') closing.abort();
    channel('http.client.request.created').publish({ request });
    if (when === 'during') {
      assert.equal(request.count, 0);
      closing.abort();
    }
    assert.equal(request.count, 1);
  }, owner, 15_000);
});

test('opening payment reads require their bounded service', () => {
  assert.throws(() => paymentRecheckFrom({ paymentReads: {}, useRetainedPayment: () => false }), {
    code: 'purchase_composition_invalid', details: { field: 'openingService' },
  });
});

test('finishing the seller checks leaves the node deadline in effect for the same owner', async t => {
  const reads = createPaymentReads(new AbortController().signal), owner = {};
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  reads.startRound(owner, true);
  assert.ok(reads.opening);
  reads.finishOpening(owner);
  assert.equal(reads.opening, null);
  now = 41_999;
  assert.equal(await reads.read(() => 'node', owner), 'node');
  now++;
  await assert.rejects(reads.read(assert.fail, owner), { name: 'AbortError' });
});

test('five open payments share the node round when four silent sellers use the report window', async t => {
  const reads = createPaymentReads(new AbortController().signal), owner = {};
  const requests = channel('http.client.request.created'), seen = [], reports = [], end = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => { assert.equal(ms, 8000); return end.signal; });
  reads.startRound(owner, true);
  const service = {
    protocolRecheck({ operationId }) {
      seen.push(operationId);
      reports.push(operationId);
      const request = Object.assign(new EventEmitter(), { destroy() { this.emit('close'); } });
      requests.publish({ request });
      if (reports.length === 4) end.abort();
    },
  };
  const recheck = paymentRecheckFrom({
    readers: { operation: id => ({ id, status: 'broadcast_reported' }) }, accountId: 'account',
    paymentReads: reads, paymentService: assert.fail, openingService: () => service, deliveryService: assert.fail,
    useRetainedPayment: () => false, nodeRecheck: ({ operationId }) => seen.push(operationId),
  });
  const ids = ['one', 'two', 'three', 'four', 'five'];
  for (const operationId of ids) await reads.read(() => recheck({ operationId }), owner);
  assert.deepEqual(reports, ids.slice(0, 4));
  assert.deepEqual(seen, ids);
  assert.equal(reads.opening.deadline.aborted, true);
});
