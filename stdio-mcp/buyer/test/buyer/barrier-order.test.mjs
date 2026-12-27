// Barrier-order checks on the order and Start path.
// Payment rows are left to a separate suite.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, test } from 'node:test';
import { forget, observed, settle } from '../helpers/factory-world.mjs';
import {
  barrierWorld, buy, codeOf, CONFIRMED, connection, deferred, directBoundary,
  effectsOf, later, nextPass, read, statesOf, stop, UNKNOWN,
} from '../helpers/barrier-world.mjs';

const nodeWalletUrl = import.meta.resolve('@kynesyslabs/dacs-client/node-wallet');
const { AUTHORITY_READ_DEADLINE_MS } = await import(new URL('../public-admission.mjs', nodeWalletUrl));
const PASS_WINDOW_MS = 10_000;

test.beforeEach(forget);

describe('order and Start barrier checks', () => {
  test('a queued replacement before the pass runs first and refuses before signing', async t => {
    const order = [];
    const { world, isReached } = await barrierWorld(t, {
      from: 'yes',
      async onAcquire(owner, _w, ctx) {
        if (order.length > 0) return;
        ctx.markDone();
        order.push('hold');
        const held = await owner.acquireConnectionFence();
        const queued = owner.acquireConnectionFence().then(
          () => { order.push('acquired-unexpected'); },
          error => { order.push(`queued:${error?.code}`); },
        );
        order.push('close');
        owner.close();
        held.release();
        await queued;
      },
    });
    const { left } = await buy(world);
    assert.deepEqual([isReached(), order, left[0], left[1]], [true, ['hold', 'close', 'queued:transport_closed'], 'purchase_composition_closed', [0, 0, 0, 0]]);
    assert.equal(await nextPass(), 'transport_closed');
    await world.closeServer();
    assert.deepEqual([statesOf(await world.records(), 'signature'), statesOf(await world.records(), 'create'), world.effects().requests], [[], [], 0]);
  });

  test('direct effect boundary rejects a stale binding after a queued connection replacement', async () => {
    const { boundary, fence, records, events, operation, setLocal } = await directBoundary();
    let signs = 0;
    const replacement = boundary.replaceConnection(async () => {
      events.push('replace:run');
      setLocal({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'test-barrier', connectionId: 'conn-2' });
    });
    const pass = boundary.signPass(operation, async () => { signs++; return new Uint8Array([1, 2, 3]); });
    await replacement;
    await assert.rejects(pass, error => error?.code === 'tp1_local_binding_changed');
    assert.equal(fence.connectionGeneration, 1);
    assert.deepEqual([signs, records.length], [0, 0]);
    assert.ok(events.indexOf('replace:run') >= 0);
  });

  test('a replacement requested during a fenced pass waits until the original connection completes once', async t => {
    const order = [];
    const runOutside = AsyncLocalStorage.snapshot();
    let replacement = null;
    let boundId = null;
    const { world, isReached } = await barrierWorld(t, {
      from: 'dispatch-started',
      question: 1,
      at: 'answer',
      act() {
        const owner = connection();
        boundId = owner.currentLocal().connectionId;
        order.push('replace-queued');
        replacement = runOutside(() => owner.acquireConnectionFence().then(lease => {
          order.push(`replace-acquired:${owner.currentLocal().connectionId}`);
          owner.close();
          lease.release();
        }));
      },
    });
    const { answer, left } = await buy(world);
    assert.equal(isReached(), true);
    assert.equal(order[0], 'replace-queued');
    await replacement;
    assert.equal(order[1], `replace-acquired:${boundId}`);
    assert.ok(['awaiting_approval', 'agreement_pending'].includes(answer.status), answer.status);
    assert.deepEqual(left[1], [8, 1, 1, 1]);
    assert.equal(await nextPass(), 'transport_closed');
    await world.closeServer();
    assert.deepEqual(statesOf(await world.records(), 'create'), ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-acknowledged']);
  });

  const TIMEOUT_ROWS = [
    {
      name: 'F11, stop check passes its deadline before signing',
      from: 'yes', question: 4, at: 'question',
      act: (_w, ctx) => { ctx.advanceClock(PASS_WINDOW_MS + 1); },
      code: 'wallet_signature_refused', effects: [0, 0, 0, 0], kind: 'signature', records: [],
    },
    {
      name: 'F11, authority read passes its deadline before signing',
      from: 'yes', question: 3, at: 'local',
      act: (_w, ctx) => { ctx.advanceClock(PASS_WINDOW_MS + 1); },
      code: 'wallet_signature_refused', effects: [0, 0, 0, 0], kind: 'signature', records: [],
    },
    {
      name: 'F11, stop check passes its deadline after signing',
      from: 'signed', question: 1, at: 'question',
      act: (_w, ctx) => { ctx.advanceClock(PASS_WINDOW_MS + 1); },
      code: 'ended_record_unknown', effects: [7, 1, 0, 0], kind: 'create', records: ['signed', 'signed-held stop_check_timeout'],
    },
    {
      name: 'F11, authority read passes its deadline after signing',
      from: 'signed', question: 1, at: 'local',
      act: (_w, ctx) => { ctx.advanceClock(PASS_WINDOW_MS + 1); },
      code: 'ended_record_unknown', effects: [7, 1, 0, 0], kind: 'create', records: ['signed', 'signed-held tp1_authority_timeout'],
    },
    {
      name: 'F11, stop check passes its deadline after intent',
      from: 'dispatch-started', question: 1, at: 'question',
      act: (_w, ctx) => { ctx.advanceClock(PASS_WINDOW_MS + 1); },
      code: UNKNOWN, effects: [8, 1, 1, 0], kind: 'create', records: [...CONFIRMED, 'dispatch-withheld writes_stopped'],
    },
    {
      name: 'F11, authority read passes its deadline after intent',
      from: 'dispatch-started', question: 1, at: 'local',
      act: (_w, ctx) => { ctx.advanceClock(PASS_WINDOW_MS + 1); },
      code: UNKNOWN, effects: [8, 1, 1, 0], kind: 'create', records: [...CONFIRMED, 'dispatch-withheld unavailable'],
    },
  ];
  for (const row of TIMEOUT_ROWS) test(row.name, async t => {
    const { world, isReached } = await barrierWorld(t, row);
    const { left, purchaseId } = await buy(world);
    assert.deepEqual([isReached(), left[0], left[1]], [true, row.code, row.effects]);
    assert.equal(await nextPass(), true);
    await world.closeServer();
    if (row.kind === 'signature') {
      assert.deepEqual(statesOf(await world.records(), 'create'), []);
    } else {
      assert.equal(statesOf(await world.records(), 'create')[0], row.records[0]);
      assert.equal(statesOf(await world.records(), 'create').length, row.records.length);
      assert.ok(statesOf(await world.records(), 'create').at(-1).startsWith(row.records.at(-1).split(' ')[0]));
      if (row.code === 'ended_record_unknown') {
        const before = await world.records(), reserved = world.reserved(), links = world.links.length;
        assert.deepEqual(statesOf(before, 'create'), row.records);
        assert.deepEqual(reserved.map(({ stage, released }) => [stage, released]).sort(), [['anchor', false], ['payment', false]]);
        const again = await buy(world);
        assert.deepEqual([again.purchaseId, ...again.left], [purchaseId, row.code, row.effects, 2]);
        const resumed = read(await again.call('dacs_buy', { purchaseId }));
        assert.deepEqual([resumed.purchaseId, codeOf(resumed), resumed.status], [purchaseId, row.code, 'cancelled']);
        await world.closeServer();
        assert.deepEqual([world.links.length, effectsOf(world), await world.records(), world.reserved()], [links, row.effects, before, reserved]);
      }
    }
  });

  test('direct effect boundary ignores a stop answer that comes after its deadline', async () => {
    const pendingStop = deferred();
    const stopHarness = await directBoundary({ stopped: () => pendingStop.promise });
    let signs = 0;
    const stopPass = stopHarness.boundary.signPass(stopHarness.operation, async () => { signs++; return new Uint8Array([1]); });
    const stopResult = settle(stopPass);
    await new Promise(resolve => setImmediate(resolve));
    await stopHarness.clock.advance(AUTHORITY_READ_DEADLINE_MS);
    const refused = await stopResult;
    assert.equal(refused.code, 'stop_check_timeout');
    pendingStop.resolve(false);
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([signs, stopHarness.records.length], [0, 0]);
  });

  test('stdio passes reach service, opener and transport barriers, and a stale completion changes nothing', async t => {
    const { world, events } = await barrierWorld(t, { from: 'yes' });
    const { answer } = await buy(world);
    assert.equal(answer.status, 'settled_verified');
    assert.ok(observed.calls.buildPurchaseService.length >= 1);
    assert.ok(observed.calls.createStepSessionOpener.length >= 1);
    assert.ok(events.includes('stop?'));
    assert.ok(events.includes('chain'));
    assert.ok(events.includes('message signed'));
    await world.closeServer();

    const harness = await directBoundary();
    const lateSign = deferred();
    const signAttempt = settle(harness.boundary.signPass(harness.operation, () => lateSign.promise));
    await new Promise(resolve => setImmediate(resolve));
    await harness.clock.advance(AUTHORITY_READ_DEADLINE_MS);
    const timedOut = await signAttempt;
    assert.equal(timedOut.code, 'eb_sign_timeout');
    const before = structuredClone(harness.records);
    lateSign.resolve(new Uint8Array([9, 9, 9]));
    for (let turn = 0; turn < 3; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(harness.records, before);
    assert.equal(harness.events.filter(event => event === 'fence:acquire').length, harness.events.filter(event => event === 'fence:release').length);
  });

  test('changed retained bytes or a stale revision are refused on same-process resume', async t => {
    const { world, isReached } = await barrierWorld(t, { from: 'dispatch-started', question: 1, at: 'answer', act: stop });
    const { purchaseId, left, call } = await buy(world);
    assert.deepEqual([isReached(), left[0], left[1]], [true, UNKNOWN, [8, 1, 1, 0]]);
    const links = world.links.length;
    const reserved = world.reserved();
    const repeat = read(await call('dacs_buy', world.request));
    assert.equal(codeOf(repeat), 'writes_stopped');
    assert.equal(codeOf(read(await call('dacs_buy', { purchaseId }))), 'writes_stopped');
    assert.deepEqual([effectsOf(world), world.links.length, world.reserved()], [left[1], links, reserved]);
    await world.closeServer();

    let revision = 1;
    const harness = await directBoundary({ currentRevision: () => revision });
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
    assert.deepEqual(harness.records.slice(0, before.length), before);
    assert.deepEqual(
      harness.records.slice(before.length).map(({ state, cause }) => [state, cause?.code]),
      [['dispatch-started', undefined], ['dispatch-withheld', 'context_admission_closed']],
    );
  });

  for (const [label, question, at] of [
    ['during the earlier pre-sign authority read', 2, 'read'],
    ['during the final pre-sign authority read', 3, 'read'],
  ]) test(`F17, consuming approval ${label} refuses before signing`, async t => {
    let journal = null;
    let guard = null;
    const { world, isReached } = await barrierWorld(t, {
      from: 'yes',
      question,
      at,
      async act() {
        const current = await journal.withLock(async owner => {
          const ids = Object.keys(journal.approvalView(owner).approvals ?? {});
          if (ids.length === 0) return null;
          return guard.closeBinding(owner, { purchaseId: ids[0], approval: 1 });
        });
        assert.ok(current);
      },
    });
    observed.change.createKeystoreWalletActions = async (real, options) => {
      const actions = await real(options);
      journal = actions.journal;
      return actions;
    };
    observed.change.createApprovalGuard = (real, options) => {
      guard = real(options);
      return guard;
    };
    const { left } = await buy(world);
    assert.deepEqual([isReached(), left[1]], [true, [0, 0, 0, 0]]);
    assert.ok(left[0] !== null);
    await world.closeServer();
    assert.deepEqual([statesOf(await world.records(), 'signature'), statesOf(await world.records(), 'create'), world.effects().requests], [[], [], 0]);
  });

  test('closing the authorization revision after withholding keeps the old revision closed and refuses same-process resume', async t => {
    let journal = null;
    let guard = null;
    const { world, isReached } = await barrierWorld(t, { from: 'dispatch-started', question: 1, at: 'answer', act: stop });
    observed.change.createKeystoreWalletActions = async (real, options) => {
      const actions = await real(options);
      journal = actions.journal;
      return actions;
    };
    observed.change.createApprovalGuard = (real, options) => {
      guard = real(options);
      return guard;
    };
    const { purchaseId, left, call } = await buy(world);
    assert.deepEqual([isReached(), left[0], left[1]], [true, UNKNOWN, [8, 1, 1, 0]]);
    const closed = await journal.withLock(owner => guard.closeBinding(owner, { purchaseId, approval: 1 }));
    assert.ok(Number.isSafeInteger(closed.revision));
    const links = world.links.length;
    const reserved = world.reserved();
    world.clear('STOP in the state folder');
    for (let round = 0; round < 2; round++) {
      const again = read(await call('dacs_buy', world.request));
      assert.equal(codeOf(again), UNKNOWN);
      assert.equal(codeOf(read(await call('dacs_buy', { purchaseId }))), UNKNOWN);
    }
    await later();
    assert.deepEqual([effectsOf(world), world.links.length, world.reserved()], [left[1], links, reserved]);
    await world.closeServer();
    assert.deepEqual(statesOf(await world.records(), 'create'), [...CONFIRMED, 'dispatch-withheld writes_stopped']);

    let revision = 1;
    let isStopped = false;
    const harness = await directBoundary({ stopped: () => isStopped, currentRevision: () => revision });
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
