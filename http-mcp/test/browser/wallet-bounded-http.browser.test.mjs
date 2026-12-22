import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeClock, createGate, settle } from '../helpers/wallet-fence-doubles.mjs';
import { BOUNDED_DEADLINE_MS, READ_RETRY_AGGREGATE_MS, BoundedHttpError, boundedJson, boundedRetry, withDeadline }
  from '../../public/portal/embedded-wallet/bounded-http.mjs';

const read = options => boundedJson('/read', { maxBytes: 16, accept: () => true, ...options });

test('one synchronous fetch aborts and cancels a stalled body at the deadline', async () => {
  const clock = createFakeClock();
  let signal, cancelled = false;
  const response = read({ clock, fetchImpl(url, init) {
    signal = init.signal;
    assert.equal(clock.pendingTimers(), 1);
    assert.deepEqual([url, init.method, init.credentials, init.redirect], ['/read', 'POST', 'same-origin', 'error']);
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 503, headers: { 'Retry-After': '3' } });
  } });
  assert.equal(signal.aborted, false);
  await settle();
  assert.equal(BOUNDED_DEADLINE_MS, 10000);
  clock.advance(9999);
  assert.equal(signal.aborted, false);
  clock.advance(1);
  await assert.rejects(response, { code: 'bounded_timeout', invoked: true, status: 503, retryAfterMs: 3000 });
  assert.ok(signal.aborted && cancelled);
});

test('one byte past the cap aborts before decoding or waiting for the end of the stream', async () => {
  let signal, cancelled = false;
  const pending = read({ fetchImpl(url, init) {
    signal = init.signal;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new Uint8Array(16).fill(255));
      controller.enqueue(Uint8Array.of(0));
    }, cancel() { cancelled = true; } }));
  } });
  await assert.rejects(pending, { code: 'bounded_too_large', invoked: true, status: 200 });
  assert.ok(signal.aborted && cancelled);
  assert.deepEqual(await read({ fetchImpl: () => new Response('[]'.padEnd(16)) }), { json: [], status: 200 });
});

test('missing limits, failed requests, malformed bodies and excessive lists remain distinct', async () => {
  let calls = 0;
  await assert.rejects(read({ maxBytes: undefined, fetchImpl() { calls++; } }), TypeError);
  assert.equal(calls, 0);
  const cause = Error('offline');
  await assert.rejects(read({ fetchImpl() { throw cause; } }), { code: 'bounded_network', cause, invoked: true });
  await assert.rejects(read({ fetchImpl: () => new Response('oops', { status: 502 }) }),
    { code: 'bounded_malformed', status: 502, invoked: true });
  await assert.rejects(read({ fetchImpl: () => Response.json([1, 2]), accept: list => list.length < 2 }),
    { code: 'bounded_shape', status: 200, invoked: true });
});

test('caller cancellation ends a pending request and ignores a late reply', async () => {
  const controller = new AbortController(), gate = createGate();
  let signal, accepted = 0;
  const pending = read({ signal: controller.signal, fetchImpl(url, init) { signal = init.signal; return gate.promise; },
    accept() { accepted++; return true; } });
  controller.abort();
  await assert.rejects(pending, { code: 'bounded_network', invoked: true });
  assert.equal(signal.aborted, true);
  gate.open(Response.json({}));
  await settle();
  assert.equal(accepted, 0);
});

test('only transient statuses supply bounded retry seconds or epoch dates to validation and failures', async () => {
  const epoch = Date.UTC(2030, 0, 1);
  const clock = { ...createFakeClock(), epochNow: () => epoch };
  for (const [status, value, delay] of [[503, '3', 3000], [502, new Date(epoch + 5000).toUTCString(), 5000],
    [504, '20', 8000], [503, '0', 0], [503, 'invalid'], [503, '-1'], [503, '1.5'], [200, '3']]) {
    const headers = { 'Retry-After': value };
    const expected = delay === undefined ? { status } : { status, retryAfterMs: delay };
    let meta;
    const result = await read({ clock, fetchImpl: () => Response.json({}, { headers, status }),
      accept(json, metadata) { meta = metadata; return true; } });
    assert.deepEqual(result, { status, json: {} });
    assert.deepEqual(meta, expected);
    await assert.rejects(read({ clock, fetchImpl: () => new Response('<html>', { headers, status }) }), error => {
      assert.ok(error instanceof BoundedHttpError);
      assert.equal(error.code, 'bounded_malformed');
      assert.equal(error.status, status);
      assert.equal(error.retryAfterMs, delay);
      return true;
    });
  }
});

test('a deadline ignores late fulfillment and clears its timer on early completion', async () => {
  const clock = createFakeClock(), gate = createGate();
  const outcome = withDeadline(gate.promise, 15, clock);
  clock.advance(15);
  gate.open('late');
  await assert.rejects(outcome, { code: 'bounded_timeout' });
  assert.equal(await withDeadline(Promise.resolve('ready'), 15, clock), 'ready');
  assert.equal(clock.pendingTimers(), 0);
});

test('read retries stop at their count and cap both exponential and server delays', async () => {
  const clock = createFakeClock(), times = [];
  const outcome = boundedRetry(async () => {
    times.push(clock.now());
    if (times.length === 1) throw new BoundedHttpError('bounded_network');
    throw Object.assign(new BoundedHttpError('bounded_status'), { status: 503, retryAfterMs: [0, 0, 50, 900][times.length] });
  }, { retries: 3, backoffCapMs: 300, clock });
  const failure = assert.rejects(outcome, { code: 'bounded_status' });
  for (const delay of [250, 50, 300]) { await settle(); clock.advance(delay); }
  await failure;
  assert.deepEqual(times, [0, 250, 300, 600]);
  assert.equal(clock.pendingTimers(), 0);
  let calls = 0;
  await assert.rejects(boundedRetry(() => {
    calls++;
    throw Object.assign(new BoundedHttpError('bounded_status'), { status: 409 });
  }, { clock }), { status: 409 });
  assert.equal(calls, 1);
});

test('the aggregate read deadline covers both backoff and an unfinished attempt', async () => {
  assert.equal(READ_RETRY_AGGREGATE_MS, 30000);
  for (const stall of [true, false]) {
    const clock = createFakeClock();
    let attempts = 0;
    const pending = boundedRetry(async () => {
      attempts++;
      if (stall) return new Promise(() => {});
      throw new BoundedHttpError('bounded_network');
    }, { clock, aggregateMs: 100 });
    await settle();
    clock.advance(100);
    await assert.rejects(pending, { code: 'bounded_timeout' });
    clock.advance(30000);
    await settle();
    assert.equal(attempts, 1);
    assert.equal(clock.pendingTimers(), 0);
  }
});

test('a late result cannot win when delivery of the deadline timer is delayed', async () => {
  let now = 0;
  const clock = { now: () => now, setTimer: () => () => {} };
  const gate = createGate();
  const outcome = withDeadline(gate.promise, 15, clock);
  now = 15;
  gate.open('late');
  await assert.rejects(outcome, { code: 'bounded_timeout' });
  await assert.rejects(boundedRetry(() => { now += 20; return 'late'; }, { clock, aggregateMs: 20 }),
    { code: 'bounded_timeout' });
});

test('a body read failure preserves its status and a thrown shape check is not retried as a network error', async () => {
  const cause = new Error('incomplete');
  const body = new ReadableStream({ start(controller) { controller.error(cause); } });
  await assert.rejects(read({ fetchImpl: () => new Response(body, { status: 504, headers: { 'Retry-After': '4' } }) }),
    { code: 'bounded_network', cause, invoked: true, status: 504, retryAfterMs: 4000 });
  await assert.rejects(read({ fetchImpl: () => Response.json({}), accept() { throw cause; } }),
    { code: 'bounded_shape', cause, invoked: true, status: 200 });
});
