import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readApprovalLink } from '../helpers/approval-link.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chainCoords, DIRECTORY, localReplies, recordedRuntime, RPC } from '../helpers/approval-child.mjs';

const path = name => fileURLToPath(new URL(name, import.meta.url));
const self = path(''), launcher = path('../helpers/pty-launcher.py');
const activationHook = path('../helpers/activation-hook.mjs');
const clientHook = path('../helpers/client-hold-hook.mjs');
const heldSwitch = path('../helpers/held-switch.mjs');
const server = path('../../src/server.mjs'), terminalServer = path('../helpers/terminal-server.mjs'), log = process.env.BUYER_EVENTS;
const now = 1_800_000_000_000;
let state;
function record(name) {
  state.events.push(name);
  if (log) fs.appendFileSync(log, name + '\n');
}
/** Start a fresh observation for a factory call. */
export function reset(options = {}) {
  state = { events: [], links: [], active: [], clock: now, ...options };
  return state;
}
function page(real, options) {
  const instance = real(options);
  return { ...instance, close() { record('page closed'); return instance.close(); }, async prepare(input) {
    const s = state, index = s.links.length;
    record('prepare');
    const hold = await instance.prepare(input);
    s.links.push(hold.url);
    return { ...hold, activate() { hold.activate(); s.active[index]?.resolve(hold.url); } };
  } };
}
async function runtime(real, env, deps) {
  const s = state;
  record(env.DACS_BUYER_WALLET_MODE);
  const original = await real(env, deps ?? { fetchImpl: localReplies() });
  assert.equal(original.actions, undefined);
  assert.equal(original.purchaseConfig.walletMode, 'keystore');
  s.runtime = recordedRuntime(original, record, s.simulated);
  return s.modify?.(s.runtime) ?? s.runtime;
}
function adapter(real, deps) {
  state.adapter = deps;
  if (state.failBuild) throw state.failBuild;
  return real(deps);
}
/** Forward dependencies in the isolated server import, recording only fixture events. */
export const observe = {
  // With `raw` the Listing tool shows the reader's own result. The shipped start shows no Listing as for sale.
  registerDiscoveryTools: (real, target, deps) => real(target, state?.raw ? { ...deps, projectListing: async result => result } : deps),
  createPageApproval: page, createBuyerAdapter: adapter, createPurchaseRuntime: runtime,
  createChainReader(real, options) {
    record('reader');
    state.reader = options;
    return real(options);
  },
};

const modules = { 'page.mjs': 'createPageApproval', 'buyer-adapter.mjs': 'createBuyerAdapter', 'runtime.mjs': 'createPurchaseRuntime',
  'chain-reader.mjs': 'createChainReader', 'tools-discovery.mjs': 'registerDiscoveryTools' };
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
  fs.writeFileSync(key, JSON.stringify({ version: 1, address: '0x' + 'b'.repeat(64) }));
  const env = { DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: key,
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_NETWORK: 'testnet',
    DEMOS_RPC_URL: RPC, DACS_DIRECTORY_ORIGIN: DIRECTORY };
  const admission = [], requests = [], clock = () => now, fetchImpl = localReplies({ mismatch, requests, now: clock });
  const observeAdmission = event => {
    if (event.fn.name === 'createTestnetAdmission') admission.push(event);
  };
  return { env, clock, admission, requests, runtimeDeps: { fetchImpl, now: clock, observe: observeAdmission } };
}

/** Run the shipped keystore start in this process, with a controlled clock and terminal, and connect a client. Purchases are held, so no page
 * opens. The wallet's actions are its own unless `simulated`. */
export async function session(t, options = {}) {
  const s = reset({ ...options, dir: directory(t), active: [Promise.withResolvers(), Promise.withResolvers()] });
  const { createBuyerServerFromEnv } = await import('../../src/server.mjs');
  const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
  const terminal = createApprovalTerminal({ openSync() { record('terminal'); return 1; }, closeSync() {}, writeSync: (_, url) => Buffer.byteLength(url) });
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
  s.buy = () => s.call('dacs_buy', chainCoords);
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

/**
 * Buy once over stdio, with or without a terminal, and return what was seen. With `held` the server is the shipped start with purchases switched off. Otherwise it is
 * terminal-server.mjs with a test activation, and the person at the terminal says yes. `elicit` is a client that would accept every
 * question, `duplicate` a second call while the page is open, and `delay` a client that leaves before the page is ready.
 */
export async function cli(options = {}) {
  const cmd = options.detached ? 'setsid' : 'python3';
  const args = [...(options.detached ? [] : [launcher]), process.execPath, '--disable-warning=ExperimentalWarning', self, JSON.stringify(options)];
  const env = { PATH: process.env.PATH, TMPDIR: tmpdir() };
  const { stdout, stderr } = await promisify(execFile)(cmd, args, { env, timeout: 30_000 });
  assert.equal(stderr, '');
  return JSON.parse(stdout);
}
/** The adapter child: its hooks, its environment and the request that its test Listing answers. */
async function adapterChild(events, delay) {
  const { createScenarioFixture } = await import('../helpers/scenario-fixture.mjs'), { LISTING } = await import('../helpers/admitted-inputs.mjs');
  const fixture = await createScenarioFixture(), { storeDir, keystoreRealPath, databasePath } = fixture;
  return { fixture, coords: LISTING, args: ['--import', activationHook, '--import', clientHook, '--disable-warning=ExperimentalWarning', terminalServer], env: {
    NODE_ENV: 'test', TMPDIR: tmpdir(), DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1', BUYER_EVENTS: events, BUYER_CASE: JSON.stringify({ ...LISTING, storeDir, keystoreRealPath, databasePath, delay }),
    DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))),
  } };
}
async function controller({ held, detached, elicit, duplicate, delay }) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'pty-')), events = join(dir, 'events');
  fs.writeFileSync(events, '');
  const child = held ? { coords: chainCoords, args: ['--import', heldSwitch, '--import', self, server], env: { ...keyless(dir).env, BUYER_EVENTS: events } } : await adapterChild(events, delay);
  const seen = () => fs.readFileSync(events, 'utf8').trim().split('\n').filter(Boolean), { coords, env } = child;
  const client = new Client({ name: 'pipe', version: '1' }, { capabilities: elicit ? { elicitation: { form: {} } } : {} });
  const result = { elicited: 0 }, links = [];
  if (elicit) {
    env.DACS_BUYER_ELICITATION_FALLBACK = '1';
    client.setRequestHandler(ElicitRequestSchema, () => { result.elicited++; return { action: 'accept', content: { approve: true } }; });
  }
  let pending;
  try {
    const transport = new StdioClientTransport({ command: process.execPath, args: child.args, env, stderr: 'pipe' });
    let diagnostics = '';
    transport.stderr.on('data', chunk => { diagnostics += chunk; });
    client.onerror = error => { diagnostics += error.message; };
    await client.connect(transport);
    result.names = (await client.listTools()).tools.map(tool => tool.name);
    const call = (name, args) => client.callTool({ name, arguments: args }), buy = () => call('dacs_buy', coords);
    result.search = await call('dacs_search', {});
    result.quote = await call('dacs_get_listing', coords);
    result.before = seen();
    pending = buy().catch(() => null);
    if (!held && !detached) {
      const ready = () => seen().includes(delay ? 'waiting' : 'activate'), signal = AbortSignal.timeout(10_000), listener = fs.watch(events);
      try {
        await Promise.race([pending, new Promise((resolve, reject) => {
          signal.onabort = () => reject(Error('missing page event'));
          listener.on('change', () => { if (ready()) resolve(); });
          if (ready()) resolve();
        })]);
      } finally { listener.close(); }
      assert.ok(ready(), 'the purchase ended before its page');
      if (!delay) {
        const url = readApprovalLink(Number(process.env.DEMO_MASTER));
        assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/a\/[\w-]{43}$/);
        links.push(url);
        if (duplicate) result.duplicate = await buy();
        assert.equal(await answer(url), 200);
        assert.notEqual(await answer(url), 200);
      }
    }
    if (!delay) {
      result.buy = await pending;
      result.again = await buy();
      result.status = await call('dacs_purchase_status', { purchaseId: result.again.structuredContent.purchaseId ?? 'pur_' + '0'.repeat(16) });
    }
    await client.close();
    assert.match(diagnostics, /^(dacs-buyer dacs_(buy|purchase_status): [a-z][a-z0-9_]{0,63} at call\n)*$/);
    assert.ok(!links.some(url => diagnostics.includes(url.slice(-43))));
    assert.ok(!links.some(url => JSON.stringify(result).includes(url.slice(-43))));
    for (const url of links) {
      assert.ok(!diagnostics.includes(url) && !JSON.stringify(result).includes(url));
      for (const root of [dir, child.fixture.storeDir]) {
        for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
          if (entry.isFile()) assert.ok(!fs.readFileSync(join(entry.parentPath, entry.name)).includes(url));
        }
      }
    }
    console.log(JSON.stringify({ ...result, events: seen(), pages: links.length }));
  } finally {
    await client.close();
    await pending;
    await child.fixture?.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (log) {
  reset();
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
