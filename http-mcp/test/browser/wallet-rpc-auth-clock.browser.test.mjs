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
import { digest } from '../helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { testBrowser } from '../helpers/portal-tp1.mjs';
import { checkAuthentication, clockRows, transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';

const KINDS = ['pay', 'create'];

// The headers of every authenticated request of `sends` payments or CREATEs, in the order the wallet sent them.
function authenticated(w, sends = 1) {
  const phases = w.events.filter((event) => ['bind', 'signature', 'broadcast', 'release'].includes(event));
  const bindings = w.bindingHeaders.filter((headers, i) => phases[i] !== 'release'), posts = w.posts.map(({ headers }) => headers);
  assert.deepEqual([bindings.length, posts.length], [3 * sends, 2 * sends]);
  return Array.from({ length: sends }, (_, i) => {
    const [bind, signature, claim] = bindings.slice(3 * i), [confirmTx, broadcastTx] = posts.slice(2 * i);
    return [bind, signature, confirmTx, claim, broadcastTx];
  }).flat();
}
const increasing = (values) => values.every((value, i) => i === 0 || value > values[i - 1]);

test('the shipped runtime\'s confirm and broadcast calls and the binding calls carry strictly increasing timestamps at repeated, coarse and backward ticks', async (t) => {
  for (const kind of KINDS) for (const tick of [(start) => start, (start) => Math.floor(start / 1000) * 1000, (start, n) => start - n]) {
    const w = await transactionWallet(t, kind), start = Date.now(), address = w.demos.getAddress();
    let reads = 0;
    const now = t.mock.method(Date, 'now', () => tick(start, reads++));
    assert.equal((await w.send()).success, true);
    now.mock.restore();
    const headers = authenticated(w), stamps = headers.map((sent) => checkAuthentication(address, sent));
    assert.ok(increasing(stamps), String(stamps));
    // The wallet signed exactly the sent identity and timestamp, once each and in that order.
    assert.deepEqual(w.auths, headers.map(({ identity, timestamp }) => digest(`${identity}:${timestamp}`)));
    w.restore();
  }
});

test('binding calls and the runtime\'s own calls of one wallet draw from one sequence, also across two tabs and after a reload', async (t) => {
  const w = await transactionWallet(t, 'pay'), address = w.demos.getAddress(), start = Date.now();
  const other = await w.tab();
  // Every read of the device clock gives the same time, so only the shared row can keep two timestamps apart.
  t.mock.method(Date, 'now', () => start);
  const answers = await Promise.all([w.send(), w.send({ ...w.effect, operationId: 'other' }, other)]);
  assert.deepEqual(answers.map(({ success }) => success), [true, true]);
  const stamps = authenticated(w, 2).map((headers) => checkAuthentication(address, headers));
  assert.deepEqual(stamps, Array.from({ length: 10 }, (_, i) => start + i));
  assert.deepEqual([...clockRows(w)], [[JSON.stringify(address), start + 9]]);
  await w.reload();
  assert.equal((await w.send({ ...w.effect, operationId: 'later' })).success, true);
  assert.equal(checkAuthentication(address, w.bindingHeaders[8]), start + 10);
  assert.deepEqual([...clockRows(w)], [[JSON.stringify(address), start + 14]]);
});

test('no authenticated request leaves the wallet with a timestamp its sequence did not issue, and Date.now is not replaced', async (t) => {
  const now = Date.now;
  for (const kind of KINDS) {
    const w = await transactionWallet(t, kind), address = w.demos.getAddress();
    assert.equal((await w.send()).success, true);
    const issued = w.indexedDB.transactions.flatMap(({ writes }) => writes).filter(({ store }) => store === 'timestamps').map(({ value }) => value);
    assert.deepEqual(authenticated(w).map((headers) => checkAuthentication(address, headers)), issued);
    // An address that is not the approved relay gets no request, and no timestamp is spent on it.
    const rows = [...clockRows(w)], calls = globalThis.fetch.mock.callCount();
    await assert.rejects(w.demos._doPost('http://127.0.0.2/portal/api/devnet-native-wallet-rpc', { method: 'execute', params: [{ extra: 'confirmTx', data: w.signed }] }, {}));
    await assert.rejects(w.demos._doPost('http://127.0.0.2/portal/api/devnet-native-wallet-rpc', { method: 'nodeCall', params: [{ message: 'getNetworkInfo' }] }, {}),
      { code: 'tp1_local_binding_invalid' });
    assert.deepEqual([[...clockRows(w)], globalThis.fetch.mock.callCount()], [rows, calls]);
    assert.equal(Date.now, now);
    w.restore();
  }
});

test('a replayed authentication header is refused by the relay and not retried', async (t) => {
  for (const kind of KINDS) {
    // The relay's own rule: each timestamp of an identity is accepted once. It has seen the first one already.
    const w = await transactionWallet(t, kind), start = Date.now(), seen = new Set([String(start)]);
    const now = t.mock.method(Date, 'now', () => start);
    const replayed = ({ headers }) => {
      if (headers.timestamp === undefined) return undefined;
      const used = seen.has(headers.timestamp);
      seen.add(headers.timestamp);
      return used ? Response.json({ error: 'wallet_auth_replayed' }, { status: 409 }) : undefined;
    };
    w.phase = (phase, init) => replayed(init);
    w.receive = replayed;
    const answer = await w.send();
    assert.deepEqual([answer.error.code, answer.data], ['wallet_auth_replayed', { lane: w.lane, state: 'held' }]);
    assert.deepEqual([w.events.filter((event) => event !== 'network'), w.inputs, w.rows()], [['bind'], [], []]);
    // A new request authenticates with new timestamps while the device clock stands still, and none is refused.
    assert.equal((await w.send()).success, true);
    assert.deepEqual([...seen], Array.from({ length: 6 }, (_, i) => String(start + i)));
    now.mock.restore();
    w.restore();
  }
});

test('a refused authentication says held before signing and unknown after a send, and never sends the transaction twice', async (t) => {
  for (const kind of KINDS) for (const at of ['bind', 'confirmTx', 'broadcastTx']) {
    const w = await transactionWallet(t, kind), refused = () => Response.json({ error: 'wallet_auth_stale' }, { status: 409 });
    if (at === 'bind') w.phase = (phase) => (phase === 'bind' ? refused() : undefined);
    else w.reply = (extra) => (extra === at ? refused() : undefined);
    const answer = await w.send();
    if (at === 'bind') {
      assert.deepEqual([answer.error.code, answer.data], ['wallet_auth_stale', { lane: w.lane, state: 'held' }]);
      assert.deepEqual([w.inputs, w.rows(), w.posts], [[], [], []]);
      w.phase = undefined;
      assert.equal((await w.send()).success, true, 'nothing was signed, so a new request may pay');
    } else {
      assert.deepEqual([answer.error.code, answer.data.state, answer.data.hash], ['outcome_unknown', 'unknown', w.signed.hash]);
      const last = w.rows().at(-1);
      assert.deepEqual([last.kind, last.cause.code], [(at === 'confirmTx' ? 'confirm' : 'broadcast') + '-unknown', 'bounded_status']);
      w.reply = undefined;
      assert.equal((await w.send()).error.code, 'outcome_unknown');
      assert.equal(w.posts.filter(({ extra }) => extra === at).length, 1);
      assert.equal(w.inputs.length, 1);
    }
    w.restore();
  }
});

test('the wallet authenticates through the runtime\'s raw option under its lock, and refuses the same 64-hex text from a page', async (t) => {
  for (const kind of KINDS) {
    const messages = [];
    let locked = false;
    const w = await transactionWallet(t, kind, { extend: (Runtime) => class extends Runtime {
      async signMessage(message, options) { messages.push({ message, options, locked }); return super.signMessage(message, options); }
    } });
    const { request } = w.locks;
    w.locks.request = (name, options, work) => request(name, options, async (lock) => {
      if (!name.startsWith('dacs-wallet-effects:')) return work(lock);
      locked = true;
      try { return await work(lock); } finally { locked = false; }
    });
    assert.equal((await w.send()).success, true);
    assert.equal(messages.length, 5);
    for (const [i, { message, options, locked: held }] of messages.entries()) {
      const { identity, timestamp } = authenticated(w)[i];
      assert.deepEqual([message, options, held], [digest(`${identity}:${timestamp}`), { algorithm: 'ed25519', raw: true }, true]);
    }
    const signed = w.auths.length + w.inputs.length;
    const page = await w.session.request({ method: 'sign', params: [messages[0].message], effect: { ...w.effect, purpose: 'completion', approvalRevision: 'revision', submit: async () => 'accepted' } });
    assert.equal(page.error.code, 'transaction_preimage_refused');
    assert.equal(w.auths.length + w.inputs.length, signed);
    w.restore();
  }
});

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
