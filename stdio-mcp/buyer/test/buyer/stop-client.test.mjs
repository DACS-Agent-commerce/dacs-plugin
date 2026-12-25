// Direct checks of the installed client's host-stop gate and awaited effect-boundary stop check.
// These test the SDK modules directly and do not replace the composed server tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';

const nodeWalletUrl = import.meta.resolve('@kynesyslabs/dacs-client/node-wallet');
const { AUTHORITY_READ_DEADLINE_MS } = await import(new URL('../public-admission.mjs', nodeWalletUrl));
const { createHostStop, HOST_STOP_CODES, isHostStopRefusal } = await import(new URL('../host-stop.mjs', nodeWalletUrl));
const { createEffectBoundary } = await import(new URL('./effect-boundary.mjs', nodeWalletUrl));
const { createEffectFence } = await import(new URL('./effect-fence.mjs', nodeWalletUrl));

/** Wait for any unhandled rejections triggered by `work`, then let two event-loop turns pass. */
async function unhandledIn(work) {
  const met = [];
  const note = reason => met.push(reason);
  process.on('unhandledRejection', note);
  try {
    await work();
    for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', note);
  }
  return met;
}

/** Deterministic clock whose timers fire only when `advance(ms)` moves past their due time. */
function fakeClock(start = 0) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, delay) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, delay) });
      return id;
    },
    clearTimer(id) { timers.delete(id); },
    pending: () => timers.size,
    async advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.fn();
      }
      for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setImmediate(resolve));
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function makeBoundary(stopped, clock) {
  const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'test-stop-client', connectionId: 'conn-1' };
  const binding = await bindTp1Profile({
    record: TP1_APPROVED_IDENTITY_RECORD,
    local,
    readAuthority: async ({ sessionId }) => ({ local, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, sessionId, participants: [], provenance: 'test' }),
  });
  const records = [];
  let fenceAcquires = 0;
  let fenceReleases = 0;
  const fence = createEffectFence({
    acquire: async () => {
      fenceAcquires++;
      return { release: async () => { fenceReleases++; } };
    },
    currentLocal: () => binding.localDigest,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const history = {
    async append(record) { records.push(structuredClone(record)); return { status: 'appended' }; },
    async readOperation() { return structuredClone(records); },
  };
  const boundary = createEffectBoundary({ binding, currentLocal: () => local, stopped, history, fence, clock });
  const operation = { operationId: 'op-stop-client', lane: 'create', kind: 'create', paidWrite: false, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion };
  return { boundary, operation, records, counts: () => ({ fenceAcquires, fenceReleases }) };
}

test('createHostStop checks every synchronous return value without waiting or caching', async () => {
  assert.deepEqual([...HOST_STOP_CODES], ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']);

  const none = createHostStop(undefined);
  assert.equal(none.source, undefined);
  assert.doesNotThrow(() => none.assert());

  for (const invalid of [null, 'no', 123, {}, async () => false]) {
    assert.throws(() => createHostStop(invalid), { name: 'TypeError', message: 'stop_seam_invalid' });
  }

  let calls = 0;
  let answer = false;
  const callback = () => { calls++; return answer; };
  const gate = createHostStop(callback);
  assert.equal(gate.source, callback);
  assert.doesNotThrow(() => gate.assert());
  assert.doesNotThrow(() => gate.assert());
  assert.equal(calls, 2);

  answer = true;
  assert.throws(() => gate.assert(), error => isHostStopRefusal(error) && error.code === 'writes_stopped');
  assert.equal(calls, 3);

  const thrown = new Error('sync failure');
  assert.throws(
    () => createHostStop(() => { throw thrown; }).assert(),
    error => isHostStopRefusal(error) && error.code === 'stop_check_failed' && error.cause === thrown,
  );

  for (const nonBoolean of ['open', undefined, null, 0, 1, {}]) {
    assert.throws(
      () => createHostStop(() => nonBoolean).assert(),
      error => isHostStopRefusal(error) && error.code === 'stop_check_invalid' && error.cause === undefined,
    );
  }

  const lateCause = new Error('rejected later');
  const metReject = await unhandledIn(() => {
    assert.throws(
      () => createHostStop(() => Promise.reject(lateCause)).assert(),
      error => isHostStopRefusal(error) && error.code === 'stop_check_invalid' && error.cause === undefined,
    );
  });
  assert.deepEqual(metReject, []);

  const pending = deferred();
  const metPending = await unhandledIn(() => {
    assert.throws(
      () => createHostStop(() => pending.promise).assert(),
      error => isHostStopRefusal(error) && error.code === 'stop_check_invalid' && error.cause === undefined,
    );
  });
  assert.deepEqual(metPending, []);
  pending.reject(new Error('settled after refusal'));
  await new Promise(resolve => setImmediate(resolve));
});

test('createEffectBoundary fails closed on thrown, rejected, non-boolean, true and timed-out stop checks', async t => {
  await t.test('a healthy stop check permits one signature and record', async () => {
    const clock = fakeClock();
    const { boundary, operation, records, counts } = await makeBoundary(() => false, clock);
    let signs = 0;
    const artifact = await boundary.signPass(operation, async () => { signs++; return new Uint8Array([1, 2, 3]); });
    assert.equal(signs, 1);
    assert.equal(typeof artifact.artifactHash, 'string');
    assert.deepEqual(records.map(({ state }) => state), ['signed']);
    assert.deepEqual(counts(), { fenceAcquires: 1, fenceReleases: 1 });
  });

  await t.test('true answers writes_stopped with zero signatures or records', async () => {
    const clock = fakeClock();
    const { boundary, operation, records } = await makeBoundary(() => true, clock);
    let signs = 0;
    await assert.rejects(
      boundary.signPass(operation, async () => { signs++; return new Uint8Array([1]); }),
      error => isHostStopRefusal(error) && error.code === 'writes_stopped',
    );
    assert.deepEqual([signs, records.length], [0, 0]);
  });

  await t.test('a thrown error answers stop_check_failed with the thrown cause', async () => {
    const clock = fakeClock();
    const thrown = new Error('stop read threw');
    const { boundary, operation, records } = await makeBoundary(() => { throw thrown; }, clock);
    let signs = 0;
    await assert.rejects(
      boundary.signPass(operation, async () => { signs++; return new Uint8Array([1]); }),
      error => isHostStopRefusal(error) && error.code === 'stop_check_failed' && error.cause === thrown,
    );
    assert.deepEqual([signs, records.length], [0, 0]);
  });

  await t.test('a rejected promise answers stop_check_failed with the rejection cause', async () => {
    const clock = fakeClock();
    const rejected = new Error('stop read rejected');
    const { boundary, operation, records } = await makeBoundary(() => Promise.reject(rejected), clock);
    let signs = 0;
    const met = await unhandledIn(async () => {
      await assert.rejects(
        boundary.signPass(operation, async () => { signs++; return new Uint8Array([1]); }),
        error => isHostStopRefusal(error) && error.code === 'stop_check_failed' && error.cause === rejected,
      );
    });
    assert.deepEqual([met, signs, records.length], [[], 0, 0]);
  });

  await t.test('a non-boolean answer gives stop_check_invalid without cause', async () => {
    const clock = fakeClock();
    const { boundary, operation, records } = await makeBoundary(() => 'open', clock);
    let signs = 0;
    await assert.rejects(
      boundary.signPass(operation, async () => { signs++; return new Uint8Array([1]); }),
      error => isHostStopRefusal(error) && error.code === 'stop_check_invalid' && error.cause === undefined,
    );
    assert.deepEqual([signs, records.length], [0, 0]);
  });

  await t.test('a stalled stop check times out with stop_check_timeout and ignores late resolution', async () => {
    const clock = fakeClock();
    const pending = deferred();
    const { boundary, operation, records, counts } = await makeBoundary(() => pending.promise, clock);
    let signs = 0;
    let settled;
    const run = boundary.signPass(operation, async () => { signs++; return new Uint8Array([1]); }).then(
      value => { settled = { value }; },
      error => { settled = { error }; },
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, undefined);
    await clock.advance(AUTHORITY_READ_DEADLINE_MS - 1);
    assert.equal(settled, undefined);
    await clock.advance(1);
    await run;
    assert.ok(isHostStopRefusal(settled.error) && settled.error.code === 'stop_check_timeout');
    assert.deepEqual([signs, records.length, clock.pending(), counts()], [0, 0, 0, { fenceAcquires: 0, fenceReleases: 0 }]);

    pending.resolve(false);
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([signs, records.length], [0, 0]);
  });

  await t.test('a stop check that resolves after the deadline with a delayed timer still times out', async () => {
    let now = 0;
    const timers = new Map();
    const clock = {
      now: () => now,
      setTimer(fn, delay) { const id = timers.size + 1; timers.set(id, { fn, delay }); return id; },
      clearTimer(id) { timers.delete(id); },
    };
    const pending = deferred();
    const { boundary, operation, records } = await makeBoundary(() => {
      now = AUTHORITY_READ_DEADLINE_MS;
      pending.resolve(false);
      return pending.promise;
    }, clock);
    let signs = 0;
    await assert.rejects(
      boundary.signPass(operation, async () => { signs++; return new Uint8Array([1]); }),
      error => isHostStopRefusal(error) && error.code === 'stop_check_timeout',
    );
    assert.deepEqual([signs, records.length, timers.size], [0, 0, 0]);
  });
});
