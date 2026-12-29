// Bounded close waits for an in-flight factory construction and Listing port initialization,
// using fake partDelay timers (no real-time waits), plus malformed effectsStopped() handling.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { SpendLedger } from '../../dist/spend.js';
import { PURCHASE_CLOSE_DRAIN_MS, PURCHASE_CLOSE_PART_MS } from '../../src/composition-close.mjs';
import { createPurchaseJournal, hasWalletLock } from '../../src/journal.mjs';
import { createDisplayListingVerifier, createPurchaseFactory } from '../../src/runtime.mjs';
import { stepFeeCeilings } from '../../src/fee-ceilings.mjs';
import { trustedNode } from '../helpers/enrollment-proof-fixture.mjs';
import { stopWithClient } from '../../src/server.mjs';
import { createFactoryWorld, forget, observed } from '../helpers/factory-world.mjs';

function makeDelay() {
  const timers = [];
  const partDelay = (ms, signal) => new Promise((resolve, reject) => {
    timers.push({ ms, signal, end: resolve, fail: reject });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  async function waitForTimer({ afterReaders = false } = {}) {
    for (let i = 0; i < 200 && timers.length < (afterReaders ? 2 : 1); i++) await turn();
    if (afterReaders) {
      const readers = timers.shift();
      assert.deepEqual([readers?.ms, readers?.signal.aborted], [PURCHASE_CLOSE_PART_MS, true]);
    }
    assert.equal(timers.length, 1, 'expected one close part timer');
    return timers[0];
  }
  return { partDelay, timers, waitForTimer };
}

function makeConfig(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'close-limit-')));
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

test('listing port close() stops waiting at PURCHASE_CLOSE_PART_MS and closes a late owner once built', async t => {
  const config = makeConfig(t);
  const { partDelay, waitForTimer } = makeDelay();
  const held = Promise.withResolvers();
  const port = createDisplayListingVerifier(config, {
    partDelay,
    fetchImpl: () => held.promise,
  });
  const ready = port.ready();
  ready.catch(() => {});
  const closing = port.close();
  const timer = await waitForTimer();
  assert.equal(timer.ms, PURCHASE_CLOSE_PART_MS);
  timer.end();
  await assert.rejects(closing, error => {
    assert.equal(error.code, 'purchase_close_incomplete');
    assert.deepEqual(error.details, { failed: ['listingPort'] });
    assert.equal(error.cause?.code, 'purchase_close_timeout');
    return true;
  });
  // Unblock the stalled init; it must reject as closed and leave nothing open.
  held.resolve(Response.json({ result: 500, response: 'late' }, { status: 500 }));
  await assert.rejects(ready);
});

test('factory close() stops waiting for an in-flight construction at PURCHASE_CLOSE_DRAIN_MS', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const config = makeConfig(t);
  const { partDelay, waitForTimer } = makeDelay();
  const held = Promise.withResolvers(), requested = Promise.withResolvers();
  const exits = [];
  const factory = createPurchaseFactory(config, {
    partDelay,
    fetchImpl() { requested.resolve(); return held.promise; },
    stepFeeCeilings,
    disconnect: new AbortController(),
    stopWithClient,
    exit: code => exits.push(code),
  });
  const getting = factory.get();
  await Promise.race([requested.promise, getting.then(() => assert.fail('expected a pending opening'))]);
  const closing = factory.close();
  const timer = await waitForTimer({ afterReaders: true });
  assert.equal(timer.ms, PURCHASE_CLOSE_DRAIN_MS);
  timer.end();
  await assert.rejects(closing, error => {
    assert.equal(error.code, 'purchase_close_incomplete');
    assert.deepEqual(error.details, { failed: ['factory'] });
    assert.equal(error.cause?.code, 'purchase_close_timeout');
    return true;
  });
  held.resolve(Response.json({ result: 500, response: 'late' }, { status: 500 }));
  await assert.rejects(getting);
  // The opening has ended within the second that follows the report, so the timer leaves the program alone.
  t.mock.timers.tick(1_000);
  await turn();
  assert.deepEqual(exits, []);
});

for (const heldThroughExit of [false, true]) test(`a Listing waits through factory close with the wallet lock ${heldThroughExit ? 'held through the deadline' : 'released before the deadline'}`, async t => {
  const config = makeConfig(t), listing = makeDelay(), purchase = makeDelay(), exits = [];
  const held = Promise.withResolvers(), requested = Promise.withResolvers();
  const port = createDisplayListingVerifier(config, {
    fetchImpl: () => held.promise, partDelay: listing.partDelay, exit: code => exits.push(['listing', code]),
  });
  const factory = createPurchaseFactory(config, {
    fetchImpl() { requested.resolve(); return held.promise; },
    partDelay: purchase.partDelay, stepFeeCeilings, disconnect: new AbortController(), stopWithClient,
    exit: code => exits.push(['factory', code]),
  });
  const ready = assert.rejects(port.ready()), opening = assert.rejects(factory.get());
  await Promise.race([requested.promise, opening.then(() => assert.fail('expected a pending opening'))]);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const listed = assert.rejects(port.close(), { code: 'purchase_close_incomplete', details: { failed: ['listingPort'] } });
    (await listing.waitForTimer()).end();
    await listed;
    const checkDeadlines = () => {
      t.mock.timers.tick(1);
      assert.deepEqual(exits, [['factory', 1]]);
      t.mock.timers.tick(499);
      assert.deepEqual(exits, [['factory', 1]]);
      t.mock.timers.tick(1);
      assert.deepEqual(exits, [['factory', 1], ['listing', 1]]);
    };
    await createPurchaseJournal(config).open({ whileLocked: async () => {
      const closed = assert.rejects(factory.close(), { code: 'purchase_close_incomplete', details: { failed: ['factory'] } });
      const timer = await purchase.waitForTimer({ afterReaders: true });
      assert.equal(timer.ms, PURCHASE_CLOSE_DRAIN_MS);
      for (let ms = 0; ms <= timer.ms; ms += 1_000) t.mock.timers.tick(1_000);
      assert.deepEqual(exits, [], 'factory still closing');
      t.mock.timers.tick(500);
      timer.end();
      await closed;
      for (let ms = 500; ms < PURCHASE_CLOSE_DRAIN_MS; ms += 500) t.mock.timers.tick(500);
      t.mock.timers.tick(499);
      assert.equal(hasWalletLock(), true);
      assert.deepEqual(exits, [], 'lock still held after the factory report');
      if (heldThroughExit) {
        checkDeadlines();
        assert.equal(hasWalletLock(), true);
      }
    } });
    assert.equal(hasWalletLock(), false);
    if (!heldThroughExit) checkDeadlines();
  } finally {
    held.resolve(Response.json({ result: 500, response: 'late' }, { status: 500 }));
    await Promise.all([ready, opening]);
  }
});

test('a malformed answer from walletGuards.effectsStopped() counts as stopped', async t => {
  t.after(forget);
  const w = await createFactoryWorld(t);
  for (const bad of ['open', undefined, null, 0, {}, Promise.resolve(false)]) {
    let seenGuards;
    observed.change.createKeystoreWalletActions = async (real, options) => {
      const actions = await real(options);
      return { ...actions, guards: { ...actions.guards, effectsStopped: () => bad } };
    };
    observed.change.createBuyerAdapter = (real, options) => {
      seenGuards = options.guards;
      return real(options);
    };
    const { factory } = w.openFactory();
    await factory.get();
    assert.equal(factory.stoppedCallback()(), true, `factoryStopped for ${String(bad)} must be true`);
    assert.notEqual(seenGuards.effectsStopped(), false, `guards.effectsStopped() for ${String(bad)} must not answer false`);
    await factory.close();
  }
});
