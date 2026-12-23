import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createFixtureSeller, fixtureOffer } from '../../src/adapters.mjs';
import { createMemoryStore } from '../../src/engine.mjs';
import { DEC16_TESTNET, DEC16_BLOCK_ONE_HASH } from '../../src/admission.mjs';

const path = name => fileURLToPath(new URL(name, import.meta.url));
const self = path(''), launcher = path('../../scripts/demo-pty.py');
const server = path('../../src/server.mjs'), demo = path('../../src/demo.mjs'), log = process.env.BUYER_EVENTS;
const now = 1_800_000_000_000;
const fixture = { listingId: 'fixture-report', version: 1, seller: 'fixture-seller' };
let state;
function record(name) {
  state.events.push(name);
  if (log) fs.appendFileSync(log, name + '\n');
}
/** Start a fresh observation for a factory call. */
export function reset(options = {}) {
  state = { events: [], links: [], active: [], clock: now, store: createMemoryStore(), ...options };
  return state;
}
function page(real, options) {
  const instance = real(options);
  return { ...instance, async prepare(input) {
    const s = state, index = s.links.length;
    record('prepare');
    assert.equal(typeof input.stopped, 'function');
    s.stopped ??= input.stopped;
    assert.equal(input.stopped, s.stopped);
    assert.ok(Number.isSafeInteger(input.expiresAt));
    const remaining = input.expiresAt - options.now();
    if (log) assert.ok(remaining > 0 && remaining <= 300_000);
    else assert.equal(remaining, 300_000);
    if (s.rejectAt === index) { record('waiting'); s.waiting.resolve(); await s.barrier.promise; }
    const hold = await instance.prepare(input);
    s.links.push(hold.url);
    if (Number(process.env.DELAY_STEP) === index + 1) {
      record('waiting');
      await s.barrier.promise;
    }
    record('ready');
    const decision = hold.decision.then(yes => { record(yes ? "yes" : "no"); s.afterDecision?.(); return yes; });
    decision.catch(() => {});
    return { ...hold, cancel() { record('cancel'); hold.cancel(); },
      activate() {
        record('activate');
        if (s.failActivation) throw Error('private activation error');
        hold.activate();
        s.active[index]?.resolve(hold.url);
      },
      decision };
  } };
}
function lease(real, terminal, request) {
  if (!state.signal) request.signal.addEventListener('abort', () => { record('abort'); state.barrier?.resolve(); }, { once: true });
  state.signal ??= request.signal;
  assert.equal(request.signal, state.signal);
  return real({ acquire() {
    const acquired = terminal.acquire();
    record('open');
    return {
      write(url) { assert.ok(url === state.links.at(-1)); acquired.write(url); record('written'); },
      close() { acquired.close(); record('closed'); },
    };
  } }, request);
}
async function runtime(real, env, deps) {
  record(env.DACS_BUYER_WALLET_MODE);
  const original = await real(env, deps);
  state.runtime = original;
  if (!original.seller) return state.modify?.(original) ?? original;
  assert.equal(original.actions.mode, 'simulated-fixture');
  if (!env.DACS_BUYER_FIXTURE_ORIGIN) assert.deepEqual(Object.keys(env).sort(),
    ['DACS_BUYER_FIXTURE_ORIGIN', 'DACS_BUYER_WALLET_MODE']);
  const wallet = original.actions;
  for (const method of ['start', 'purchase']) {
    const invoke = wallet[method];
    wallet[method] = (...args) => { record(method); return invoke(...args); };
  }
  if (log) return original;
  const offer = { ...fixtureOffer(now), expiresAt: now + 3_600_000 };
  const seller = createFixtureSeller(offer), quote = seller.quote;
  let reads = 0;
  seller.quote = id => { if (++reads === 2 && "invalid" in state) state.clock = state.invalid; return quote(id); };
  return { ...original, seller };
}
function engine(real, deps) {
  const s = state, store = s.store; s.finished = Promise.withResolvers(); s.wallet = deps.wallet;
  const buyer = real({ ...deps, store: { ...store, async savePurchase(id, row) {
    if (row.status === 'awaiting_first_approval') record('reserved');
    s.saved = row;
    return store.savePurchase(id, row);
  } } });
  s.engine = buyer;
  return { ...buyer, async buy(...args) {
    try { return await buyer.buy(...args); }
    catch (error) {
      s.reason = error.message;
      if (log) fs.writeFileSync(log + '.reason', error.message);
      throw error;
    } finally { s.finished.resolve(); }
  } };
}
function marker(real, target) {
  if (state.probe === 'throw') throw Error('private probe failure');
  if (state.probe === 'invalid') return undefined;
  return real(target);
}
/** Forward dependencies in the isolated server import, recording only fixture events. */
export const observe = {
  createPageApproval: page, withApprovalTerminal: lease, createBuyer: engine,
  createPurchaseRuntime: runtime, markerPresent: marker, killSwitchEngaged: marker,
  createChainReader(real, options) {
    record('reader');
    state.reader = options;
    return real(options);
  },
};

const modules = { 'page.mjs': 'createPageApproval', 'approval-terminal.mjs': 'withApprovalTerminal',
  'engine.mjs': 'createBuyer', 'runtime.mjs': 'createPurchaseRuntime', 'chain-reader.mjs': 'createChainReader',
  'config.js': 'markerPresent', 'mandates.js': 'killSwitchEngaged' };
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/src/server.mjs')) {
      if (specifier === './listing.mjs' && state.block) { record('import'); throw state.block; }
      const name = modules[specifier.split('/').at(-1)];
      if (name) return { url: next(specifier).url + '?observe=' + name, shortCircuit: true };
    }
    return next(specifier);
  },
  load(url, context, next) {
    const [source, name] = url.split('?observe=');
    if (!name) return next(url);
    return { format: 'module', shortCircuit: true, source: `
      import {observe} from '${import.meta.url}';
      import {${name} as real} from '${source}';
      export * from '${source}';
      export const ${name} = (...args) => observe.${name}(real, ...args);` };
  },
});

/** Create an isolated state directory and remove it after the case. */
export function directory(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'buyer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** Use a local block pair and an address-only keystore. Reject unexpected reads. */
export function keyless(dir, mismatch) {
  const key = join(dir, 'wallet.json'), rpc = 'https://rpc.invalid/';
  fs.writeFileSync(key, JSON.stringify({ address: '0x' + 'b'.repeat(64) }));
  const env = { DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: key,
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_NETWORK: 'testnet',
    DEMOS_RPC_URL: rpc, DACS_DIRECTORY_ORIGIN: 'https://directory.invalid' };
  const admission = [], clock = () => now;
  const fetchImpl = async (url, init) => {
    const { blockNumber } = JSON.parse(init.body).params[0].data;
    assert.equal(url, rpc);
    assert.ok([0, 1].includes(blockNumber));
    const body = blockNumber === 0 ? { result: 400, response: 'error' } :
      { result: 200, response: { id: 2, number: 1, hash: DEC16_BLOCK_ONE_HASH, status: 'confirmed',
        content: { previousHash: mismatch ? '0'.repeat(64) : DEC16_TESTNET.chainIdentity } } };
    const response = Response.json(body);
    return { url, status: 200, redirected: false, headers: response.headers, body: response.body };
  };
  const observeAdmission = event => {
    if (event.fn.name === 'createTestnetAdmission') admission.push(event);
  };
  return { env, clock, admission, runtimeDeps: { fetchImpl, now: clock, observe: observeAdmission } };
}

/** Run a real handler with a controlled clock, lease and memory store. */
export async function session(t, options = {}) {
  const s = reset({ ...options, dir: directory(t), active: [Promise.withResolvers(), Promise.withResolvers()] });
  const { createBuyerServerFromEnv } = await import('../../src/server.mjs');
  const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
  const terminal = createApprovalTerminal({ openSync: () => 1, closeSync() {},
    writeSync: (_, url) => s.write?.(s.links.length, url) ?? Buffer.byteLength(url) });
  const host = await createBuyerServerFromEnv({ DEMOS_STATE_DIR: s.dir, ...options.env },
    { clock: () => s.clock, terminal, ...options.deps });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'local', version: '1' });
  t.after(async () => { await client.close(); await host.close(); });
  await host.connect(a);
  await client.connect(b);
  s.call = (name, args) => client.callTool({ name, arguments: args });
  s.buy = () => s.call('dacs_buy', fixture);
  s.link = index => Promise.race([s.active[index].promise, s.result.then(() => assert.fail('page missing'))]);
  s.client = client;
  return s;
}

/** Submit a local, same-origin decision. Return zero if the page has closed. */
export async function answer(url, yes = true) {
  const response = await fetch(url + (yes ? '/approve' : '/deny'), { method: 'POST',
    headers: { origin: new URL(url).origin }, redirect: 'error', signal: AbortSignal.timeout(2000) }).catch(() => null);
  return response?.status ?? 0;
}

/** Launch the real controller with or without a terminal, returning private observations. */
export async function cli(options = {}) {
  const cmd = options.detached ? 'setsid' : 'python3';
  const args = [...(options.detached ? [] : [launcher]), process.execPath, self, JSON.stringify(options)];
  const env = { PATH: process.env.PATH, TMPDIR: tmpdir() };
  const { stdout, stderr } = await promisify(execFile)(cmd, args, { env, timeout: 15000 });
  assert.equal(stderr, '');
  return JSON.parse(stdout);
}
async function controller(options) {
  const { createServer } = await import('node:http');
  const dir = fs.mkdtempSync(join(tmpdir(), 'pty-')), events = join(dir, 'events');
  fs.writeFileSync(events, '');
  const env = { DEMOS_STATE_DIR: dir, BUYER_EVENTS: events, DELAY_STEP: String(options.delay ?? 0) };
  const offer = fixtureOffer(), seen = () => fs.readFileSync(events, 'utf8').trim().split('\n');
  const seller = createServer((req, res) => {
    res.setHeader('x-dacs-simulation', 'simulated-fixture');
    res.end(JSON.stringify(req.url === '/listings' ? [offer] : offer));
  });
  const client = new Client({ name: 'pipe', version: '1' }, { capabilities: options.elicit ? { elicitation: { form: {} } } : {} });
  const result = {}, links = [];
  let pending;
  try {
    if (options.change || options.network || options.demo) {
      await new Promise(resolve => seller.listen(0, '127.0.0.1', resolve));
      env.DACS_BUYER_FIXTURE_ORIGIN = 'http://127.0.0.1:' + seller.address().port;
      if (options.network) offer.network = 'unsupported';
    }
    const entry = options.demo ? [demo, '--fixture-buyer', env.DACS_BUYER_FIXTURE_ORIGIN, dir] : [server];
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', self, ...entry], env, stderr: 'pipe' });
    let diagnostics = '';
    transport.stderr.on('data', chunk => { diagnostics += chunk; });
    client.onerror = error => { diagnostics += error.message; };
    await client.connect(transport);
    result.names = (await client.listTools()).tools.map(tool => tool.name);
    const call = (name, args) => client.callTool({ name, arguments: args });
    result.search = await call('dacs_search', {});
    result.quote = await call('dacs_get_listing', fixture);
    result.before = seen();
    if (!options.network) {
      pending = call('dacs_buy', fixture).catch(() => null);
      for (let step = 1; !options.detached && step <= 2; step++) {
        const waiting = options.delay === step;
        const ready = () => waiting ? seen().includes('waiting') : seen().filter(e => e === 'activate').length === step;
        const signal = AbortSignal.timeout(4000);
        const listener = fs.watch(events);
        try {
          await Promise.race([pending, new Promise((resolve, reject) => {
            signal.onabort = () => reject(Error('missing page event'));
            listener.on('change', () => { if (ready()) resolve(); });
            if (ready()) resolve();
          })]);
        } finally { listener.close(); }
        if (waiting) { await client.close(); break; }
        if (!ready()) break;
        const bytes = Buffer.alloc(128);
        const url = bytes.toString('utf8', 0, fs.readSync(Number(process.env.DEMO_MASTER), bytes));
        assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/a\/[\w-]{43}$/.test(url) && !links.includes(url));
        links.push(url);
        if (options.expire) { fs.writeFileSync(join(dir, 'expire'), ''); break; }
        if (options.duplicate && step === 1) result.duplicate = await call('dacs_buy', fixture);
        if (options.step === step) Object.assign(offer, options.change);
        assert.equal(await answer(url), 200);
      }
      result.buy = await pending;
      if (fs.existsSync(events + '.reason')) result.reason = fs.readFileSync(events + '.reason', 'utf8');
    }
    if (!options.delay) result.status = await call('dacs_purchase_status', { purchaseId: result.buy?.structuredContent?.purchaseId ?? 'unknown' });
    await client.close();
    assert.ok(!diagnostics && !links.some(url => JSON.stringify(result).includes(url.slice(-43))));
    console.log(JSON.stringify({ ...result, events: seen(), pages: links.length }));
  } finally {
    await client.close();
    await pending;
    seller.closeAllConnections();
    seller.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (log) {
  reset({ barrier: Promise.withResolvers() });
  process.stdin.prependOnceListener('end', () => record('eof'));
  const register = McpServer.prototype.registerTool;
  McpServer.prototype.registerTool = function (...args) {
    this.server.onclose = () => record('prior');
    return register.apply(this, args);
  };
} else if (process.argv[1] === self) {
  if (process.argv[2]) await controller(JSON.parse(process.argv[2]));
  else test('the launcher gives the controller a private controlling terminal', async () => {
    const probe = "const fs=require('fs');fs.writeFileSync('/dev/tty','ok');const b=Buffer.alloc(2);fs.readSync(+process.env.DEMO_MASTER,b);console.log(String(b))";
    const { stdout, stderr } = await promisify(execFile)('python3', [launcher, process.execPath, '-e', probe], { env: { PATH: process.env.PATH }, timeout: 5000 });
    assert.equal(stdout, 'ok\n');
    assert.equal(stderr, '');
  });
}
