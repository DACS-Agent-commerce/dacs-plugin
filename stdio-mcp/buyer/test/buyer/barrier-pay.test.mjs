// Payment barrier checks (F1 through F19) and nine crash cuts (P1 through P9)
// over the composed keystore signer, real filesystem stop guards and wallet journal.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import {
  atWalletRecord, CEILING_OS, CONFIRMED_NATIVE, createPayBarrierTemplate, createPayBarrierWorld, deferred,
  later, MARKERS, openPayBarrierFromTemplate, passStatesOf, settle, statesOf,
} from '../helpers/pay-barrier-world.mjs';

const nodeWalletUrl = import.meta.resolve('@kynesyslabs/dacs-client/node-wallet');
const { AUTHORITY_READ_DEADLINE_MS } = await import(new URL('../public-admission.mjs', nodeWalletUrl));
const { createEffectBoundary } = await import(new URL('./effect-boundary.mjs', nodeWalletUrl));
const { createEffectFence } = await import(new URL('./effect-fence.mjs', nodeWalletUrl));

const CRASH_CHILD = fileURLToPath(new URL('../helpers/pay-crash-child.mjs', import.meta.url));
const PASS_WINDOW_MS = 10_000;

let sharedTpl = null;
const getTpl = () => (sharedTpl ??= createPayBarrierTemplate());

function chmodTree(root) {
  chmodSync(root, 0o700);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) chmodTree(join(root, entry.name));
  }
}

async function nextFence(owner) {
  const { code, value } = await settle(Promise.race([owner.acquireConnectionFence(), later(100).then(() => null)]));
  value?.release();
  return code ?? value !== null;
}

async function directPaymentBoundary({ stopped = () => false, currentRevision, replayPolicy } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimer(fn, delay) { const id = nextId++; timers.set(id, { fn, at: now + Math.max(0, delay) }); return id; },
    clearTimer(id) { timers.delete(id); },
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
  let local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'pay-barrier-direct', connectionId: 'conn-1' };
  const binding = await bindTp1Profile({
    record: TP1_APPROVED_IDENTITY_RECORD,
    local,
    readAuthority: async ({ sessionId }) => ({ local, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, sessionId, participants: [], provenance: 'test' }),
  });
  const records = [];
  const events = [];
  let tail = Promise.resolve();
  const fence = createEffectFence({
    acquire: async () => {
      const prior = tail;
      let unlock;
      tail = new Promise(resolve => { unlock = resolve; });
      await prior;
      events.push('fence:acquire');
      return { release: async () => { events.push('fence:release'); unlock(); } };
    },
    currentLocal: () => binding.localDigest,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const history = {
    async append(record) { records.push(structuredClone(record)); events.push(`append:${record.state}`); return { status: 'appended' }; },
    async readOperation() { return structuredClone(records); },
  };
  const boundary = createEffectBoundary({
    binding,
    currentLocal: () => local,
    stopped,
    history,
    fence,
    clock,
    feeCeilingOs: CEILING_OS,
    currentRevision,
    replayPolicy,
  });
  const operation = {
    operationId: 'op-barrier-payment',
    lane: 'payment-lane',
    kind: 'native',
    paidWrite: true,
    debitOs: '2500000000',
    pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
  };
  return { boundary, fence, binding, clock, records, events, operation, setLocal: next => { local = next; } };
}

// The opening read settles the executed order separately. Its fee remains charged in full.
function checkExecutedOrder(saved) {
  const order = saved.debits.find(row => row.stage === 'anchor');
  assert.equal(order.released, true);
  assert.equal(order.settlements.length, 1);
  assert.match(order.settlements[0].id, /:executed$/);
  assert.deepEqual(order.remaining, order.parts);
  assert.ok(order.remaining.networkFeeOs > 0n);
}

/**
 * Open a payment barrier world that triggers `act(world, ctx)` once around stop question `question`
 * after a native wallet-journal record `from` (or `'claim'` right after claimPreparedWrite).
 */
async function payBarrierWorld(t, { from, question = 1, at = 'question', act, answer, fails, whileOpen, onAcquire, wrapStopped } = {}) {
  let asked = null;
  let isDone = false;
  let refWorld = null;
  const events = [];
  const ctx = { events, markDone: () => { isDone = true; } };
  const start = () => { if (asked === null) asked = 0; };
  const run = async () => { isDone = true; await act?.(refWorld, ctx); };

  const world = await openPayBarrierFromTemplate(t, await getTpl(), {
    answer(shown, current) {
      if (shown.kind === 'payment' && whileOpen && !isDone) {
        isDone = true;
        void whileOpen(current, ctx);
      }
      return 'approve';
    },
    onRead(name) {
      if (asked !== null) events.push(name === 'getBlockByNumber' ? 'chain' : name);
      if (!isDone && at === 'read' && asked === question) return run();
      return undefined;
    },
    onSigned(kind) { if (asked !== null) events.push(`${kind} signed`); },
    wrapOwner(rawOwner) {
      if (!onAcquire && at !== 'local') return rawOwner;
      return Object.freeze({
        ...rawOwner,
        async acquireConnectionFence() {
          if (onAcquire && asked !== null && !isDone) await onAcquire(rawOwner, refWorld, ctx);
          return rawOwner.acquireConnectionFence();
        },
        currentLocal() {
          if (!isDone && at === 'local' && asked === question) {
            isDone = true;
            void act?.(refWorld, ctx);
          }
          return rawOwner.currentLocal();
        },
      });
    },
    wrapStopped(base) {
      const inner = wrapStopped ? wrapStopped(base, () => refWorld) : base;
      return () => {
        if (asked !== null) { asked++; events.push('stop?'); }
        if (onAcquire || isDone || at === 'read' || at === 'local' || asked !== question) return inner();
        if (at === 'question') { isDone = true; act?.(refWorld, ctx); }
        if (answer) return answer(refWorld, ctx);
        const given = inner();
        if (at === 'answer') { isDone = true; act?.(refWorld, ctx); }
        return given;
      };
    },
  });
  refWorld = world.world;
  const { anchored } = world;
  if (from === 'claim') {
    refWorld.on('guard.claimPreparedWrite', async runClaim => {
      const out = await runClaim();
      start();
      return out;
    });
  } else if (from) {
    atWalletRecord(t.mock, 'native', from, start);
  }
  if (fails) atWalletRecord(t.mock, 'native', fails, () => {}, { fails: true });
  return { world: refWorld, anchored, events, isReached: () => isDone };
}

describe('payment barrier checks F1 through F19', () => {
  test('F1, queued connection replacement before payment pass runs first and refuses before signing', async t => {
    const order = [];
    // A replacement comes from outside the effect pass. The transport's own reads share the pass's lease.
    const runOutside = AsyncLocalStorage.snapshot();
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'claim',
      async onAcquire(owner, _w, ctx) {
        if (order.length > 0) return;
        ctx.markDone();
        order.push('hold');
        const held = await owner.acquireConnectionFence();
        const queued = runOutside(() => owner.acquireConnectionFence()).then(
          () => { order.push('acquired-unexpected'); },
          error => { order.push(`queued:${error?.code}`); },
        );
        order.push('close');
        owner.close();
        held.release();
        await queued;
      },
    });
    const res = await world.pay(anchored);
    assert.deepEqual([isReached(), order[0], order[1]], [true, 'hold', 'close']);
    assert.equal(order[2], 'queued:transport_closed');
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
    assert.equal(await nextFence(world.owner), 'transport_closed');
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), []);
  });

  test('F1 direct effect boundary rejects a stale binding after queued replacement on paid native op', async () => {
    const { boundary, fence, records, events, operation, setLocal } = await directPaymentBoundary();
    let signs = 0;
    const replacement = boundary.replaceConnection(async () => {
      events.push('replace:run');
      setLocal({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'pay-barrier-direct', connectionId: 'conn-2' });
    });
    const pass = boundary.signPass(operation, async () => { signs++; return new Uint8Array([1, 2, 3]); });
    await replacement;
    await assert.rejects(pass, error => error?.code === 'tp1_local_binding_changed');
    assert.equal(fence.connectionGeneration, 1);
    assert.deepEqual([signs, records.length], [0, 0]);
  });

  test('F2, connection closes while the payment page is open', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      whileOpen(current) { void current.owner.close(); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
    assert.equal(await nextFence(world.owner), 'transport_closed');
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), []);
  });

  test('F3, stop raised while the payment page is open', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      whileOpen(current) { current.raise(MARKERS.STOP); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.ok(['writes_stopped', 'buyer_operation_refused'].includes(res.value?.outcome?.cause), JSON.stringify(res.value?.outcome));
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
    assert.equal(await nextFence(world.owner), true);
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), []);
  });

  test('F4, connection closes during the pre-sign authority read of payment', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'claim',
      question: 1,
      at: 'read',
      act(current) { void current.owner.close(); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
    assert.equal(await nextFence(world.owner), 'transport_closed');
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), []);
  });

  test('F5, connection closes during the post-sign authority read of payment', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'signed',
      question: 1,
      at: 'read',
      act(current) { void current.owner.close(); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 0, 0]);
    assert.equal(await nextFence(world.owner), 'transport_closed');
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), ['signed', 'signed-held unavailable']);
  });

  test('F6, STOP raised during the post-sign authority read of payment', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'signed',
      question: 1,
      at: 'read',
      act(current) { current.raise(MARKERS.STOP); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 0, 0]);
    assert.equal(await nextFence(world.owner), true);
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), ['signed', 'signed-held writes_stopped']);
  });

  test('F7 and F8, stop after payment dispatch intent withholds send and stays held after restart and clear', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'dispatch-started',
      question: 1,
      at: 'answer',
      act(current) { current.raise(MARKERS.STOP); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 1, 0]);
    assert.equal(await nextFence(world.owner), true);
    const savedBefore = await world.saved(anchored.id);
    assert.equal(savedBefore.entry.payment, 'issued');
    checkExecutedOrder(savedBefore);
    assert.deepEqual(savedBefore.held, ['payment']);
    await world.close();
    const recordsBefore = await world.records();
    assert.deepEqual(statesOf(recordsBefore, 'native'), [...CONFIRMED_NATIVE, 'dispatch-withheld writes_stopped']);

    // F8: restart on same files, clear STOP, verify passive readback and repeat attempts send nothing.
    const reopened = await createPayBarrierWorld(t, { home: world.home, allowAnchorHold: true });
    reopened.clear(MARKERS.STOP);
    for (let round = 0; round < 2; round++) {
      const status = await settle(reopened.buyer.status(anchored.id));
      assert.equal(status.code, null);
      assert.notEqual(status.value?.status, 'settled_verified');
      const again = await reopened.pay(anchored);
      assert.notEqual(again.value?.status, 'settled_verified');
    }
    await later(50);
    assert.deepEqual([reopened.sigs.transactions, reopened.node.broadcasts], [0, 0]);
    await reopened.close();
    assert.deepEqual(await reopened.records(), recordsBefore);
  });

  test('F7, connection closes after payment dispatch intent withholds send', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'dispatch-started',
      question: 1,
      at: 'answer',
      act(current) { void current.owner.close(); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 1, 0]);
    assert.equal(await nextFence(world.owner), 'transport_closed');
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), [...CONFIRMED_NATIVE, 'dispatch-withheld transport_closed']);
  });

  test('F7, invalidated reservation after payment dispatch intent withholds send and retains liability', async t => {
    let invalidated = false;
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'dispatch-started',
      question: 1,
      at: 'question',
      act() { invalidated = true; },
    });
    world.on('lane.egressAllowed', (run, req) => {
      if (invalidated && req.stage === 'payment') {
        throw Object.assign(new Error('purchase_reservation_invalid'), { code: 'purchase_reservation_invalid' });
      }
      return run();
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 1, 0]);
    assert.equal(await nextFence(world.owner), true);
    const saved = await world.saved(anchored.id);
    assert.equal(saved.entry.payment, 'issued');
    checkExecutedOrder(saved);
    assert.deepEqual(saved.held, ['payment']);
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), [...CONFIRMED_NATIVE, 'dispatch-unknown effect_failed']);
  });

  test('F9, failed dispatch-withheld append leaves dispatch-started without fabricating withheld record', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'dispatch-started',
      question: 1,
      act(current) { current.raise(MARKERS.STOP); },
      fails: 'dispatch-withheld',
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 1, 0]);
    assert.equal(await nextFence(world.owner), true);
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), [...CONFIRMED_NATIVE]);
  });

  test('F10, replacement requested during fenced payment pass waits until bound connection completes once', async t => {
    const order = [];
    const runOutside = AsyncLocalStorage.snapshot();
    let replacement = null;
    let boundId = null;
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'dispatch-started',
      question: 1,
      at: 'answer',
      act(current) {
        const owner = current.owner;
        boundId = owner.currentLocal().connectionId;
        order.push('replace-queued');
        replacement = runOutside(() => owner.acquireConnectionFence().then(lease => {
          order.push(`replace-acquired:${owner.currentLocal().connectionId}`);
          owner.close();
          lease.release();
        }));
      },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.equal(order[0], 'replace-queued');
    await replacement;
    assert.equal(order[1], `replace-acquired:${boundId}`);
    assert.ok(['settled_verified', 'payment_handoff'].includes(res.value?.status), res.value?.status);
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 1, 1]);
    assert.equal(await nextFence(world.owner), 'transport_closed');
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), [...CONFIRMED_NATIVE, 'dispatch-acknowledged']);
  });

  test('F11, stop and authority read past deadline before sign, after sign, and after intent on payment', async t => {
    const rows = [
      { label: 'stop before sign', from: 'claim', question: 2, at: 'question', expectedSigs: 0, expectedBroadcasts: 0, statePrefix: null },
      { label: 'authority after sign', from: 'signed', question: 1, at: 'local', expectedSigs: 1, expectedBroadcasts: 0, statePrefix: 'confirm-unknown' },
      { label: 'stop after intent', from: 'dispatch-started', question: 1, at: 'question', expectedSigs: 1, expectedBroadcasts: 0, statePrefix: 'dispatch-unknown' },
    ];
    for (const row of rows) {
      await t.test(row.label, async t2 => {
        const { world, anchored, isReached } = await payBarrierWorld(t2, {
          from: row.from,
          question: row.question,
          at: row.at,
          act(current) { current.advance(PASS_WINDOW_MS + 1); },
        });
        const res = await world.pay(anchored);
        assert.equal(isReached(), true);
        assert.notEqual(res.value?.status, 'settled_verified');
        assert.equal(world.sigs.transactions, row.expectedSigs);
        assert.equal(world.node.broadcasts, row.expectedBroadcasts);
        assert.equal(await nextFence(world.owner), true);
        await world.close();
        const native = statesOf(await world.records(), 'native');
        if (!row.statePrefix) assert.deepEqual(native, []);
        else assert.ok(native.at(-1)?.startsWith(row.statePrefix), `expected ${row.statePrefix}, got ${JSON.stringify(native)}`);
      });
    }

    const pendingStop = deferred();
    const stopHarness = await directPaymentBoundary({ stopped: () => pendingStop.promise });
    let signs = 0;
    const stopResult = settle(stopHarness.boundary.signPass(stopHarness.operation, async () => { signs++; return new Uint8Array([1]); }));
    await new Promise(resolve => setImmediate(resolve));
    await stopHarness.clock.advance(AUTHORITY_READ_DEADLINE_MS);
    assert.equal((await stopResult).code, 'stop_check_timeout');
    pendingStop.resolve(false);
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([signs, stopHarness.records.length], [0, 0]);
  });

  test('F12, stale completion after fence loss changes neither history nor counts on paid native op', async () => {
    const harness = await directPaymentBoundary();
    const lateSign = deferred();
    const attempt = settle(harness.boundary.signPass(harness.operation, () => lateSign.promise));
    await new Promise(resolve => setImmediate(resolve));
    await harness.clock.advance(AUTHORITY_READ_DEADLINE_MS);
    assert.equal((await attempt).code, 'eb_sign_timeout');
    const before = structuredClone(harness.records);
    lateSign.resolve(new Uint8Array([9, 9, 9]));
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(harness.records, before);
    assert.equal(
      harness.events.filter(event => event === 'fence:acquire').length,
      harness.events.filter(event => event === 'fence:release').length,
    );
  });

  test('F13, stop inside the last pre-sign authority read of payment refuses before signing', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'claim',
      question: 1,
      at: 'read',
      act(current) { current.raise(MARKERS.STOP); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
    assert.equal(await nextFence(world.owner), true);
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), []);
  });

  test('F14 and F17, closing Approval 2 during final pre-sign read refuses before signing', async t => {
    for (const [label, question, at] of [['earlier read', 1, 'question'], ['final read', 1, 'read']]) {
      await t.test(label, async t2 => {
        let liveOwner = null;
        const { world, anchored, isReached } = await payBarrierWorld(t2, {
          from: 'claim',
          question,
          at,
          async act(current) {
            await current.guard.closeBinding(liveOwner, { purchaseId: anchored.id, approval: 2, reason: 'withdrawn' });
          },
        });
        world.on('guard.beginStep', (run, owner, ...rest) => {
          liveOwner = owner;
          return run(owner, ...rest);
        });
        const res = await world.pay(anchored);
        assert.equal(isReached(), true);
        assert.notEqual(res.value?.status, 'settled_verified');
        assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
        assert.equal(await nextFence(world.owner), true);
        await world.close();
        assert.deepEqual(statesOf(await world.records(), 'native'), []);
      });
    }
  });

  test('F15, changed retained payment bytes or stale revision refused on explicit same-process resume', async () => {
    let revision = 1;
    const harness = await directPaymentBoundary({ currentRevision: () => revision });
    const op = { ...harness.operation, k1Rev: 1 };
    const artifact = await harness.boundary.signPass(op, async () => new Uint8Array([1, 2, 3, 4]));
    const before = structuredClone(harness.records);
    let sends = 0;
    await assert.rejects(
      harness.boundary.dispatchPass({ ...artifact, artifactHash: '0'.repeat(64) }, async () => { sends++; }, { explicit: true }),
      error => error?.code === 'eb_history_unavailable',
    );
    assert.deepEqual([sends, harness.records], [0, before]);
    revision = 2;
    await assert.rejects(
      harness.boundary.dispatchPass(artifact, async () => { sends++; }, { explicit: true }),
      error => error?.code === 'context_admission_closed',
    );
    assert.equal(sends, 0);
    assert.deepEqual(
      harness.records.slice(before.length).map(({ state, cause }) => [state, cause?.code]),
      [['dispatch-started', undefined], ['dispatch-withheld', 'context_admission_closed']],
    );
  });

  test('F16, reconnect inside final pre-sign stop read of payment refuses before signing', async t => {
    const { world, anchored, isReached } = await payBarrierWorld(t, {
      from: 'claim',
      question: 2,
      at: 'answer',
      act(current) { void current.owner.close(); },
    });
    const res = await world.pay(anchored);
    assert.equal(isReached(), true);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
    assert.equal(await nextFence(world.owner), 'transport_closed');
    await world.close();
    assert.deepEqual(statesOf(await world.records(), 'native'), []);
  });

  test('F18, thrown, non-boolean, and promise stop answers refuse before payment signing or confirmation', async t => {
    for (const [label, fn] of [
      ['throws', () => { throw new Error('stop boom'); }],
      ['non-boolean', () => 'open'],
    ]) {
      await t.test(`before sign: ${label}`, async t2 => {
        const { world, anchored, isReached } = await payBarrierWorld(t2, {
          from: 'claim',
          question: 2,
          answer: fn,
        });
        const res = await world.pay(anchored);
        assert.equal(isReached(), true);
        assert.notEqual(res.value?.status, 'settled_verified');
        assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
        assert.equal(await nextFence(world.owner), true);
        await world.close();
        assert.deepEqual(statesOf(await world.records(), 'native'), []);
      });
    }

    await t.test('before confirmTx: promise answer records confirm-unknown', async t2 => {
      const { world, anchored, isReached } = await payBarrierWorld(t2, {
        from: 'confirm-started',
        question: 4,
        answer: () => Promise.resolve(false),
      });
      const res = await world.pay(anchored);
      assert.equal(isReached(), true);
      assert.notEqual(res.value?.status, 'settled_verified');
      assert.deepEqual([world.sigs.transactions, world.node.confirms, world.node.broadcasts], [1, 0, 0]);
      assert.equal(await nextFence(world.owner), true);
      await world.close();
      assert.deepEqual(statesOf(await world.records(), 'native'), ['signed', 'confirm-started', 'confirm-unknown effect_failed']);
    });
  });

  test('F19, closing authorization revision after withholding payment keeps revision closed', async () => {
    let revision = 1;
    let isStopped = false;
    const harness = await directPaymentBoundary({ stopped: () => isStopped, currentRevision: () => revision });
    const op = { ...harness.operation, k1Rev: 1 };
    const artifact = await harness.boundary.signPass(op, async () => new Uint8Array([5, 6, 7]));
    isStopped = true;
    await assert.rejects(
      harness.boundary.dispatchPass(artifact, async () => { assert.fail('must not send while stopped'); }),
      error => error?.code === 'writes_stopped',
    );
    const before = structuredClone(harness.records);
    let sends = 0;
    isStopped = false;
    revision = 2;
    await assert.rejects(
      harness.boundary.dispatchPass(artifact, async () => { sends++; }, { explicit: true }),
      error => error?.code === 'context_admission_closed',
    );
    assert.equal(sends, 0);
    assert.deepEqual(harness.records.slice(0, before.length), before);
    assert.deepEqual(
      harness.records.slice(before.length).map(({ state, cause }) => [state, cause?.code]),
      [['dispatch-started', undefined], ['dispatch-withheld', 'context_admission_closed']],
    );
  });
});

describe('nine crash cuts of a payment retain exact signed bytes, history, reservation and claim', () => {
  const CONFIRMED = ['p1 signed', 'p1 confirm-started', 'p1 confirm-acknowledged'];
  const STARTED = [...CONFIRMED, 'p2 signed', 'p2 dispatch-started'];
  const CUTS = {
    'P1, kill after payment signature and before its record': { kill: 'signature', records: [], sigs: 1, confirms: 0, broadcasts: 0 },
    'P2, disk refuses payment signed record': { record: ['signed', () => {}, { fails: true }], records: [], sigs: 1, confirms: 0, broadcasts: 0 },
    'P3, kill after payment signed record': { kill: 'signed', records: ['p1 signed'], sigs: 1, confirms: 0, broadcasts: 0 },
    'P4, stop after payment signed record': { record: ['signed', w => w.raise(MARKERS.STOP)], records: ['p1 signed', 'p1 signed-held writes_stopped'], sigs: 1, confirms: 0, broadcasts: 0 },
    'P5, kill after payment dispatch-started record': { kill: 'dispatch-started', records: STARTED, sigs: 1, confirms: 1, broadcasts: 0 },
    'P6, payment broadcast records bytes then loses reply': { lose: 'broadcastTx', records: [...STARTED, 'p2 dispatch-unknown effect_failed'], sigs: 1, confirms: 1, broadcasts: 1 },
    'P7, kill after payment broadcast before acknowledgement': { kill: 'send', records: STARTED, sigs: 1, confirms: 1, broadcasts: 1 },
    'P8, kill after confirm acknowledgement before dispatch intent': { kill: 'confirm-acknowledged', records: CONFIRMED, sigs: 1, confirms: 1, broadcasts: 0 },
    'P9, payment confirmTx loses reply': { lose: 'confirmTx', records: ['p1 signed', 'p1 confirm-started', 'p1 confirm-unknown effect_failed'], sigs: 1, confirms: 1, broadcasts: 0 },
  };

  for (const [name, cut] of Object.entries(CUTS)) {
    test(name, async t => {
      const tpl = await getTpl();
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'pay-crash-')));
      cpSync(tpl.dir, home, { recursive: true, filter: src => !/(?:^|\/)holders(?:\/|$)|(\.lock|lease|\.wal|\.shm)$/i.test(src) });
      chmodTree(home);
      t.after(() => rmSync(home, { recursive: true, force: true }));

      let meta;
      if (cut.kill) {
        const outFile = join(home, 'crash-out.json');
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const [signal, stderr] = await new Promise(resolve => execFile(
          process.execPath,
          [CRASH_CHILD, cut.kill, home, tpl.id, String(tpl.priceOs), String(tpl.deadlineAt), String(tpl.startAt), outFile],
          { env, timeout: 60_000, signal: t.signal },
          (error, _stdout, err) => resolve([error?.signal ?? error, err]),
        ));
        assert.equal(signal, 'SIGKILL', stderr);
        meta = JSON.parse(readFileSync(outFile, 'utf8'));
      } else {
        const world = await createPayBarrierWorld(t, {
          home,
          startAt: tpl.startAt,
          allowAnchorHold: true,
          onNode: cut.lose ? extra => { if (extra === cut.lose) throw new TypeError('fetch failed'); } : undefined,
        });
        if (cut.record) {
          const [state, act, how] = cut.record;
          atWalletRecord(t.mock, 'native', state, () => act(world), how);
        }
        const res = await world.pay({ id: tpl.id, priceOs: tpl.priceOs, deadlineAt: tpl.deadlineAt });
        assert.equal(res.code, null, res.message);
        if (cut.lose !== 'broadcastTx') assert.notEqual(res.value?.status, 'settled_verified');
        meta = {
          signed: { transactions: world.sigs.transactions, given: world.sigs.given },
          node: { confirms: world.node.confirms, broadcasts: world.node.broadcasts },
        };
        await world.close();
      }

      assert.deepEqual([meta.signed.transactions, meta.node.confirms, meta.node.broadcasts], [cut.sigs, cut.confirms, cut.broadcasts]);

      // Check lock file for killed runs before reopening.
      const lockFile = join(home, 'keys', 'buyer.keystore.purchase-lock');
      assert.equal(existsSync(lockFile), Boolean(cut.kill), 'killed child leaves its purchase lock');
      if (cut.kill) {
        await assert.rejects(
          () => createPayBarrierWorld(t, { home, startAt: tpl.startAt, allowAnchorHold: true }),
          err => err?.code === 'journal_locked',
          'reopening while the dead process lock stands refuses',
        );
        rmSync(lockFile);
      }

      const reopened = await createPayBarrierWorld(t, { home, startAt: tpl.startAt, allowAnchorHold: true });
      const beforeRecords = await reopened.records();
      const native = beforeRecords.filter(({ kind }) => kind === 'native');
      assert.deepEqual(passStatesOf(beforeRecords, 'native'), cut.records);
      if (cut.records.includes('p1 signed')) {
        const signed = native.filter(({ state }) => state === 'signed').map(({ bytes }) => JSON.parse(Buffer.from(bytes, 'base64')));
        assert.ok(signed.length >= 1, 'signed bytes retained');
        assert.equal(signed[0].signature.data.replace('0x', ''), meta.signed.given[0]);
      }
      const savedBefore = await reopened.saved(tpl.id);
      checkExecutedOrder(savedBefore);
      if (cut.lose === 'broadcastTx') {
        assert.deepEqual(savedBefore.held, [], 'payment reservation freed only on verified settlement');
        assert.equal(savedBefore.entry.payment, 'done');
        assert.deepEqual(savedBefore.slots, {});
        const archived = await reopened.journal.withLock(owner => reopened.journal.archivedApproval(owner, tpl.id));
        const payment = archived.useIntents['2:payment'];
        assert.deepEqual([payment.writeState, payment.closed, archived.approvals[2].closed], ['issued', true, true]);
      } else {
        assert.deepEqual(savedBefore.held, ['payment'], 'the payment stays reserved');
        assert.equal(savedBefore.entry.payment, 'issued', 'claim remains issued');
        assert.equal(savedBefore.slots['2:payment'].writeState, 'issued', 'slot remains issued');
      }

      // Reopen / passive status checks send nothing.
      const status = await settle(reopened.buyer.status(tpl.id));
      assert.equal(status.code, null);
      if (cut.lose !== 'broadcastTx') assert.notEqual(status.value?.status, 'settled_verified');
      await later(50);
      assert.deepEqual([reopened.sigs.transactions, reopened.node.confirms, reopened.node.broadcasts], [0, 0, 0]);
      await reopened.close();
      assert.deepEqual(await reopened.records(), beforeRecords);
    });
  }
});
