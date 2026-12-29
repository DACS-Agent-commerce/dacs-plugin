// Close-owner error reporting, bounded listing-port close at timeout, and factory forced-exit timer timing.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';

const { ownerCloseHook } = await import('../helpers/owner-close-hook.mjs');
const { createFactoryWorld, forget, observed } = await import('../helpers/factory-world.mjs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { SpendLedger } = await import('../../dist/spend.js');
const { createCloser, PURCHASE_CLOSE_DRAIN_MS, PURCHASE_CLOSE_PART_MS } = await import('../../src/composition-close.mjs');
const { createDisplayListingVerifier, createPurchaseFactory } = await import('../../src/runtime.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { stopWithClient } = await import('../../src/server.mjs');
const { trustedNode } = await import('../helpers/enrollment-proof-fixture.mjs');
const { wireEntryShutdown } = await import('../../src/entry-events.mjs');

test.beforeEach(() => {
  ownerCloseHook.reset();
  forget();
});

function makeDelay() {
  const timers = [];
  const partDelay = (ms, signal) => new Promise((resolve, reject) => {
    timers.push({ ms, signal, end: resolve, fail: reject });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  async function waitForTimer(index = 0) {
    for (let i = 0; i < 200 && timers.length <= index; i++) await turn();
    assert.ok(timers.length > index, `expected close part timer ${index + 1}`);
    return timers[index];
  }
  async function waitForDrain() {
    const timer = await waitForTimer(1);
    assert.deepEqual([timers[0].ms, timers[0].signal.aborted], [PURCHASE_CLOSE_PART_MS, true]);
    return timer;
  }
  return { partDelay, timers, waitForTimer, waitForDrain };
}

function makeConfig(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'close-owner-')));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'wallet.keystore');
  writeFileSync(key, JSON.stringify({ version: 1, address: '0x' + '11'.repeat(32) }), { mode: 0o600 });
  new SpendLedger(dir, 10_000n * 1_000_000_000n).setUserLimit(1_000n * 1_000_000_000n);
  return Object.freeze({
    stateDir: dir,
    keystorePath: key,
    keystorePassphrase: 'TEST-close-passphrase',
    walletMode: 'keystore',
    network: 'testnet',
    directoryOrigin: 'https://directory.example.invalid',
    chainRpcUrl: 'https://rpc.example.invalid/',
    expectedChainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    dailyCapOs: 100_000_000_000n,
    recipientAllowlist: null,
    writesEnabled: true,
    trustedNode,
    approvalOrigin: 'https://buyer.example.invalid',
  });
}

test('a failing transportOwner close is reported in purchase_close_incomplete and sets exitCode 1', async t => {
  const prevExitCode = process.exitCode;
  t.after(() => { process.exitCode = prevExitCode; });
  process.exitCode = 0;

  const worldT = {
    mock: t.mock,
    after: fn => t.after(async () => {
      try { await fn(); } catch (err) { if (err?.code !== 'purchase_close_incomplete') throw err; }
    }),
  };
  const w = await createFactoryWorld(worldT);
  ownerCloseHook.reset();
  const call = await w.serverTools();
  const res = await call('dacs_buy', w.request);
  assert.equal(res.isError, false, JSON.stringify(res));

  const lines = [];
  t.mock.method(process.stderr, 'write', line => { lines.push(String(line)); return true; });
  const closeErr = new Error('owner close failed');
  ownerCloseHook.onClose = async () => { throw closeErr; };

  await assert.rejects(w.closeServer(), error => {
    assert.equal(error.code, 'purchase_close_incomplete');
    assert.deepEqual(error.details, { failed: ['transportOwner'] });
    assert.equal(error.cause, closeErr);
    return true;
  });
  assert.equal(ownerCloseHook.calls, 1);
  assert.deepEqual(lines.filter(line => line.startsWith('dacs-buyer close')), [CLOSE_LINE]);
  assert.equal(process.exitCode, 1);
});

test('a hanging listing check closes its node owner at the timeout and swallows a late close error', async t => {
  const config = makeConfig(t);
  const { partDelay, waitForTimer } = makeDelay();
  const held = Promise.withResolvers();
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const lateErr = new Error('late owner close failed');
  ownerCloseHook.onClose = async () => { throw lateErr; };

  const port = createDisplayListingVerifier(config, {
    partDelay,
    fetchImpl: () => held.promise,
  });
  const ready = port.ready();
  ready.catch(() => {});
  for (let i = 0; i < 20; i++) await turn();

  const closing = port.close();
  const timer = await waitForTimer();
  assert.equal(timer.ms, PURCHASE_CLOSE_PART_MS);
  assert.equal(ownerCloseHook.calls, 0, 'owner stays open until close finishes or times out');
  timer.end();
  await assert.rejects(closing, error => {
    assert.equal(error.code, 'purchase_close_incomplete');
    assert.deepEqual(error.details, { failed: ['listingPort'] });
    assert.equal(error.cause?.code, 'purchase_close_timeout');
    return true;
  });
  assert.ok(ownerCloseHook.calls >= 1, 'owner is closed at the timeout while the read still hangs');

  held.resolve(Response.json({ result: 500, response: 'late' }, { status: 500 }));
  await assert.rejects(ready);
  for (let i = 0; i < 5; i++) await turn();
  assert.deepEqual(unhandled, [], 'late owner close error is swallowed');
});

test('forced exit timer for a hanging factory construction starts only after close() settles', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await createFactoryWorld(t);
  ownerCloseHook.reset();
  const { partDelay, waitForDrain, waitForTimer } = makeDelay();
  const held = Promise.withResolvers();
  const exits = [];
  const factory = createPurchaseFactory(Object.freeze({ ...w.purchaseConfig }), {
    partDelay,
    fetchImpl: (input, init) => {
      // Let admission pass, then hang the first read inside listingPort.ready() once the owner exists.
      if (ownerCloseHook.created > 0) return held.promise;
      return w.runtimeDeps.fetchImpl(input, init);
    },
    chainFetchImpl: w.runtimeDeps.chainFetchImpl,
    directoryFetchImpl: w.runtimeDeps.directoryFetchImpl,
    clock: w.clock,
    stepFeeCeilings,
    disconnect: new AbortController(),
    stopWithClient,
    exit: code => exits.push(code),
  });

  const getting = factory.get();
  getting.catch(() => {});
  for (let i = 0; i < 200 && ownerCloseHook.created === 0; i++) await turn();
  assert.equal(ownerCloseHook.created, 1, 'reached listingPort initialization');

  let closeSettled = false;
  const closing = factory.close().then(
    () => { closeSettled = true; },
    err => { closeSettled = true; throw err; },
  );
  const firstTimer = await waitForDrain();
  assert.equal(firstTimer.ms, PURCHASE_CLOSE_DRAIN_MS);
  firstTimer.end();

  // Wait for factory close to enter portToEnd.close(), and verify the exit timer does not fire before close() settles.
  const secondTimer = await waitForTimer(2);
  assert.equal(secondTimer.ms, PURCHASE_CLOSE_PART_MS);
  assert.equal(closeSettled, false);
  t.mock.timers.tick(1_000);
  await turn();
  assert.deepEqual(exits, [], 'exit timer must not fire while close() is still awaiting port close');
  secondTimer.end();

  await assert.rejects(closing, error => {
    assert.equal(error.code, 'purchase_close_incomplete');
    assert.deepEqual(error.details, { failed: ['factory'] });
    assert.equal(error.cause?.code, 'purchase_close_timeout');
    return true;
  });
  assert.equal(closeSettled, true);
  assert.ok(ownerCloseHook.calls >= 1, 'hanging listing port owner was closed at its timeout');
  assert.deepEqual(exits, [], 'exit timer has not fired yet right after close() rejects');

  t.mock.timers.tick(1_000);
  assert.deepEqual(exits, [1], 'forced exit fires after 1 s once close() has reported');

  held.resolve(Response.json({ result: 500, response: 'late' }, { status: 500 }));
  await assert.rejects(getting);
});

const NEVER = () => new Promise(() => {}), LINE = 'Buyer shutdown failed\n';
/** A world whose factories may report an incomplete close when the test ends. */
const closingWorld = (t, options) => createFactoryWorld({ mock: t.mock, after: fn => t.after(async () => { try { await fn(); } catch (error) { if (error?.code !== 'purchase_close_incomplete') throw error; } }) }, options);
/** Ends the program by its real entry over `close`. What the entry writes goes to `order`. Resolves with the error of the close, or undefined. */
function endProgram(close, order) {
  const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: Object.assign(new EventEmitter(), { write: line => order.push(line) }) });
  return wireEntryShutdown({ stdin: new EventEmitter(), transport: { async close() {} }, proc, close, onDone() {} }).shutdown().then(() => undefined, error => error);
}
/** Lets each limit of at most `ms` run out that nothing else ends first. Answers what `work` gave as `{value}`, or null while it still waits. */
async function runOut(timers, work, ms = Infinity) {
  let result = null, quiet = 0;
  work.then(value => { result = { value }; });
  while (!result && quiet < 300) {
    await turn();
    if (++quiet % 100) continue;
    for (const timer of timers.filter(each => each.ms <= ms && !each.signal.aborted && !each.isOver)) { timer.isOver = true; timer.end(); quiet = 0; }
  }
  await turn();
  return result;
}
/** A second passes. */
async function second(t) { t.mock.timers.tick(1_000); await turn(); }
const isIncomplete = (error, part) => assert.deepEqual([error?.code, error?.details, error?.cause?.code], ['purchase_close_incomplete', { failed: [part] }, 'purchase_close_timeout']);

test('an opened purchase whose connection never closes is written to stderr first, and the program ends a second later', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await closingWorld(t), { partDelay, timers } = makeDelay(), order = [], { factory } = w.openFactory({ seams: { partDelay, exit: code => order.push(code) } });
  await factory.get();
  ownerCloseHook.onClose = NEVER;
  const ended = await runOut(timers, endProgram(() => factory.close(), order));
  isIncomplete(ended?.value, 'transportOwner');
  assert.deepEqual([order, new Set(timers.filter(({ isOver }) => isOver).map(({ ms }) => ms))], [[LINE], new Set([PURCHASE_CLOSE_PART_MS])], 'only the limit of a part ran out');
  await second(t);
  assert.deepEqual(order, [LINE, 1]);
});

test('a part that never closes does not end the program while an opening still has its time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await closingWorld(t), { partDelay, timers } = makeDelay(), order = [], held = Promise.withResolvers();
  // The opening waits at the node once its connection belongs to the purchase.
  const fetchImpl = (input, init) => observed.calls.createStdioAuthoritySources ? held.promise : w.runtimeDeps.fetchImpl(input, init);
  const { factory } = w.openFactory({ seams: { partDelay, fetchImpl, exit: code => order.push(code) } }), opening = factory.get().then(() => null, error => error.code);
  for (let i = 0; i < 500 && !observed.calls.createStdioAuthoritySources; i++) await turn();
  ownerCloseHook.onClose = NEVER;
  const ending = endProgram(() => factory.close(), order);
  assert.equal(await runOut(timers, ending, PURCHASE_CLOSE_PART_MS), null, 'the close still waits for the opening');
  for (let i = 0; i < 3; i++) await second(t);
  assert.deepEqual(order, []);
  isIncomplete((await runOut(timers, ending))?.value, 'transportOwner');
  assert.deepEqual(order, [LINE]);
  await second(t);
  assert.deepEqual(order, [LINE, 1]);
  held.reject(new TypeError('fetch failed'));
  assert.notEqual(await opening, null);
});

test('a Listing port whose connection never closes is written to stderr first, and does not keep the program running', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await closingWorld(t);
  for (const [name, closes, exits] of [['never', () => {}, [1]], ['a moment after its limit', release => release(), []]]) {
    const { partDelay, timers } = makeDelay(), order = [], { promise, resolve } = Promise.withResolvers();
    const port = createDisplayListingVerifier(w.purchaseConfig, { fetchImpl: w.runtimeDeps.fetchImpl, partDelay, exit: code => order.push(code) });
    await port.ready();
    ownerCloseHook.onClose = () => promise;
    isIncomplete((await runOut(timers, endProgram(() => port.close(), order)))?.value, 'listingPort');
    assert.deepEqual([order, timers.map(({ ms }) => ms)], [[LINE], [PURCHASE_CLOSE_PART_MS]]);
    closes(resolve);
    await turn();
    await second(t);
    assert.deepEqual(order, [LINE, ...exits], name);
  }
});

test('a Listing port that never closes does not end the program while a purchase factory still closes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await closingWorld(t), listing = makeDelay(), purchase = makeDelay(), order = [], held = Promise.withResolvers(), exit = code => order.push(code);
  const port = createDisplayListingVerifier(w.purchaseConfig, { fetchImpl: w.runtimeDeps.fetchImpl, partDelay: listing.partDelay, exit });
  await port.ready();
  let isAsked = false;
  const { factory } = w.openFactory({ seams: { partDelay: purchase.partDelay, exit, fetchImpl: () => { isAsked = true; return held.promise; } } }), opening = factory.get().then(() => null, error => error.code);
  for (let i = 0; i < 500 && !isAsked; i++) await turn();
  ownerCloseHook.onClose = NEVER;
  const closed = factory.close();
  isIncomplete((await runOut(listing.timers, endProgram(() => port.close(), order)))?.value, 'listingPort');
  for (let i = 0; i < 3; i++) await second(t);
  assert.deepEqual(order, [LINE], 'the factory may still hold the wallet lock');
  held.reject(new TypeError('fetch failed'));
  assert.notEqual(await opening, null);
  await closed;
  await second(t);
  assert.deepEqual(order, [LINE, 1]);
});

const FAULT = new Error('a private text of the connection'), CLOSE_LINE = 'dacs-buyer close: purchase_close_incomplete\n';
/** A world whose node answers nothing more once a connection was made, until `release()`. `reached` resolves with the first request that waits. */
async function heldWorld(t) {
  const held = Promise.withResolvers(), reached = Promise.withResolvers();
  let isHolding = false;
  const w = await closingWorld(t, { async chain() { if (isHolding && ownerCloseHook.created) { reached.resolve(); await held.promise; } } });
  ownerCloseHook.reset();
  return { w, hold() { isHolding = true; }, reached: reached.promise, release: held.resolve };
}

for (const [name, isOpen] of [['is open', true], ['is still being set up', false]])
  test(`a connection for Listings that ${name} and fails to close is reported as an incomplete close with exit code 1`, async t => {
    const { exitCode } = process;
    t.after(() => { process.exitCode = exitCode; });
    process.exitCode = 0;
    const { w, hold, reached, release } = await heldWorld(t), call = await w.serverTools(), lines = [];
    if (!isOpen) hold();
    const shown = call('dacs_get_listing', w.request).catch(() => null);
    await (isOpen ? shown : reached);
    assert.equal(ownerCloseHook.created, 1);
    ownerCloseHook.onClose = async () => { throw FAULT; };
    t.mock.method(process.stderr, 'write', line => { lines.push(String(line)); return true; });
    const closing = w.closeServer().then(() => null, error => error);
    release();
    const error = await closing;
    await shown;
    assert.deepEqual([error?.code, error?.details, error?.cause], ['purchase_close_incomplete', { failed: ['listingPort'] }, FAULT]);
    assert.deepEqual([lines.filter(line => line.startsWith('dacs-buyer close')), process.exitCode, lines.join('').includes(FAULT.message)], [[CLOSE_LINE], 1, false]);
  });

test('a purchase factory whose connection is still being set up at the close and fails to close reports the same', async t => {
  const { w, hold, reached, release } = await heldWorld(t);
  hold();
  const opening = w.factory.get().then(() => null, error => error.code);
  await reached;
  ownerCloseHook.onClose = async () => { throw FAULT; };
  const closing = w.factory.close().then(() => null, error => error);
  release();
  const error = await closing;
  assert.deepEqual([error?.code, error?.details, error?.cause], ['purchase_close_incomplete', { failed: ['listingPort'] }, FAULT]);
  assert.equal(await opening, 'purchase_composition_closed');
});

test('a Listing close waits for the repeat to finish telling the seller about a payment and give back the wallet lock', async t => {
  const { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
  const now = performance.now();
  t.mock.method(performance, 'now', () => now);
  let hidden = true;
  const w = await closingWorld(t, { onRead(name, world) {
    if (hidden && world?.node.broadcasts === 2 && ['getTransactionStatus', 'getTxByHash'].includes(name)) throw new TypeError('fetch failed');
  } });
  const { adapter } = await w.factory.get(), first = await adapter.buy(w.request);
  await Promise.allSettled(w.visits);
  assert.ok(['payment_handoff', 'broadcast_reported', 'payment_uncertain'].includes(first.status), JSON.stringify(first));
  assert.equal(first.outcome.class, 'unknown');
  const lock = `${w.keystorePath}.purchase-lock`, order = [], { partDelay, timers } = makeDelay();
  const port = createDisplayListingVerifier(w.purchaseConfig, { fetchImpl: w.runtimeDeps.fetchImpl, partDelay, exit: code => order.push([code, existsSync(lock)]) });
  await port.ready();

  const asked = Promise.withResolvers(), silent = Promise.withResolvers(), { routes } = w.sellers.at(-1);
  const commands = `POST ${DACS_SELLER_SESSION_PATHS.commands}`, answer = routes[commands];
  routes[commands] = options => {
    if (JSON.parse(Buffer.from(options.body).toString()).body.route !== DACS_SELLER_HTTP_PATHS.payments) return answer(options);
    asked.resolve(true);
    return silent.promise;
  };
  hidden = false;
  const sent = w.effects(), repeat = adapter.buy(w.request).finally(() => order.push('repeat'));
  try {
    assert.equal(await Promise.race([asked.promise, repeat]), true);
    assert.ok(existsSync(lock));
    await w.factory.close();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    ownerCloseHook.onClose = NEVER;
    isIncomplete((await runOut(timers, endProgram(() => port.close(), order)))?.value, 'listingPort');
    await second(t);
    assert.deepEqual(order, [LINE]);
  } finally {
    silent.reject(new Error('seller timeout'));
    await assert.rejects(repeat, { code: 'writes_stopped' });
  }
  assert.equal(existsSync(lock), false);
  assert.deepEqual(w.effects(), sent);
  await second(t);
  assert.deepEqual(order, [LINE, 'repeat', [1, false]]);
});

test('the factory and the closer allow a held wallet lock one drain interval from the report', async t => {
  const { createPurchaseJournal } = await import('../../src/journal.mjs');
  const w = await closingWorld(t), { partDelay, timers } = makeDelay(), order = [];
  const { factory } = w.openFactory({ seams: { partDelay, exit: code => order.push(['factory', code]) } });
  await factory.get();
  const closer = createCloser({ partDelay, exit: code => order.push(['closer', code]) });
  closer.own('page', NEVER);
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  const locked = createPurchaseJournal({ keystorePath: w.keystorePath }).open({ whileLocked() { held.resolve(); return release.promise; } });
  await Promise.race([held.promise, locked]);
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    ownerCloseHook.onClose = NEVER;
    isIncomplete((await runOut(timers, endProgram(() => factory.close(), order)))?.value, 'transportOwner');
    isIncomplete((await runOut(timers, endProgram(() => closer.close(), order)))?.value, 'page');
    t.mock.timers.tick(PURCHASE_CLOSE_DRAIN_MS - 1);
    assert.deepEqual(order, [LINE, LINE]);
    assert.ok(existsSync(`${w.keystorePath}.purchase-lock`));
    t.mock.timers.tick(1);
    assert.deepEqual(order, [LINE, LINE, ['factory', 1], ['closer', 1]]);
  } finally {
    release.resolve();
    await locked;
  }
});

for (const retry of [false, true])
  test(`a factory ${retry ? 'clears a connection close error on a successful retry' : 'reports a connection close error when setup also fails'}`, async t => {
    const w = await closingWorld(t), started = Promise.withResolvers(), held = Promise.withResolvers();
    ownerCloseHook.reset();
    let fail = true;
    const fetchImpl = (input, init) => {
      if (!fail || !ownerCloseHook.created) return w.runtimeDeps.fetchImpl(input, init);
      started.resolve(true);
      return held.promise;
    };
    const { factory } = w.openFactory({ seams: { fetchImpl } }), opening = factory.get().then(() => null, error => error);
    assert.equal(await Promise.race([started.promise, opening]), true);
    ownerCloseHook.onClose = async () => { throw FAULT; };
    const close = () => factory.close().then(() => null, error => error);
    const closing = retry ? null : close();
    held.reject(new TypeError('fetch failed'));
    assert.ok(await opening);
    assert.equal(ownerCloseHook.calls, 1);
    if (retry) {
      fail = false;
      ownerCloseHook.onClose = null;
      await factory.get();
      assert.equal(await close(), null);
      assert.equal(ownerCloseHook.calls, 2);
    } else {
      const error = await closing;
      assert.deepEqual([error?.code, error?.details, error?.cause], ['purchase_close_incomplete', { failed: ['listingPort'] }, FAULT]);
    }
  });

test('the factory ends after reporting a stuck connection whose setup finished during shutdown', async t => {
  const { w, hold, reached, release } = await heldWorld(t), { partDelay, timers, waitForDrain } = makeDelay(), order = [];
  const { factory } = w.openFactory({ seams: { partDelay, exit: code => order.push(code) } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  hold();
  const opening = factory.get().then(() => null, error => error.code);
  await Promise.race([reached, opening]);
  ownerCloseHook.onClose = NEVER;
  const ending = endProgram(() => factory.close(), order);
  assert.equal((await waitForDrain()).ms, PURCHASE_CLOSE_DRAIN_MS);
  release();
  assert.equal(await opening, 'purchase_composition_closed');
  isIncomplete((await runOut(timers, ending))?.value, 'listingPort');
  assert.deepEqual(order, [LINE]);
  await second(t);
  assert.deepEqual(order, [LINE, 1]);
});

test('a part still closing after a failed opening ends the program only after the factory reports it', async t => {
  const w = await closingWorld(t), { partDelay, timers } = makeDelay(), order = [], unwinding = Promise.withResolvers();
  observed.change.createApprovalGuard = (real, options) => ({ ...real(options), close() { unwinding.resolve(); return NEVER(); } });
  const { factory } = w.openFactory({ seams: { partDelay, exit: code => order.push(code), stopWithClient() { throw FAULT; } } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opening = factory.get().then(() => null, error => error);
  await Promise.race([unwinding.promise, opening]);
  assert.equal((await runOut(timers, opening))?.value, FAULT);
  await second(t);
  assert.deepEqual(order, []);
  isIncomplete(await endProgram(() => factory.close(), order), 'guard');
  assert.deepEqual(order, [LINE]);
  await second(t);
  assert.deepEqual(order, [LINE, 1]);
});

test('the factory checks a stuck guard when the wallet lock is released after the report', async t => {
  const { createPurchaseJournal } = await import('../../src/journal.mjs');
  const w = await closingWorld(t), { partDelay, timers } = makeDelay(), order = [];
  observed.change.createApprovalGuard = (real, options) => ({ ...real(options), close: NEVER });
  const { factory } = w.openFactory({ seams: { partDelay, exit: code => order.push(code) } });
  await factory.get();
  const journal = createPurchaseJournal({ keystorePath: w.keystorePath });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await journal.open({ async whileLocked() {
    isIncomplete((await runOut(timers, endProgram(() => factory.close(), order)))?.value, 'guard');
    await second(t);
    assert.deepEqual(order, [LINE]);
  } });
  assert.equal(existsSync(`${w.keystorePath}.purchase-lock`), false);
  await second(t);
  assert.deepEqual(order, [LINE, 1]);
});
