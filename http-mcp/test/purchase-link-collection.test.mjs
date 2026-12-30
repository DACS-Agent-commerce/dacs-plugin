import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as installed from '@kynesyslabs/dacs-client';
import { createPurchasePoll } from '../src/portal/purchase-poll.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { OperationError } from '../src/operations.mjs';
import { paymentCalls, withCommitment } from './helpers/committed-purchase.mjs';
import { postJson, purchaseArgs, saveRow, switchOnHarness } from './helpers/switch-on-world.mjs';

const hash = 'ab'.repeat(32);
const week = 7 * 86400000;
const wallet = '0x' + 'a'.repeat(64);
const absent = { status: 404, body: { error: 'not_found', message: 'operation not found' } };

function fakeClock() {
  const timers = new Map();
  let time = 0, seq = 0;
  return {
    now: () => time,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: time + ms }); return id; },
    clearTimer: id => timers.delete(id),
    timers,
    advance(ms) {
      time += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.fn(); }
    },
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

// A client fixture admitting passive checks of open payments and paid orders awaiting delivery.
async function setup(t, portal = createPortalRouter) {
  const clock = { value: Date.now() }, now = () => clock.value, reads = [], changes = new Map(), errors = [];
  const purchaseClientNamespace = { ...installed, createPurchaseService(options) {
    const { ops } = options;
    function portalOperation(id, token) {
      const row = ops.getByHandoff(id, token);
      if (!row || (Date.parse(row.handoffExpiresAt) <= now()
        && !['payment_handoff', 'broadcast_reported', 'payment_uncertain'].includes(row.status)
        && !(row.status === 'settled_verified' && ['payment-evidenced', 'delivery-ready'].includes(row.state.protocol.stage)))) {
        throw new OperationError('not_found', 'operation not found');
      }
      return row;
    }
    const service = {
      ...installed.createPurchaseService(options), portalOperation,
      status(accountId, id, token) {
        const operation = portalOperation(id, token);
        assert.equal(operation.accountId, accountId);
        return { operation, history: ops.history(id) };
      },
      portalEvidence(id, token) {
        const row = portalOperation(id, token);
        return { protocol: { stage: row.state.protocol.stage, delivery: row.state.protocol.delivery } };
      },
      planRunning: () => false,
      async verifyDeal(args) {
        const operation = portalOperation(args.operationId, args.token);
        reads.push({ hash: args.txHash, attach: args.attachOnly, passive: options.passiveOnly });
        return changes.get(operation.id)?.(operation, reads.length) ?? { operation, verification: { outcome: 'unavailable' } };
      },
    };
    return Object.assign(service, paymentCalls(options, { portalOperation, read: args => service.verifyDeal(args) }));
  } };
  const routerFactory = options => portal({
    ...options,
    logger: {
      ...options.logger,
      error(event, fields) {
        errors.push({ event, fields });
        return options.logger?.error?.(event, fields);
      },
    },
  });
  const { h } = await switchOnHarness(t, {
    appOptions: {
      now,
      purchaseClientNamespace,
      routerFactories: { portal: routerFactory, agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter },
    },
    settings: { portalAutoAdvance: 'on' },
  });
  const { accounts, ops, purchases } = h.app.services, db = h.app.db;
  const accountId = accounts.loginWithWallet({ address: wallet, challengeId: 'test-login' }).id;
  function seed(key, status = 'payment_uncertain', stage = 'seller-committed') {
    const input = withCommitment(purchaseArgs(h, { wallet: { address: wallet } }, { key, at: now() }), now());
    input.state.protocol.stage = stage;
    const { operation: { id }, handoffToken: token } = ops.createIdempotent({ ...input, status });
    saveRow(h, { operationId: id, accountId, wallet });
    const post = (route, body = {}) => postJson(h, '/portal/api/purchase/' + id + '/' + route, { token, ...body }, { origin: h.origin });
    return { id, token, post };
  }
  const writeCount = () => db.prepare('SELECT total_changes() AS n').get().n;
  function assertIsolated(post, seedOther, expected) {
    return (async () => {
      const other = seedOther();
      const replace = db.prepare('UPDATE wallets SET address=? WHERE address=?');
      const otherWallet = '0x' + 'b'.repeat(64);
      assert.deepEqual(await post('auto/recheck', { token: other.token }), absent);
      assert.deepEqual(await post('protocol/recheck', { token: other.token }), absent);
      replace.run(otherWallet, wallet);
      assert.deepEqual(await post('auto/recheck'), absent);
      replace.run(wallet, otherWallet);
      assert.deepEqual(await post('auto/recheck'), expected);
    })();
  }
  // A check that meets the operator's stop reads on its own poll key.
  async function whileStopped(work) {
    const stop = join(h.dataDir, 'KILL');
    writeFileSync(stop, '');
    try { return await work(); } finally { unlinkSync(stop); }
  }
  return { h, db, ops, purchases, accountId, seed, reads, changes, clock, errors, writeCount, assertIsolated, whileStopped };
}

test('an overlapping report keeps both closing outcomes and leaves a later poll fresh', async () => {
  const clock = fakeClock(), poll = createPurchasePoll(clock), ends = [];
  let calls = 0;
  const work = () => { calls++; return new Promise(resolve => ends.push(resolve)); };
  const contextA = { tab: 'a' }, contextB = { tab: 'b' };
  const first = poll.poll('purchase:read', work, () => ({ stage: 'pending' }), { context: contextA });
  await tick();
  clock.advance(1000);
  assert.equal((await first).pending, true);
  let reportDone = false;
  const second = poll.report('purchase:read', work, () => ({ stage: 'saved' }), () => true, { context: contextB })
    .then(value => { reportDone = true; return value; });
  await tick();
  assert.equal(calls, 2);
  ends[0]({ stage: 'failed', verification: 'a' });
  await tick();
  assert.equal(reportDone, false);
  ends[1]({ stage: 'failed', verification: 'b' });
  assert.deepEqual(await second, { result: { stage: 'failed', verification: 'b' }, pending: false });
  const collected = [];
  poll.collect('purchase:read', (context, outcome) => { collected.push([context, outcome.value]); return outcome.value; });
  assert.deepEqual(collected, [[contextA, { stage: 'failed', verification: 'a' }], [contextB, { stage: 'failed', verification: 'b' }]]);
  const next = poll.poll('purchase:read', work, () => ({ stage: 'pending' }), { context: contextA });
  await tick();
  assert.equal(calls, 3);
  ends[2]({ stage: 'fresh' });
  assert.deepEqual(await next, { result: { stage: 'fresh' }, pending: false });
  clock.advance(30001);
  assert.equal(poll.collect('purchase:read', (_context, outcome) => outcome), null);
  assert.equal(clock.timers.size, 0);
});

test('two tabs with a report overlapping a closing check retain the check outcome and ownership rules', async t => {
  const { seed, changes, clock, ops, reads, writeCount, assertIsolated } = await setup(t);
  const { id, post } = seed('overlap-check');
  clock.value += week;
  const firstGate = Promise.withResolvers(), secondGate = Promise.withResolvers(), secondStarted = Promise.withResolvers();
  changes.set(id, (_row, count) => {
    if (count === 1) return firstGate.promise;
    secondStarted.resolve();
    return secondGate.promise;
  });
  let report;
  try {
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    report = post('report', { txHash: hash });
    assert.equal(await Promise.race([secondStarted.promise, report]), undefined);
    const operation = ops.transition(id, 'payment_uncertain', 'payment_failed');
    firstGate.resolve({ operation, verification: { outcome: 'execution_failed' } });
    await tick();
    secondGate.resolve({ operation, verification: { outcome: 'unavailable' } });
    const reported = await report;
    assert.equal(reported.status, 200);
    assert.equal(reads.length, 2);
    const beforeWrites = writeCount();
    const answer = await post('auto/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.verification],
      [200, true, 'payment_failed', { outcome: 'execution_failed' }]);
    assert.deepEqual(await post('protocol/recheck'), answer);
    assert.equal(writeCount(), beforeWrites);
    assert.equal(reads.length, 2);
    await assertIsolated(post, () => seed('other-overlap'), answer);
    assert.equal(reads.length, 2);
    clock.value += 30001;
    assert.deepEqual(await post('auto/recheck'), absent);
  } finally {
    firstGate.resolve();
    secondGate.resolve();
    await report;
  }
});

test('an overlapping report keeps its own closing outcome when the check fails', async t => {
  const { seed, changes, clock, ops, reads, writeCount } = await setup(t);
  const { id, post } = seed('overlap-report-wins');
  clock.value += week;
  const firstGate = Promise.withResolvers(), secondGate = Promise.withResolvers(), secondStarted = Promise.withResolvers();
  changes.set(id, (_row, count) => {
    if (count === 1) return firstGate.promise;
    secondStarted.resolve();
    return secondGate.promise;
  });
  let report;
  try {
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    report = post('report', { txHash: hash });
    assert.equal(await Promise.race([secondStarted.promise, report]), undefined);
    const saved = ops.transition(id, 'payment_uncertain', 'payment_failed');
    firstGate.reject(new OperationError('unavailable', 'check unavailable'));
    await tick();
    secondGate.resolve({ operation: saved, verification: { outcome: 'execution_failed' } });
    const reported = await report;
    assert.equal(reported.status, 200);
    const beforeWrites = writeCount();
    const answer = await post('auto/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.verification],
      [200, true, 'payment_failed', { outcome: 'execution_failed' }]);
    assert.deepEqual(await post('protocol/recheck'), answer);
    assert.equal(writeCount(), beforeWrites);
    assert.equal(reads.length, 2);
  } finally {
    firstGate.resolve();
    secondGate.resolve();
    await report;
  }
});

test('a report on a live link that meets a running check waits for it and then reaches the client', async t => {
  const { seed, changes, reads } = await setup(t);
  const { id, post } = seed('live-overlap'), gate = Promise.withResolvers();
  changes.set(id, (operation, count) => count === 1 ? gate.promise : { operation, verification: { outcome: 'unavailable' } });
  let report;
  try {
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    report = post('report', { txHash: hash });
    await sleep(600);
    assert.equal(reads.length, 1, 'the report waits for the check');
    gate.resolve(null);
    const answer = await report;
    assert.deepEqual([answer.status, answer.body.verification.outcome], [200, 'unavailable']);
    assert.deepEqual(reads.map(read => read.hash), [undefined, hash], 'its hash reaches the client');
  } finally {
    gate.resolve(null);
    await report;
  }
});

test('a report on a live link is refused, not answered as taken, when the check runs on', async t => {
  const { seed, changes, reads, db } = await setup(t);
  const { id, post } = seed('live-busy'), gate = Promise.withResolvers();
  changes.set(id, (operation, count) => count === 1 ? gate.promise : { operation, verification: { outcome: 'unavailable' } });
  try {
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    const refused = await post('report', { txHash: hash });
    assert.deepEqual([refused.status, refused.body.error], [409, 'report_busy']);
    assert.equal(reads.length, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0);
    gate.resolve(null);
    await tick();
    assert.equal((await post('report', { txHash: hash })).status, 200, 'the same report is taken later');
    assert.equal(reads.at(-1).hash, hash);
  } finally { gate.resolve(null); }
});

test('a check begun while the link is live remains collectible after expiry', async t => {
  const { seed, changes, clock, ops, reads, writeCount, assertIsolated } = await setup(t);
  const { id, post } = seed('live-to-closed');
  const gate = Promise.withResolvers();
  changes.set(id, () => gate.promise);
  try {
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    clock.value += week;
    const operation = ops.transition(id, 'payment_uncertain', 'payment_failed');
    gate.resolve({ operation, verification: { outcome: 'execution_failed' } });
    await tick();
    const beforeWrites = writeCount();
    const answer = await post('auto/recheck');
    // The live reader checks admission again after expiry, so the kept answer carries saved state and null verification.
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.verification],
      [200, true, 'payment_failed', null]);
    assert.deepEqual(await post('protocol/recheck'), answer);
    assert.equal(writeCount(), beforeWrites);
    assert.equal(reads.length, 1);
    await assertIsolated(post, () => seed('other-live-closed'), answer);
    assert.equal(reads.length, 1);
    clock.value += 30001;
    assert.deepEqual(await post('auto/recheck'), absent);
  } finally {
    gate.resolve();
  }
});

test('a verified closing result on one poll key takes precedence over an error on the other', async t => {
  const { seed, changes, clock, ops, db, reads, writeCount, assertIsolated, whileStopped } = await setup(t);
  const { id, post } = seed('error-vs-verified', 'settled_verified', 'payment-evidenced');
  const firstGate = Promise.withResolvers(), secondGate = Promise.withResolvers();
  changes.set(id, (_row, count) => count === 1 ? firstGate.promise : secondGate.promise);
  try {
    // Live check starts under the plain purchase key.
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    // An elapsed check that meets the stop starts under the read-only key.
    clock.value += week;
    assert.equal((await whileStopped(() => post('auto/recheck'))).body.poll.pending, true);
    db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.stage', 'delivered') WHERE id = ?").run(id);
    const saved = ops.getByHandoff(id, ops.handoffTokenFor(id));
    firstGate.reject(new OperationError('unavailable', 'check unavailable'));
    secondGate.resolve({ operation: saved, verification: { outcome: 'verified' } });
    await tick();
    const beforeWrites = writeCount();
    const answer = await post('auto/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.evidence?.protocol.stage, answer.body.verification],
      [200, true, 'delivered', { outcome: 'verified' }]);
    assert.deepEqual(await post('protocol/recheck'), answer);
    assert.equal(writeCount(), beforeWrites);
    assert.equal(reads.length, 2);
    await assertIsolated(post, () => seed('other-verified'), answer);
    assert.equal(reads.length, 2);
  } finally {
    firstGate.resolve();
    secondGate.resolve();
  }
});

// Both checks answer with the saved final row, each under its own poll key.
async function twoSettledChecks(t, key, verifications) {
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let count = 0;
  const world = await setup(t, options => createPortalRouter({
    ...options,
    purchases: { ...options.purchases, verifyDeal: () => gates[count++].promise },
  }));
  const { seed, clock, ops, db, whileStopped } = world, { id, post } = seed(key, 'settled_verified', 'payment-evidenced');
  assert.equal((await post('auto/recheck')).body.poll.pending, true);
  clock.value += week;
  assert.equal((await whileStopped(() => post('auto/recheck'))).body.poll.pending, true);
  assert.equal(count, 2);
  db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.stage', 'delivered') WHERE id = ?").run(id);
  const operation = ops.getByHandoff(id, ops.handoffTokenFor(id));
  gates.forEach((gate, at) => gate.resolve({ operation, verification: verifications[at] }));
  await tick();
  return { ...world, post };
}

test('a verified closing result takes precedence over an unavailable one that carries the same saved state', async t => {
  const { post, writeCount, seed, assertIsolated } = await twoSettledChecks(t, 'unavailable-vs-verified', [{ outcome: 'unavailable' }, { outcome: 'verified' }]);
  const beforeWrites = writeCount();
  const answer = await post('auto/recheck');
  assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.evidence?.protocol.stage, answer.body.verification],
    [200, true, 'delivered', { outcome: 'verified' }]);
  assert.deepEqual(await post('protocol/recheck'), answer);
  assert.equal(writeCount(), beforeWrites);
  await assertIsolated(post, () => seed('other-unavailable'), answer);
});

test('a closing answer names no time of a next check', async t => {
  const { post } = await twoSettledChecks(t, 'no-next-check', [{ outcome: 'unavailable', retryAfterMs: 5000 }, { outcome: 'recheck_paused', retryAfterMs: 5000 }]);
  const answer = await post('protocol/recheck');
  assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.verification], [200, true, { outcome: 'unavailable' }]);
  assert.deepEqual(await post('auto/recheck'), answer);
});

const faultLine = route => ({ event: 'portal_error', fields: { path: '/portal/api/purchase/:id/' + route, message: 'portal_internal_error' } });

test('a fault of a check that is collected later logs its template and code once', async t => {
  for (const [key, fault, lines] of [['late-fault', new Error('TEST check fault'), 1], ['late-refusal', new OperationError('unavailable', 'check unavailable'), 0]]) {
    const { seed, changes, clock, ops, errors, reads } = await setup(t);
    const { id, post } = seed(key), gate = Promise.withResolvers();
    clock.value += week;
    changes.set(id, () => gate.promise);
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    ops.transition(id, 'payment_uncertain', 'payment_failed');
    gate.reject(fault);
    await tick();
    const stranger = seed(key + '-other');
    assert.deepEqual(await post('auto/recheck', { token: stranger.token }), absent);
    assert.deepEqual(errors, []);
    const answer = await post('auto/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.verification], [200, true, 'payment_failed', null]);
    assert.deepEqual(await post('protocol/recheck'), answer);
    assert.equal(errors.length, lines);
    if (lines) assert.deepEqual(errors, [faultLine('auto/recheck')]);
    assert.equal(reads.length, 1);
  }
});

test('a fault that a check already answered with is not logged again when it is collected', async t => {
  const { seed, changes, clock, ops, errors, reads } = await setup(t);
  const { id, post } = seed('answered-fault');
  clock.value += week;
  changes.set(id, () => {
    ops.transition(id, 'payment_uncertain', 'payment_failed');
    throw new Error('TEST check fault');
  });
  const answer = await post('auto/recheck');
  assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status], [200, true, 'payment_failed']);
  assert.deepEqual(await post('protocol/recheck'), answer);
  assert.deepEqual(errors, [faultLine('auto/recheck')]);
  assert.equal(reads.length, 1);
});

test('a fault while a closing answer is collected is logged and the purchase stays closed', async t => {
  let fault = false;
  const { seed, changes, clock, ops, errors } = await setup(t, options => createPortalRouter({
    ...options,
    operations: Object.assign(Object.create(options.operations), {
      getByHandoff(id, token) {
        if (fault) throw new Error('TEST collection fault');
        return options.operations.getByHandoff(id, token);
      },
    }),
  }));
  const { id, post } = seed('collection-fault');
  clock.value += week;
  changes.set(id, row => ({ operation: ops.transition(id, row.status, 'payment_failed'), verification: { outcome: 'execution_failed' } }));
  assert.equal((await post('auto/recheck')).body.linkClosed, true);
  fault = true;
  assert.deepEqual(await post('auto/recheck'), absent);
  assert.deepEqual(errors, [faultLine('auto/recheck')]);
});

test('when the saved final state advances, collection returns the current state without the older proof', async t => {
  const { seed, changes, clock, ops, db, reads, writeCount, assertIsolated } = await setup(t);
  const { id, post } = seed('moved-on', 'settled_verified', 'payment-evidenced');
  clock.value += week;
  changes.set(id, () => {
    db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.stage', 'delivered') WHERE id = ?").run(id);
    return { operation: ops.getByHandoff(id, ops.handoffTokenFor(id)), verification: { outcome: 'verified' } };
  });
  const first = await post('auto/recheck');
  assert.deepEqual([first.status, first.body.evidence.protocol.stage, first.body.verification],
    [200, 'delivered', { outcome: 'verified' }]);
  db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.stage', 'awaiting-countersignature') WHERE id = ?").run(id);
  const beforeWrites = writeCount();
  const answer = await post('auto/recheck');
  assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.evidence?.protocol.stage, answer.body.verification],
    [200, true, 'settled_verified', 'awaiting-countersignature', null]);
  assert.deepEqual(await post('protocol/recheck'), answer);
  assert.equal(writeCount(), beforeWrites);
  assert.equal(reads.length, 1);
  await assertIsolated(post, () => seed('other-moved'), answer);
  assert.equal(reads.length, 1);
});

test('a server fault logs its error line even when a kept closing answer is returned', async t => {
  let fault = false;
  const { seed, changes, clock, ops, reads, errors, writeCount } = await setup(t, options => createPortalRouter({
    ...options,
    purchases: {
      ...options.purchases,
      portalOperation(id, token) {
        if (fault) throw new Error('unexpected read failure');
        return options.purchases.portalOperation(id, token);
      },
    },
  }));
  const { id, post } = seed('log-fault');
  clock.value += week;
  changes.set(id, row => ({
    operation: ops.transition(id, row.status, 'payment_failed'),
    verification: { outcome: 'execution_failed' },
  }));
  const first = await post('auto/recheck');
  assert.equal(first.body.linkClosed, true);
  fault = true;
  const beforeWrites = writeCount();
  for (const route of ['auto/recheck', 'protocol/recheck']) {
    const answer = await post(route);
    assert.deepEqual(answer, first);
  }
  assert.equal(writeCount(), beforeWrites);
  assert.equal(reads.length, 1);
  assert.deepEqual(errors, [faultLine('auto/recheck'), faultLine('protocol/recheck')]);
});

test('a repeated check rejects malformed transaction hashes and accepts valid forms', async t => {
  const { seed, changes, clock, ops, reads, writeCount } = await setup(t);
  const { id, post } = seed('malformed-hash');
  clock.value += week;
  changes.set(id, row => ({
    operation: ops.transition(id, row.status, 'payment_failed'),
    verification: { outcome: 'execution_failed' },
  }));
  const first = await post('auto/recheck', { txHash: hash });
  assert.equal(first.body.linkClosed, true);
  const beforeWrites = writeCount();
  for (const route of ['auto/recheck', 'protocol/recheck']) {
    for (const bad of ['not-a-hash', 123, null, '', '0x1234', 'gg'.repeat(32)]) {
      assert.deepEqual(await post(route, { txHash: bad }), absent, route + ':' + JSON.stringify(bad));
    }
    for (const valid of [hash, '0x' + hash, hash.toUpperCase()]) {
      assert.deepEqual(await post(route, { txHash: valid }), first);
    }
    assert.deepEqual(await post(route), first);
  }
  assert.equal(writeCount(), beforeWrites);
  assert.equal(reads.length, 1);
});

test('a settled payment without a saved hash refuses an empty or unmatched report', async t => {
  const { h, seed, clock, ops, reads, writeCount } = await setup(t);
  const { id, token, post } = seed('paid-no-hash', 'settled_verified', 'payment-evidenced');
  const { terms } = ops.getByHandoff(id, token);
  h.app.services.coordinates.save({
    operationId: id, kind: 'dem-transfer', network: terms.network, from: wallet, nonceFence: 6,
    expectedNonce: 7, target: terms.seller.payee, amountOs: terms.price.amountOs, payload: {},
  });
  const beforeWrites = writeCount();
  for (const jump of [0, week]) {
    clock.value += jump;
    for (const body of [{}, { txHash: null }, { txHash: hash }, { txHash: '' }]) {
      const answer = await post('report', body);
      assert.deepEqual([answer.status, answer.body.error], [400, 'invalid_report']);
    }
  }
  assert.equal(writeCount(), beforeWrites);
  assert.deepEqual(reads, []);
});
