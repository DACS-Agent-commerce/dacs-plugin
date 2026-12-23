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
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMemoryStore } from '../../src/engine.mjs';
import { chainCoords, DIRECTORY, localReplies, recordedRuntime, RPC, sellerDiscovery, sellerListing } from '../helpers/approval-child.mjs';
import { createFixtureSeller, createLoopbackSeller, fixtureOffer } from '../helpers/fixture-seller.mjs';

const path = name => fileURLToPath(new URL(name, import.meta.url));
const self = path(''), launcher = path('../helpers/pty-launcher.py');
const server = path('../../src/server.mjs'), log = process.env.BUYER_EVENTS;
const now = 1_800_000_000_000;
const fixture = { listingId: 'fixture-report', version: 1, seller: 'fixture-seller' };
let state;
function record(name) {
  state.events.push(name);
  if (log) fs.appendFileSync(log, name + '\n');
}
/** Start a fresh observation for a factory call. */
export function reset(options = {}) {
  state = { events: [], links: [], approvals: [], active: [], clock: now, store: createMemoryStore(), ...options };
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
  const s = state;
  record(env.DACS_BUYER_WALLET_MODE);
  const original = await real(env, deps ?? { fetchImpl: localReplies() });
  assert.equal(original.actions.mode, 'keystore-purchase-only');
  s.runtime = recordedRuntime(original, record, s.held);
  if (!s.held && !s.chain) s.seller = log ? s.origin ? createLoopbackSeller(s.origin) : createFixtureSeller() : changingSeller();
  return s.modify?.(s.runtime) ?? s.runtime;
}
function changingSeller() {
  const offer = { ...fixtureOffer(now), expiresAt: now + 3_600_000 };
  const seller = createFixtureSeller(offer), quote = seller.quote;
  let reads = 0;
  seller.quote = async id => {
    if (++reads === 2 && "invalid" in state) state.clock = state.invalid;
    return Object.assign(await quote(id), state.change);
  };
  return seller;
}
function engine(real, deps) {
  const s = state, store = s.store; s.finished = Promise.withResolvers(); s.wallet = deps.wallet;
  const buyer = real({ ...deps, ...s.seller && { listing: sellerListing(s.seller, deps.now) }, store: { ...store, async savePurchase(id, row) {
    if (row.status === 'awaiting_first_approval') record('reserved');
    s.saved = row;
    return store.savePurchase(id, row);
  } } });
  s.engine = buyer;
  return { ...buyer, async buy(coords, approve) {
    try { return await buyer.buy(coords, (step, view) => { s.approvals.push(step); return approve(step, s.view?.(step, view) ?? view); }); }
    catch (error) { s.reason = error.message; throw error; } finally { s.finished.resolve(); }
  } };
}
function marker(real, target) {
  if (state.probe === 'throw') throw Error('private probe failure');
  if (state.probe === 'invalid') return undefined;
  return real(target);
}
// Only the server composed from the observed runtime gets the test seller's discovery reads. Its results, and with `raw` those of the
// reader, are shown as they are: the shipped start shows no Listing as for sale.
function discovery(real, target, deps) {
  const composed = state?.seller && deps.directoryClient === state.runtime.directory, projectListing = async result => result;
  if (composed) return real(target, { ...deps, ...sellerDiscovery(state.seller, log ? Date.now : () => state.clock), projectListing });
  return real(target, state?.raw ? { ...deps, projectListing } : deps);
}
/** Forward dependencies in the isolated server import, recording only fixture events. */
export const observe = {
  registerDiscoveryTools: discovery,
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
  'config.js': 'markerPresent', 'mandates.js': 'killSwitchEngaged', 'tools-discovery.mjs': 'registerDiscoveryTools' };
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
  const key = join(dir, 'wallet.json');
  fs.writeFileSync(key, JSON.stringify({ address: '0x' + 'b'.repeat(64) }));
  const env = { DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: key,
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_NETWORK: 'testnet',
    DEMOS_RPC_URL: RPC, DACS_DIRECTORY_ORIGIN: DIRECTORY };
  const admission = [], requests = [], clock = () => now, fetchImpl = localReplies({ mismatch, requests, now: clock });
  const observeAdmission = event => {
    if (event.fn.name === 'createTestnetAdmission') admission.push(event);
  };
  return { env, clock, admission, requests, runtimeDeps: { fetchImpl, now: clock, observe: observeAdmission } };
}

/** Run a real handler in keystore mode with a controlled clock, lease and memory store. The actions are simulated
 * unless `held` keeps the wallet's own. With `chain` or `held` the engine reads the signed test Listing through the real
 * reader, otherwise the current offer of a test seller. With `raw` the Listing tool shows the reader's own result. */
export async function session(t, options = {}) {
  const s = reset({ ...options, dir: directory(t), active: [Promise.withResolvers(), Promise.withResolvers()] });
  const { createBuyerServerFromEnv } = await import('../../src/server.mjs');
  const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
  const terminal = createApprovalTerminal({ openSync: () => 1, closeSync() {},
    writeSync: (_, url) => s.write?.(s.links.length, url) ?? Buffer.byteLength(url) });
  const local = keyless(s.dir);
  s.requests = local.requests;
  const host = await createBuyerServerFromEnv({ ...local.env, ...options.env },
    { clock: () => s.clock, terminal, runtimeDeps: local.runtimeDeps, ...options.deps });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'local', version: '1' }, { capabilities: { elicitation: { form: {} } } });
  client.setRequestHandler(ElicitRequestSchema, () => { record('elicit'); return { action: 'accept', content: { approve: true } }; });
  t.after(async () => { await client.close(); await host.close(); });
  await host.connect(a);
  await client.connect(b);
  s.call = (name, args) => client.callTool({ name, arguments: args });
  s.buy = () => s.call('dacs_buy', s.held || s.chain ? chainCoords : fixture);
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
  const { held, chain } = options, coords = held || chain ? chainCoords : fixture, setup = { held, chain };
  const env = { ...keyless(dir).env, BUYER_EVENTS: events, DELAY_STEP: String(options.delay ?? 0) };
  const offer = fixtureOffer(), seen = () => fs.readFileSync(events, 'utf8').trim().split('\n');
  const seller = createServer((req, res) => {
    res.setHeader('x-dacs-simulation', 'simulated-fixture');
    res.end(JSON.stringify(req.url === '/listings' ? [offer] : offer));
  });
  const client = new Client({ name: 'pipe', version: '1' }, { capabilities: options.elicit ? { elicitation: { form: {} } } : {} });
  const result = { elicited: 0 }, links = [];
  if (options.elicit) {
    env.DACS_BUYER_ELICITATION_FALLBACK = '1';
    client.setRequestHandler(ElicitRequestSchema, () => { result.elicited++; return { action: 'accept', content: { approve: true } }; });
  }
  let pending;
  try {
    if (options.change || options.network) {
      await new Promise(resolve => seller.listen(0, '127.0.0.1', resolve));
      setup.origin = 'http://127.0.0.1:' + seller.address().port;
      if (options.network) offer.network = 'unsupported';
    }
    env.BUYER_CASE = JSON.stringify(setup);
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', self, server], env, stderr: 'pipe' });
    let diagnostics = '';
    transport.stderr.on('data', chunk => { diagnostics += chunk; });
    client.onerror = error => { diagnostics += error.message; };
    await client.connect(transport);
    result.names = (await client.listTools()).tools.map(tool => tool.name);
    const call = (name, args) => client.callTool({ name, arguments: args });
    result.search = await call('dacs_search', {});
    result.quote = await call('dacs_get_listing', coords);
    result.before = seen();
    if (!options.network) {
      pending = call('dacs_buy', coords).catch(() => null);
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
        if (options.duplicate && step === 1) {
          let refused = false;
          const second = call('dacs_buy', coords).then(reply => { refused = true; return reply; }, () => null);
          while (!refused && seen().filter(e => e === 'reserved').length < 2) await new Promise(resolve => setTimeout(resolve, 20));
          assert.ok(refused, 'a second purchase was reserved');
          result.duplicate = await second;
        }
        if (options.step === step) Object.assign(offer, options.change);
        assert.equal(await answer(url), 200);
      }
      result.buy = await pending;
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
  reset({ barrier: Promise.withResolvers(), ...JSON.parse(process.env.BUYER_CASE) });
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
