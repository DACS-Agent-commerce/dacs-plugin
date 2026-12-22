import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import { chromeSkipReason, EMBEDDED_WALLET_DIR } from '../helpers/embedded-wallet-fixtures.mjs';
import { testBrowser } from '../helpers/portal-tp1.mjs';

const browserOnly = { skip: chromeSkipReason(), timeout: 30000 };

async function clockTab(context) {
  const page = await context.newPage();
  await page.route('http://127.0.0.1/**', route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    return file ? route.fulfill({ path: join(EMBEDDED_WALLET_DIR, file), contentType: 'text/javascript' }).catch(() => route.abort())
      : route.fulfill({ body: '<title>Clock</title>', contentType: 'text/html' });
  });
  await page.goto('http://127.0.0.1/');
  await page.evaluate(async () => {
    const originalNow = Date.now;
    const { createRpcAuthClock, RPC_AUTH_CLOCK_DB_NAME, RPC_AUTH_FRESHNESS_MS } = await import('/rpc-auth-clock.mjs');
    if (RPC_AUTH_CLOCK_DB_NAME !== 'dacs-wallet-rpc-auth-clock-v1' || RPC_AUTH_FRESHNESS_MS !== 120000) throw Error('clock contract');
    window.tick = 200000;
    window.clockFor = (digit = 'a', storage = indexedDB) => createRpcAuthClock({
      walletId: '0x' + digit.repeat(64), indexedDB: storage, now: () => window.tick,
    });
    window.clock = window.clockFor();
    window.unchanged = () => originalNow === Date.now;
  });
  return page;
}

test('repeated coarse and backward ticks allocate increasing timestamps per wallet', browserOnly, async t => {
  const page = await clockTab(await (await testBrowser(t)).newContext());
  assert.deepEqual(await page.evaluate(async () => {
    const values = [];
    for (window.tick of [200000, 200000, 201000, 200000]) values.push(await window.clock.next());
    return [...values, await window.clockFor('b').next(), window.unchanged()];
  }), [200000, 200001, 201000, 201001, 200000, true]);
});

test('two tabs racing on one wallet share a single sequence across backward ticks', browserOnly, async t => {
  const context = await (await testBrowser(t)).newContext();
  const tabs = await Promise.all([clockTab(context), clockTab(context)]);
  for (const offset of [0, 12]) {
    const results = await Promise.all(tabs.map(tab => tab.evaluate(async () => {
      const values = [];
      for (let i = 0; i < 6; i++) {
        values.push(await window.clock.next());
        window.tick -= 5;
      }
      return values;
    })));
    for (const values of results) assert.deepEqual(values, [...values].sort((a, b) => a - b));
    assert.deepEqual(results.flat().sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => 200000 + offset + i));
  }
});

test('a timestamp beyond the freshness window is refused before signing or sending', browserOnly, async t => {
  const page = await clockTab(await (await testBrowser(t)).newContext());
  assert.deepEqual(await page.evaluate(async () => {
    const first = await window.clock.next();
    window.tick = first + 1 - 120000;
    const edge = await window.clock.next();
    let signed = 0, sent = 0, code;
    try { await window.clock.next(); signed++; sent++; } catch (error) { code = error.code; }
    window.tick = first;
    return [edge, code, signed, sent, (await indexedDB.databases()).map(db => db.name), await window.clockFor().next()];
  }), [200001, 'wallet_auth_clock', 0, 0, ['dacs-wallet-rpc-auth-clock-v1'], 200002]);
});

test('unavailable storage and weak durability refuse issuance before use', browserOnly, async t => {
  const page = await clockTab(await (await testBrowser(t)).newContext());
  assert.deepEqual(await page.evaluate(async () => {
    const original = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (stores, mode) { return original.call(this, stores, mode, { durability: 'relaxed' }); };
    const results = [];
    for (const storage of [null, indexedDB]) {
      try { results.push(await window.clockFor('a', storage).next()); }
      catch (error) { results.push([error.name, error.code]); }
    }
    IDBDatabase.prototype.transaction = original;
    return [...results, await window.clock.next()];
  }), [['EffectBoundaryRefusal', 'eb_indexeddb_unavailable'], ['EffectBoundaryRefusal', 'eb_durability_unavailable'], 200000]);
});

test('an aborted write after request success hands out no timestamp', browserOnly, async t => {
  const page = await clockTab(await (await testBrowser(t)).newContext());
  assert.deepEqual(await page.evaluate(async () => {
    const original = IDBObjectStore.prototype.put;
    let wrote = false, result;
    IDBObjectStore.prototype.put = function (...args) {
      const request = original.apply(this, args);
      request.addEventListener('success', () => { wrote = true; request.transaction.abort(); });
      return request;
    };
    try { result = await window.clock.next(); } catch (error) { result = error.code; }
    IDBObjectStore.prototype.put = original;
    return [wrote, result, await window.clockFor().next()];
  }), [true, 'eb_persist_failed', 200000]);
});

async function persistentTab(profile, run) {
  const child = spawn(process.env.DACS_TEST_CHROME, ['--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exit = once(child, 'exit');
  try {
    for await (const line of createInterface({ input: child.stderr })) {
      const endpoint = line.match(/DevTools listening on (ws:\/\/\S+)/);
      if (!endpoint) continue;
      const browser = await chromium.connectOverCDP(endpoint[1]);
      return await run(await clockTab(browser.contexts()[0]));
    }
    throw Error('browser exited before opening the profile');
  } finally {
    child.kill('SIGKILL');
    await exit;
  }
}

test('a browser killed after strict commit never reissues the timestamp', browserOnly, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'wallet-clock-'));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }));
  const issued = await persistentTab(profile, page => page.evaluate(async () => {
    let durability, complete = false;
    const original = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      const transaction = original.apply(this, args);
      durability = transaction.durability;
      transaction.addEventListener('complete', () => { complete = true; });
      return transaction;
    };
    return [await window.clock.next(), durability, complete];
  }));
  assert.deepEqual(issued, [200000, 'strict', true]);
  assert.equal(await persistentTab(profile, page => page.evaluate(() => window.clock.next())), 200001);
});
