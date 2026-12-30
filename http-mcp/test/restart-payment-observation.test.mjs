import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { assertSameContext, createRecoveryGate, createRecoveryReaders, proveRestartPayment, recoverAtStartup, recoverPurchaseSession } = await import('../src/sdk/purchase-recovery.mjs');
const { transaction } = await import('../src/store/database.mjs');
const { BINDING_DIGEST, closeInput, recordOf } = await import('./helpers/payment-close-world.mjs');
const { HASH, recoveredPayment } = await import('./helpers/recovered-payment-world.mjs');

const CHANGED = 'recovery_binding_changed', READBACK = 'recovery_readback_only';
const HELD = { code: 'recovery_held', details: { cause: CHANGED } };
const RETRY = 'The check of the node did not finish. Try again. Do not pay again.';
const ADDRESS = 'The saved payment and this node could not be verified on the same chain, so this purchase was not cancelled. Restore the earlier settings or use a node on the same chain.';
const PREPARED_MOVED = "This purchase can't be cancelled because the server's node or its settings changed. Restore the earlier settings, restart the server and ask again. Do not pay again.";
const APPROVED_MOVED = 'This purchase has moved past preparation and cannot be cancelled here, so this purchase was not cancelled. Restore the earlier settings and restart the server to check it. Do not pay again.';
const REPORTED_MOVED = 'A payment may already have been sent for this purchase, so it was not cancelled. Do not pay again.';
const PAID_MOVED = 'This purchase is already paid, so it was not cancelled. Do not pay again.';
const NO_CANCEL_MOVED = "This server cannot cancel this payment because the server's node or its settings changed, so this purchase was not cancelled. Restore the earlier settings, restart the server and ask again. Do not pay again.";
const CLOSED_MOVED = "This purchase cannot be cancelled because the server's node or its settings changed. Restore the earlier settings and restart the server to check it. Do not pay again.";

async function moved(t, p, copy = p.open(), { coordinates } = {}) {
  const { id } = p, { db } = copy, { network, chainIdentity } = await closeInput(db, id);
  const pins = { network, chainIdentity }, chain = { network, pinnedIdentity: chainIdentity };
  const held = new Map([[id, CHANGED]]), observations = [], locks = [];
  copy.state.binding = HASH;
  const node = { open: async () => source, read: async () => pins, closed: 0 };
  const source = { pins, async observeBinding({ signal }) {
    observations.push({ signal, locks: [...locks] });
    return node.read(signal);
  }, close() { node.closed++; } };
  const check = createRestartCheck({ parts: { chain, openSource: () => node.open() }, db, coordinates, held, now: Date.now, paused: () => false, stopped: () => false });
  t.after(() => check.close());
  const journal = { async entries() { return []; }, async withWalletLock(key, work) {
    locks.push(key);
    try { return await work(); } finally { assert.equal(locks.pop(), key); }
  } };
  const cancel = inputs => p.cancel(copy, { held, journalOf: () => journal, ...inputs });
  async function refused(message, inputs) {
    const before = recordOf(db);
    await assert.rejects(cancel(inputs), { ...HELD, message });
    assert.equal(recordOf(db), before);
    assert.equal(held.get(id), CHANGED);
    assert.deepEqual(locks, []);
  }
  return { copy, node, pins, chain, held, observations, check, cancel, refused };
}

test('restart cancellation reads a held payment at the current node', async t => {
  const p = await recoveredPayment(t), { id, address: wallet } = p;
  const purchase = { accountId: 'buyer', operationId: id, wallet };
  const agreement = 'plugin/agreement/' + id;

  await t.test('during the startup lane read both payment checks require completed recovery', async t => {
    const { copy, refused, observations } = await moved(t, p);
    const rec = copy.rows.get(id), pending = Promise.withResolvers();
    const descriptor = { currentBindingDigest: () => BINDING_DIGEST, readPurchaseHistory: () => ({ operationEvents: [], deliveryEvents: [] }),
      readRetainedPurchase: () => ({ ...purchase, walletOwner: 'buyer', linkGeneration: rec.binding_generation, delivery: { id: rec.delivery_id, lane: 'test' } }) };
    const startup = recoverPurchaseSession({ operationId: id, descriptor, db: copy.db, journal: { get: () => pending.promise } });
    try {
      assert.equal(copy.rows.get(id).state, 'recovering');
      await refused('Recovery of this purchase is incomplete. Restore the earlier settings and restart the server before trying to cancel again.');
      assert.deepEqual(observations.map(o => o.locks), [[agreement]]);
      copy.state.binding = BINDING_DIGEST;
      const input = await closeInput(copy.db, id);
      assert.throws(() => copy.closePayment(input), { code: 'payment_close_refused' });
      assert.equal(copy.causes().at(-1), 'recovery_row_unusable');
    } finally { pending.resolve(); await startup; }
    assert.equal(copy.rows.get(id).state, 'recovered');
  });

  for (const [stage, status, expected] of [
    ['prepared', 'agreement_pending', PREPARED_MOVED],
    ['approved', 'approved', APPROVED_MOVED],
    ['reported', 'broadcast_reported', REPORTED_MOVED],
    ['paid', 'settled_verified', PAID_MOVED],
    ['expired', 'expired', CLOSED_MOVED],
  ]) {
    await t.test('the ' + stage + ' purchase gives a plain refusal without asking the node or naming an inner code', async t => {
      const { copy, refused, observations } = await moved(t, p);
      copy.run('UPDATE operations SET status=? WHERE id=?', status, id);
      assert.equal(expected.includes(CHANGED), false);
      assert.equal(expected.includes('address'), false);
      await refused(expected);
      assert.deepEqual(observations, []);
    });
  }

  await t.test('a cancel without a payment reader gives a plain refusal without naming an inner code', async t => {
    const { refused } = await moved(t, p);
    assert.equal(NO_CANCEL_MOVED.includes(CHANGED), false);
    assert.equal(NO_CANCEL_MOVED.includes('address'), false);
    await refused(NO_CANCEL_MOVED, { closePayment: null });
  });

  await t.test('the first observation and saved terms are checked before reading the nonce', async t => {
    const { copy, node, pins, refused, observations } = await moved(t, p);
    let reads = 0;
    const inputs = { payerNonce: async () => { reads++; return p.nonce - 1; } };
    node.read = async () => ({ ...pins, chainIdentity: HASH });
    await refused(ADDRESS, inputs);
    node.read = async () => pins;
    copy.run('UPDATE operations SET terms_hash=? WHERE id=?', HASH, id);
    await refused(ADDRESS, inputs);
    assert.deepEqual([reads, observations.map(o => o.locks)], [0, [[agreement], [agreement]]]);
  });

  const offline = async () => { throw new Error('test connection ended'); };
  for (const code of ['identity_mismatch', 'conflicting_identity', 'transport_mismatch']) {
    await t.test('a binding reader that reports ' + code + ' gives address guidance', async t => {
      const { node, refused } = await moved(t, p);
      node.read = async () => { throw Object.assign(new Error('test identity'), { code }); };
      await refused(ADDRESS);
    });
  }

  await t.test('a binding error after abort reports an unfinished check instead of another chain', async t => {
    const { copy, held, chain } = await moved(t, p);
    const row = copy.one('SELECT * FROM operations WHERE id=?', id);
    const cancelReads = new Set();
    for (const code of ['identity_mismatch', 'conflicting_identity', 'transport_mismatch']) {
      await assert.rejects(
        proveRestartPayment(held, row, { chain, cancelReads, observeChain: async () => {
          for (const read of cancelReads) read.abort();
          throw Object.assign(new Error('test identity'), { code });
        } }),
        { ...HELD, message: RETRY },
      );
      assert.equal(cancelReads.size, 0);
    }
  });

  await t.test('a malformed node answer reports an unfinished check and clears active reads', async t => {
    const { node, refused, copy, held, chain } = await moved(t, p);
    node.read = async () => { throw new SyntaxError('unexpected token'); };
    await refused(RETRY);
    const row = copy.one('SELECT * FROM operations WHERE id=?', id);
    const cancelReads = new Set();
    assert.ok(await proveRestartPayment(held, row, { chain, cancelReads, observeChain: async () => true }));
    assert.equal(cancelReads.size, 0);
  });

  for (const part of ['opening', 'first observation', 'last observation']) {
    await t.test('a short interruption during ' + part + ' allows a fresh try', async t => {
      const { node, pins, refused, observations, cancel } = await moved(t, p);
      const open = node.open;
      if (part === 'opening') node.open = offline;
      else node.read = async () => part === 'last observation' && observations.length === 1 ? pins : offline();
      await refused(RETRY);
      assert.equal(observations.length, part === 'opening' ? 0 : part === 'first observation' ? 1 : 2);
      node.open = open;
      node.read = async () => pins;
      assert.equal((await cancel()).cancelled, true);
    });
  }

  await t.test('a pending connection counts toward the deadline and a retry opens a new one', async t => {
    const { node, observations, refused, cancel } = await moved(t, p);
    const open = node.open, waiting = Promise.withResolvers();
    node.open = () => waiting.promise;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const result = refused(RETRY);
    await setImmediate();
    t.mock.timers.tick(10_000);
    try {
      await Promise.race([result, setImmediate().then(() => assert.fail('cancel was still waiting for the connection'))]);
    } finally {
      waiting.resolve({ close() { node.closed++; } });
      await setImmediate();
      await result;
    }
    assert.deepEqual(observations, []);
    assert.equal(node.closed, 1);
    node.open = open;
    assert.equal((await cancel()).cancelled, true);
  });

  for (const last of [false, true]) {
    await t.test('the ' + (last ? 'last' : 'first') + ' observation ends after ten seconds even with a pending answer', async t => {
      const { node, pins, refused, observations, cancel } = await moved(t, p);
      const waiting = Promise.withResolvers();
      t.mock.timers.enable({ apis: ['setTimeout'] });
      node.read = async () => {
        if (last && observations.length === 1) {
          t.mock.timers.tick(9_000);
          return pins;
        }
        return waiting.promise;
      };
      const result = refused(RETRY);
      try {
        await setImmediate();
        assert.deepEqual(observations.map(o => o.locks), last ? [[agreement], [agreement, p.laneKey]] : [[agreement]]);
        const { signal } = observations.at(-1);
        t.mock.timers.tick(9_999);
        assert.equal(signal.aborted, false);
        t.mock.timers.tick(1);
        assert.equal(signal.aborted, true);
        await Promise.race([result, setImmediate().then(() => assert.fail('cancel was still waiting'))]);
      } finally { waiting.resolve(pins); await result; }
      node.read = async () => pins;
      assert.equal((await cancel()).cancelled, true);
    });
  }

  await t.test('closing startup readback waits until an opening connection finishes closing', async t => {
    const { check, node, refused } = await moved(t, p);
    const waiting = Promise.withResolvers(), closeDone = Promise.withResolvers();
    node.open = () => waiting.promise;
    const result = refused(RETRY);
    try {
      await setImmediate();
      let closeFinished = false;
      const closing = check.close().then(() => { closeFinished = true; });
      await result;
      await setImmediate();
      assert.equal(closeFinished, false);
      assert.equal(node.closed, 0);
      waiting.resolve({ close() { node.closed++; return closeDone.promise; } });
      await setImmediate();
      assert.equal(node.closed, 1);
      assert.equal(closeFinished, false);
      closeDone.resolve();
      await closing;
      assert.equal(closeFinished, true);
    } finally {
      waiting.resolve({ close() {} });
      closeDone.resolve();
    }
  });

  async function insertPaid(copy, paidId) {
    const orig = copy.one('SELECT * FROM operations WHERE id=?', id);
    const row = { ...orig, id: paidId, idempotency_key: paidId, job_id: paidId, handoff_token_hash: paidId, status: 'settled_verified' };
    const cols = Object.keys(row);
    copy.run(`INSERT INTO operations (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...Object.values(row));
  }

  await t.test('a timed-out cancel keeps an opening connection alive for a paid recheck until the recheck finishes', async t => {
    const paidId = id + '-paid';
    const copy = p.open();
    await insertPaid(copy, paidId);
    const coordinates = { get: opId => (opId === paidId ? { verifiedAt: '2026-01-01T00:00:00.000Z' } : undefined) };
    const { held, node, pins, refused, check } = await moved(t, p, copy, { coordinates });
    held.set(paidId, CHANGED);
    const waiting = Promise.withResolvers(), readWaiting = Promise.withResolvers();
    let opens = 0;
    node.open = () => { opens++; return waiting.promise; };
    node.read = () => readWaiting.promise;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cancelled = refused(RETRY);
    try {
      await setImmediate();
      const rechecked = check.recheck({ id: paidId });
      await setImmediate();
      assert.equal(opens, 1);
      t.mock.timers.tick(10_000);
      await cancelled;
      await setImmediate();
      assert.equal(node.closed, 0);
      waiting.resolve({ pins, observeBinding: () => node.read(), close() { node.closed++; } });
      await setImmediate();
      assert.equal(node.closed, 0);
      readWaiting.resolve(pins);
      assert.equal(await rechecked, null);
      await setImmediate();
      assert.equal(node.closed, 1);
    } finally {
      waiting.resolve({ pins, observeBinding: () => pins, close() {} });
      readWaiting.resolve(pins);
    }
  });

  await t.test('an aborted paid recheck after a timed-out cancel closes the abandoned connection once it settles', async t => {
    const paidId = id + '-paid-abort';
    const copy = p.open();
    await insertPaid(copy, paidId);
    const coordinates = { get: opId => (opId === paidId ? { verifiedAt: '2026-01-01T00:00:00.000Z' } : undefined) };
    const { held, node, pins, refused, check } = await moved(t, p, copy, { coordinates });
    held.set(paidId, CHANGED);
    const waiting = Promise.withResolvers(), paidControl = new AbortController();
    let observeCalled = false;
    node.open = () => waiting.promise;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cancelled = refused(RETRY);
    try {
      await setImmediate();
      const rechecked = check.recheck({ id: paidId }, { signal: paidControl.signal });
      await setImmediate();
      t.mock.timers.tick(10_000);
      await cancelled;
      assert.equal(node.closed, 0);
      paidControl.abort();
      assert.equal(node.closed, 0);
      waiting.resolve({ pins, observeBinding() { observeCalled = true; return pins; }, close() { node.closed++; } });
      assert.deepEqual(await rechecked, { outcome: 'chain_unproven', retryAfterMs: null });
      await setImmediate();
      assert.equal(observeCalled, false);
      assert.equal(node.closed, 1);
    } finally {
      paidControl.abort();
      waiting.resolve({ pins, observeBinding: () => pins, close() {} });
    }
  });

  await t.test('a timed-out cancel keeps an opening connection alive while another cancel still waits', async t => {
    const { node, pins, cancel } = await moved(t, p);
    const waiting = Promise.withResolvers();
    let opens = 0;
    node.open = () => { opens++; return waiting.promise; };
    node.read = async () => pins;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = cancel();
    let second;
    try {
      await setImmediate();
      t.mock.timers.tick(5_000);
      second = cancel();
      await setImmediate();
      assert.equal(opens, 1);
      t.mock.timers.tick(5_000);
      await assert.rejects(first, { ...HELD, message: RETRY });
      await setImmediate();
      assert.equal(node.closed, 0);
      t.mock.timers.tick(5_000);
      await assert.rejects(second, { ...HELD, message: RETRY });
      waiting.resolve({ pins, observeBinding: () => node.read(), close() { node.closed++; } });
      await setImmediate();
      assert.equal(node.closed, 1);
      node.open = async () => ({ pins, observeBinding: () => node.read(), close() { node.closed++; } });
      assert.equal((await cancel()).cancelled, true);
    } finally {
      waiting.resolve({ pins, observeBinding: () => pins, close() {} });
      await Promise.allSettled([first, second]);
    }
  });

  await t.test('a timed-out cancel keeps an opening connection alive while an in-flight readback runs', async t => {
    const copy = p.open();
    const checkJournal = { async get() { return { signedTransaction: true, hash: HASH }; } };
    const { id: checkId } = p;
    const { held, node, pins } = await moved(t, p, copy);
    const check = createRestartCheck({
      parts: { chain: { network: pins.network, pinnedIdentity: pins.chainIdentity }, openSource: () => node.open() },
      db: copy.db, held, now: Date.now, journal: checkJournal,
      coordinates: { get: () => ({ reportedTxHash: HASH, verifiedAt: null }), unresolvedForSender: () => [] },
      paused: () => false, stopped: () => false,
    });
    t.after(() => check.close());
    const waiting = Promise.withResolvers();
    let opens = 0;
    node.open = () => { opens++; return waiting.promise; };
    const work = check.check({ operationId: checkId, accountId: 'buyer', wallet });
    let cancelled;
    try {
      await setImmediate();
      t.mock.timers.enable({ apis: ['setTimeout'] });
      cancelled = p.cancel(copy, { held, journalOf: () => ({ async entries() { return []; }, async withWalletLock(_k, fn) { return fn(); } }) });
      await setImmediate();
      assert.equal(opens, 1);
      t.mock.timers.tick(10_000);
      await assert.rejects(cancelled, { ...HELD, message: RETRY });
      await setImmediate();
      assert.equal(node.closed, 0);
      waiting.resolve({ pins, observeBinding: async () => pins, close() { node.closed++; } });
      await work.catch(() => {});
      assert.equal(node.closed, 0);
      await check.close();
      assert.equal(node.closed, 1);
    } finally {
      waiting.resolve({ pins, observeBinding: async () => pins, close() {} });
      await Promise.allSettled([work, cancelled]);
    }
  });

  await t.test('a detached opening closes when its last reader leaves while another check runs', async t => {
    const paidId = id + '-paid-detached', otherId = id + '-other-check';
    const copy = p.open();
    await insertPaid(copy, paidId);
    await insertPaid(copy, otherId);
    const coordinates = { get: opId => (opId === paidId || opId === otherId ? { verifiedAt: '2026-01-01T00:00:00.000Z' } : undefined) };
    const { held, node, pins, refused, check } = await moved(t, p, copy, { coordinates });
    held.set(paidId, CHANGED);
    held.set(otherId, CHANGED);
    const firstWaiting = Promise.withResolvers(), secondWaiting = Promise.withResolvers();
    const closes = [0, 0];
    let opens = 0;
    node.open = () => { opens++; return opens === 1 ? firstWaiting.promise : secondWaiting.promise; };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cancelled = refused(RETRY);
    let otherCheck;
    try {
      await setImmediate();
      const rechecked = check.recheck({ id: paidId });
      await setImmediate();
      assert.equal(opens, 1);
      t.mock.timers.tick(10_000);
      await cancelled;
      await setImmediate();
      assert.deepEqual(closes, [0, 0]);
      otherCheck = check.check({ operationId: otherId, accountId: 'buyer', wallet });
      await setImmediate();
      assert.equal(opens, 2);
      assert.deepEqual(closes, [0, 0]);
      firstWaiting.resolve({ pins, observeBinding: async () => pins, close() { closes[0]++; } });
      assert.equal(await rechecked, null);
      await setImmediate();
      assert.deepEqual(closes, [1, 0]);
      secondWaiting.resolve({ pins, observeBinding: async () => ({ ...pins, chainIdentity: HASH }), close() { closes[1]++; } });
      assert.equal(await otherCheck, 'chain_unproven');
      assert.deepEqual(closes, [1, 0]);
      await check.close();
      assert.deepEqual(closes, [1, 1]);
    } finally {
      firstWaiting.resolve({ pins, observeBinding: async () => pins, close() {} });
      secondWaiting.resolve({ pins, observeBinding: async () => ({ ...pins, chainIdentity: HASH }), close() {} });
      await Promise.allSettled([cancelled, otherCheck]);
    }
  });

  await t.test('closing startup readback stops waiting for a given-up opening that never settles', async t => {
    const { check, node, refused } = await moved(t, p);
    const neverSettles = Promise.withResolvers();
    node.open = () => neverSettles.promise;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cancelled = refused(RETRY);
    let closeFinished = false, closing;
    try {
      await setImmediate();
      t.mock.timers.tick(10_000);
      await cancelled;
      await setImmediate();
      closing = check.close().then(() => { closeFinished = true; });
      await setImmediate();
      assert.equal(closeFinished, false);
      t.mock.timers.tick(5_000);
      await setImmediate();
      assert.equal(closeFinished, true);
    } finally {
      neverSettles.resolve({ close() {} });
      await Promise.allSettled([cancelled, closing]);
    }
  });

  await t.test('closing startup readback ends a pending observation under both locks with a retry', async t => {
    const { check, node, pins, refused, cancel, observations } = await moved(t, p);
    const waiting = Promise.withResolvers();
    node.read = async () => observations.length === 1 ? pins : waiting.promise;
    const result = refused(RETRY);
    await setImmediate();
    const closing = check.close();
    await setImmediate();
    waiting.resolve(pins);
    await Promise.all([closing, result]);
    assert.deepEqual(observations.map(o => o.locks), [[agreement], [agreement, p.laneKey]]);
    assert.equal(node.closed, 1);
    node.read = async () => pins;
    assert.equal((await cancel()).cancelled, true);
  });

  await t.test('a proof follows one purchase and its current hold for one synchronous question', async t => {
    const { copy, held, chain } = await moved(t, p);
    const row = copy.one('SELECT * FROM operations WHERE id=?', id);
    const proof = await proveRestartPayment(held, row, { chain, observeChain: async () => true });
    assert.equal(proof.matches(row), true);
    assert.equal(proof.matches({ ...row, id: id + '-other' }), false);
    held.set(id, READBACK);
    assert.equal(proof.matches(row), false);
    held.set(id, CHANGED);
    const input = await closeInput(copy.db, id), rec = copy.rows.get(id);
    const ask = closeInput => assertSameContext(rec, { ...purchase, operation: row, walletOwner: 'buyer',
      linkGeneration: rec.binding_generation, bindingDigest: HASH, closeInput });
    proof.close(ask, input);
    assert.throws(() => ask(input), { code: CHANGED });
    assert.throws(() => proof.close(question => { ask(question); throw new Error('test end'); }, input), /test end/);
    assert.throws(() => ask(input), { code: CHANGED });
  });

  await t.test('the shared context check identifies a changed binding on a terminal row', async () => {
    const copy = p.open();
    copy.rows.markTerminal(id);
    assert.throws(() => copy.rows.reserve({ ...purchase, accounts: copy.accounts, effect: 'cancel', currentBindingDigest: () => HASH }), { code: CHANGED });
  });

  await t.test('a new wallet link keeps the hold before the first network check', async t => {
    const { copy, node, cancel, held } = await moved(t, p);
    const before = recordOf(copy.db), open = t.mock.method(node, 'open');
    await assert.rejects(cancel({ accounts: { ...copy.accounts, walletOwner: () => 'buyer', walletLinkGeneration: () => 'other' } }), { code: 'recovery_held' });
    assert.deepEqual([open.mock.callCount(), held.get(id), recordOf(copy.db)], [0, CHANGED, before]);
  });
  await t.test('a stop after the nonce read leaves the second network check unstarted', async t => {
    const { copy, cancel, observations, held } = await moved(t, p);
    const before = recordOf(copy.db);
    let stopped = false;
    await assert.rejects(cancel({ stopped: () => stopped, payerNonce: async () => { stopped = true; return p.nonce - 1; } }), { code: 'writes_stopped' });
    assert.deepEqual([stopped, observations.length, held.get(id), recordOf(copy.db)], [true, 1, CHANGED, before]);
  });

  await t.test('a payment closed before the move stays held until the new node proves the chain and finish commits once', async t => {
    const copy = p.open();
    let stopped = false;
    await assert.rejects(p.cancel(copy, { stopped: () => stopped, closePayment: () => input => {
      const result = copy.closePayment(input);
      stopped = true;
      return result;
    } }), { code: 'writes_stopped' });
    const closed = copy.grant(id);
    assert.equal(closed.expires_at, 0);
    assert.equal(copy.one('SELECT 1 FROM relay_capabilities WHERE capability_hash=?', closed.capability_hash), undefined);
    assert.equal(copy.status(id), 'payment_handoff');
    assert.equal(copy.rows.get(id).state, 'recovered');
    const { node, pins, refused, cancel, observations } = await moved(t, p, copy);
    node.read = async () => ({ ...pins, chainIdentity: HASH });
    await refused(ADDRESS);
    node.read = async () => pins;
    assert.equal((await cancel()).cancelled, true);
    assert.deepEqual(observations.map(o => o.locks), [[agreement], [agreement], [agreement, p.laneKey]]);
    assert.deepEqual(copy.grant(id), closed);
    assert.equal(copy.rows.get(id).state, 'terminal');
    for (const type of ['payment_close_checked', 'cancelled']) assert.equal(copy.ops.history(id).filter(e => e.type === type).length, 1);
  });

  await t.test('another startup and repeat read the saved restart cancel without another close', async t => {
    const { copy, cancel, held, observations } = await moved(t, p);
    assert.equal((await cancel()).cancelled, true);
    const before = recordOf(copy.db);
    const logger = { info() {}, warn() {} };
    await recoverAtStartup({ db: copy.db, held, logger, descriptor: { currentBindingDigest: () => HASH } });
    assert.equal(held.get(id), READBACK);
    const answer = await cancel({ journalOf: () => null });
    assert.equal(answer.cancelled, true);
    assert.equal(answer.operation.id, id);
    assert.equal(held.has(id), false);
    assert.equal(observations.length, 2);
    assert.equal(recordOf(copy.db), before);
  });

  await t.test('only a saved restart cancel with matching ownership and no reported hash ends the hold on a repeat', async t => {
    const { copy, held, cancel } = await moved(t, p);
    await cancel();
    for (const mode of [READBACK, CHANGED]) {
      held.set(id, mode);
      const before = recordOf(copy.db);
      const accounts = Object.create(copy.accounts);
      accounts.walletLinkGeneration = () => 'another-link';
      await assert.rejects(cancel({ accounts }), { code: 'recovery_held' });
      assert.equal(recordOf(copy.db), before);
      assert.equal(held.get(id), mode);
    }
    held.set(id, CHANGED);
    copy.run("UPDATE operations SET withdrawn_at=NULL WHERE id=?", id);
    await assert.rejects(cancel(), { code: 'recovery_held' });
    assert.equal(held.get(id), CHANGED);
    copy.run("UPDATE operations SET withdrawn_at='2026-01-01T00:00:00.000Z' WHERE id=?", id);
    copy.run('UPDATE write_coordinates SET reported_tx_hash=? WHERE operation_id=?', HASH, id);
    await assert.rejects(cancel(), { code: 'recovery_held' });
    assert.equal(held.get(id), CHANGED);
    copy.run('UPDATE write_coordinates SET reported_tx_hash=NULL WHERE operation_id=?', id);
    copy.run(`INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, wallet_error, wallet_error_code, recorded_at)
      VALUES (?, 1, ?, ?, NULL, NULL, '2026-01-01T00:00:00.000Z')`, id, HASH, HASH);
    await assert.rejects(cancel(), { code: 'recovery_held' });
    assert.equal(held.get(id), CHANGED);
    copy.run('DELETE FROM purchase_wallet_reports WHERE operation_id=?', id);
    copy.ops.record(id, 'wallet_hash_unreadable', { hashNamed: true });
    await assert.rejects(cancel(), { code: 'recovery_held' });
    assert.equal(held.get(id), CHANGED);
    // A cancelled purchase whose recovery row is not terminal keeps its hold on a repeat.
    const openCopy = p.open();
    const input = await closeInput(openCopy.db, id);
    openCopy.closePayment(input);
    transaction(openCopy.db, () => {
      openCopy.closePayment({ ...input, step: 'finish' });
      openCopy.ops.record(id, 'payment_close_checked', { payloadHash: input.payloadHash });
      openCopy.ops.transition(id, 'payment_handoff', 'cancelled', { data: { reason: 'cancelled after restart; the payment was never released for signing and its grant is closed' } });
    });
    openCopy.run("UPDATE operations SET withdrawn_at='2026-01-01T00:00:00.000Z' WHERE id=?", id);
    const { held: openHeld, cancel: openCancel } = await moved(t, p, openCopy);
    assert.equal(openCopy.rows.get(id).state, 'recovered');
    await assert.rejects(openCancel(), { code: 'recovery_held' });
    assert.equal(openHeld.get(id), CHANGED);
  });

  await t.test('the held purchase names cancellation only for a payment that can stop before signing', async t => {
    const hint = 'If the payment stopped before signing, you can ask to cancel this purchase.';
    function makeGate(copy, held, accounts = copy.accounts) {
      const descriptor = { ...createRecoveryReaders({ ...copy, accounts, releaseRecord: () => ({ complete: true, delivery: null }) }),
        isNodeChangedReadback: () => true };
      return createRecoveryGate({ held, descriptor });
    }
    function says(gate, expected) {
      assert.throws(() => gate({ ...purchase, effect: 'prepareHandoff' }), error => {
        assert.equal(error.code, 'recovery_held');
        assert.equal(error.message.includes(hint), expected);
        assert.match(error.message, /Do not start or pay it a second time/);
        return true;
      });
    }
    const { copy, held } = await moved(t, p);
    let walletOwner = 'buyer', linkGeneration = copy.rows.get(id).binding_generation;
    const accounts = Object.create(copy.accounts);
    accounts.walletOwner = () => walletOwner;
    accounts.walletLinkGeneration = () => linkGeneration;
    const gate = makeGate(copy, held, accounts);
    says(gate, true);
    // Reported hashes hide the cancel hint for the same purchase.
    copy.run('UPDATE write_coordinates SET reported_tx_hash=? WHERE operation_id=?', HASH, id);
    says(gate, false);
    copy.run('UPDATE write_coordinates SET reported_tx_hash=NULL WHERE operation_id=?', id);
    says(gate, true);
    copy.run(`INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, wallet_error, wallet_error_code, recorded_at)
      VALUES (?, 1, ?, NULL, 'wallet error', 'unknown', '2026-01-01T00:00:00.000Z')`, id, '11'.repeat(32));
    says(gate, true);
    copy.run(`INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, wallet_error, wallet_error_code, recorded_at)
      VALUES (?, 2, ?, ?, NULL, NULL, '2026-01-01T00:00:00.000Z')`, id, '22'.repeat(32), HASH);
    says(gate, false);
    copy.run('DELETE FROM purchase_wallet_reports WHERE operation_id=?', id);
    says(gate, true);
    walletOwner = 'other';
    says(gate, false);
    walletOwner = 'buyer';
    linkGeneration = 'another-link';
    says(gate, false);
    linkGeneration = copy.rows.get(id).binding_generation;
    const row = copy.rows.get(id);
    copy.rows.advance(id, 'recovering', row.revision);
    says(gate, false);
    copy.rows.advance(id, 'recovered', row.revision + 1);
    held.set(id, 'recovery_generation_changed');
    says(gate, false);
    held.set(id, READBACK);
    for (const status of ['agreement_pending', 'approved', 'broadcast_reported', 'settled_verified', 'payment_uncertain']) {
      copy.run('UPDATE operations SET status=? WHERE id=?', status, id);
      says(gate, status === 'payment_uncertain');
    }
    // Recovery row in 'active' invites a cancel only for a node-change hold, never for recovery_readback_only.
    const activeCopy = p.open(), activeHeld = new Map([[id, CHANGED]]);
    activeCopy.rows.advance(id, 'active', activeCopy.rows.get(id).revision);
    const activeGate = makeGate(activeCopy, activeHeld);
    says(activeGate, true);
    activeHeld.set(id, READBACK);
    says(activeGate, false);
    // Grant field checks: confirmed_hash, confirmed_canonical_hash, lease_hash, issuer, first_signed_phase.
    for (const [col, value] of [
      ['confirmed_hash', HASH],
      ['confirmed_canonical_hash', HASH],
      ['lease_hash', HASH],
    ]) {
      const gCopy = p.open();
      gCopy.run(`UPDATE signed_relay_grants SET ${col}=? WHERE operation_id=? AND kind='pay'`, value, id);
      says(makeGate(gCopy, new Map([[id, READBACK]])), false);
    }
    for (const [col, value] of [
      ['issuer', 'claim'],
      ['first_signed_phase', 'signature'],
    ]) {
      const gCopy = p.open();
      const origGrant = gCopy.one("SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind='pay'", id);
      const otherId = id + '-' + col;
      const origOp = gCopy.one('SELECT * FROM operations WHERE id=?', id);
      const opRow = { ...origOp, id: otherId, idempotency_key: otherId, job_id: otherId, handoff_token_hash: otherId };
      const opCols = Object.keys(opRow);
      gCopy.run(`INSERT INTO operations (${opCols.join(', ')}) VALUES (${opCols.map(() => '?').join(', ')})`, ...Object.values(opRow));
      const origRec = gCopy.one('SELECT * FROM purchase_session_recovery WHERE operation_id=?', id);
      const recRow = { ...origRec, operation_id: otherId };
      const recCols = Object.keys(recRow);
      gCopy.run(`INSERT INTO purchase_session_recovery (${recCols.join(', ')}) VALUES (${recCols.map(() => '?').join(', ')})`, ...Object.values(recRow));
      const origCoord = gCopy.one('SELECT * FROM write_coordinates WHERE operation_id=?', id);
      const coordRow = { ...origCoord, operation_id: otherId };
      const coordCols = Object.keys(coordRow);
      gCopy.run(`INSERT INTO write_coordinates (${coordCols.join(', ')}) VALUES (${coordCols.map(() => '?').join(', ')})`, ...Object.values(coordRow));
      const grantRow = { ...origGrant, capability_hash: 'aa'.repeat(32), operation_id: otherId, [col]: value };
      const grantCols = Object.keys(grantRow);
      gCopy.run(`INSERT INTO signed_relay_grants (${grantCols.join(', ')}) VALUES (${grantCols.map(() => '?').join(', ')})`, ...Object.values(grantRow));
      assert.throws(() => makeGate(gCopy, new Map([[otherId, READBACK]]))({ ...purchase, operationId: otherId, effect: 'prepareHandoff' }), error => {
        assert.equal(error.code, 'recovery_held');
        assert.equal(error.message.includes(hint), false);
        return true;
      });
    }
  });
});
