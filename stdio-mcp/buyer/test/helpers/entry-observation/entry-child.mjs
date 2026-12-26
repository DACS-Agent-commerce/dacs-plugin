// Starts the shipped entry as a process of its own, with preloads that note what its own imports do, and asks it for snapshots.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const path = name => fileURLToPath(new URL(name, import.meta.url));
const activationHook = path('../activation-hook.mjs');
const clientHook = path('../client-hold-hook.mjs');
const sellerHook = path('../seller-connector-hook.mjs');
const purchaseDoubles = path('../purchase-doubles.mjs');
const observationHook = path('./hook.mjs');
const networkHook = path('./network.mjs');
const entry = path('../../../src/server.mjs');
const LIMIT_MS = 30_000;

export function beginBuy(child, args) {
  return child.call('dacs_buy', args).catch(error => ({ error }));
}

export function purchaseEndedBefore(result, label) {
  const answer = result?.structuredContent;
  const code = answer?.outcome?.code ?? answer?.code ?? result?.error?.code ?? result?.error?.message ?? answer?.message;
  return new Error(`the purchase ended before ${label} (${code ?? 'no answer'})`);
}

function settings(dir, mode) {
  if (mode === 'none') return { DEMOS_STATE_DIR: dir, DACS_DIRECTORY_ORIGIN: 'https://directory.invalid' };
  const keystore = join(dir, 'wallet.json');
  writeFileSync(keystore, JSON.stringify({ version: 1, address: '0x' + 'b'.repeat(64) }), { mode: 0o600 });
  writeFileSync(join(dir, 'limits.json'), JSON.stringify({ version: 1, dailyCapOs: String(100n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z' }) + '\n', { mode: 0o600 });
  return { DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: keystore, DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_NETWORK: 'testnet', DEMOS_DAILY_CAP_DEM: '100', DEMOS_RPC_URL: 'https://rpc.invalid/', DACS_DIRECTORY_ORIGIN: 'https://directory.invalid' };
}

/**
 * Start the entry over the doubles. `mode` is 'keystore' or 'none', `activation` what buying is set to in this child. `flags` are further
 * test variables. With `connects` false no client joins. Every wait ends with the child, after a time limit, or when the test ends.
 */
export async function startEntry(t, doubles, { mode = 'keystore', activation = 'held', flags = {}, connects = true, env: extraEnv = {}, prepare = null, withSeller = false, sellerDouble = null, sellerOrigin = null, limitMs } = {}) {
  const timeout = limitMs === undefined ? undefined : { timeout: limitMs };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'entry-'))), baseEnv = settings(dir, mode);
  chmodSync(dir, 0o700);
  const preparedEnv = prepare ? await prepare(dir, baseEnv) : null;
  const env = { ...baseEnv, ...preparedEnv, ...extraEnv };
  const preloads = ['--import', activationHook, '--import', clientHook, ...(withSeller ? ['--import', sellerHook, '--import', purchaseDoubles] : []),
    '--import', observationHook, '--import', networkHook];
  const sellerEnv = withSeller && sellerDouble && sellerOrigin ? { DACS_TEST_SELLER_DOUBLE: sellerDouble, DACS_TEST_SELLER_ORIGIN: sellerOrigin } : {};
  const child = spawn(process.execPath, [...preloads, '--disable-warning=ExperimentalWarning', entry], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'], env: { PATH: process.env.PATH, TMPDIR: tmpdir(), NODE_ENV: 'test', ...env,
    DACS_TEST_ENTRY_OBSERVATION: '1', DACS_TEST_ACTIVATION_FIXTURE: activation, DACS_TEST_NODE_DOUBLE: doubles.node, DACS_TEST_DIRECTORY_DOUBLE: doubles.directory,
    DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))), ...sellerEnv, ...flags } });
  const seen = [], waiting = new Set(), client = new Client({ name: 'entry', version: '1' });
  let stderr = '', last = null, isOver = false, commandId = 0;
  child.stderr.on('data', chunk => { stderr += chunk; });
  // The entry may be gone when the client still writes.
  child.stdin.on('error', () => {});
  child.on('message', message => {
    if (!message.kind?.startsWith('entry-observation') && !message.snapshot) return;
    seen.push(message);
    last = message.snapshot;
    for (const waiter of waiting) waiter.look();
  });
  /** 'close' comes after the last message and the last output. */
  const ended = new Promise(resolve => {
    child.on('close', (code, signal) => { isOver = true; resolve({ code, signal, stderr, snapshot: last }); for (const waiter of waiting) waiter.look(); });
  });
  /** How the entry ended. It has to end by itself within the time limit. */
  async function end() {
    let timer;
    const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(Error(`the entry did not end in time\n${stderr}`)), limitMs ?? LIMIT_MS); });
    const result = await Promise.race([ended, late]).finally(() => clearTimeout(timer));
    // The pipe transport has no child-exit callback. Settle outstanding client calls once the entry has ended.
    await client.close();
    return result;
  }
  function find(isWanted, name, limit = limitMs ?? LIMIT_MS) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reject, Error(`no ${name} in time\n${stderr}`)), limit), waiter = { look };
      function finish(settle, value) { clearTimeout(timer); waiting.delete(waiter); settle(value); }
      function look() {
        const found = seen.find(isWanted);
        if (found) finish(resolve, found);
        else if (isOver) finish(reject, Error(`the entry ended before ${name}\n${stderr}`));
      }
      waiting.add(waiter);
      look();
    });
  }
  t.after(async () => {
    await client.close();
    if (!isOver) child.kill('SIGKILL');
    await ended;
    rmSync(dir, { recursive: true, force: true });
  });
  const waitFor = async (name, count, limit) => (await find(message => message.kind === name && (count === undefined || message.count === count), name, limit)).snapshot;
  async function ask(command, input) {
    const id = ++commandId;
    child.send({ id, command, input });
    return find(message => message.id === id, command);
  }
  await waitFor('entry-observation-ready');
  if (connects) await client.connect(new StdioServerTransport(child.stdout, child.stdin), timeout);
  return {
    keystore: env.DEMOS_KEYSTORE, waitFor, end, ended,
    call: (name, args, options = timeout) => client.callTool({ name, arguments: args }, undefined, options),
    snapshot: async () => (await ask('snapshot')).snapshot,
    arm: options => ask('arm', options),
    release: command => ask(command),
    agreement: record => ask('agreement', record),
    callHandler: async (name, args) => (await ask('callHandler', { name, args })).result,
    /** Same call, without waiting for its answer. */
    beginHandler(name, args) { const answer = ask('callHandler', { name, args }); answer.catch(() => {}); return answer; },
    /** Same call over the connection, for a test in which its answer may never come. */
    beginCall(name, args) { client.callTool({ name, arguments: args }).catch(() => {}); },
    /** The reading end of the entry's output goes away, as when the app is gone. */
    closeOutput: () => { child.stdout.destroy(); },
    closeTransport: () => { child.send({ id: ++commandId, command: 'closeTransport' }); },
    notifyClose: () => ask('notifyClose'),
    endInput: () => { child.stdin.end(); },
    signal: name => { assert.equal(child.kill(name), true); },
    linksWritten: () => seen.filter(message => message.kind === 'entry-observation-link-written').length,
    files: () => readdirSync(dir, { recursive: true }).sort(),
  };
}
