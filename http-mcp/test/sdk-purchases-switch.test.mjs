// DACS_SDK_PURCHASES (src/switches/DACS_SDK_PURCHASES.switch): the plugin's own purchase switch is an off/on enum that is off by default and in a deployment.
// loadConfig refuses `on` unless intent approval is on, the chain RPC is a remote https node, every named SDK purchase part is in the client namespace, and the switch-on path is validated.
// The installed bin runs unhooked: it refuses `on` before it opens a database or listens, and boots with the switch off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as installedClient from '@kynesyslabs/dacs-client';
import { ConfigError, SWITCHES, loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { createLogger } from '../src/util/log.mjs';
import { CALLBACK_ORIGIN } from './helpers/harness.mjs';
import { linkedUser, tool, toolRaw } from './helpers/flows.mjs';
import { TRANSPORT_AUTHORITY, prepareArgs, switchOnHarness } from './helpers/switch-on-world.mjs';
import { createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
import { prepareSwitchOnOwner, tp1EndpointFromConfig } from '../src/sdk/switch-on.mjs';

const base = { DACS_PUBLIC_ORIGIN: 'https://plugin.example', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(32) };
const remoteChain = { DACS_CHAIN_RPC_URL: 'https://node.chain.invalid' };
const on = { ...base, ...remoteChain, DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on' };
const entry = () => SWITCHES.find((s) => s.env === 'DACS_SDK_PURCHASES');
const refusedWith = (code, message) => (error) => error instanceof ConfigError && error.code === code && error.message === message;
const RECORDER_MISSING = 'sdk_part_missing: evidence-recorder createPurchaseEvidenceRecorder';
// An inert stand-in for the recorder factory: requireSdkPurchaseParts only looks the name up.
const inertRecorderFactory = () => { throw new Error('a placeholder is never called'); };
// A stand-in for the recorder's package subpath namespace, the only place the recorder is looked up.
const recorderSubpath = { createPurchaseEvidenceRecorder: inertRecorderFactory };
// The node connection is never used in these rows.
const refusingFetch = async () => { throw new Error('no request is sent'); };

test('loadConfig keeps DACS_TP1_TRANSPORT_AUTHORITY exactly as set, null when absent, and an invalid value raw with no refusal while off; building the node connection from an invalid value refuses tp1_local_binding_invalid', () => {
  assert.equal(loadConfig({ ...base, ...remoteChain, DACS_TP1_TRANSPORT_AUTHORITY: 'tp1-node' }).tp1TransportAuthority, 'tp1-node');
  assert.equal(loadConfig({ ...base, ...remoteChain }).tp1TransportAuthority, null);
  const invalid = loadConfig({ ...base, ...remoteChain, DACS_TP1_TRANSPORT_AUTHORITY: 'not a token!' });
  assert.equal(invalid.tp1TransportAuthority, 'not a token!');
  assert.throws(() => prepareSwitchOnOwner({ config: invalid, fetchImpl: refusingFetch }), (error) => error.code === 'tp1_local_binding_invalid');
});

test('the TP-1 node endpoint is the chain RPC root as the client accepts it: https://h, https://h/ and https://h:8443/ give their exact root, a path or a query refuses tp1_local_binding_invalid, and http://h/ is refused by loadConfig itself', () => {
  for (const [rpc, root] of [['https://h', 'https://h/'], ['https://h/', 'https://h/'], ['https://h:8443/', 'https://h:8443/'], ['https://h/rpc', null], ['https://h/?x=1', null]]) {
    const config = loadConfig({ ...base, DACS_CHAIN_RPC_URL: rpc });
    if (root === null) {
      assert.throws(() => tp1EndpointFromConfig(config), (error) => error.code === 'tp1_local_binding_invalid', rpc);
      continue;
    }
    const endpoint = tp1EndpointFromConfig(config);
    assert.equal(endpoint, root, rpc);
    createNodeTransportOwner({ endpoint, transportAuthority: TRANSPORT_AUTHORITY, fetchImpl: refusingFetch }).close();
  }
  assert.throws(() => loadConfig({ ...base, DACS_CHAIN_RPC_URL: 'http://h/' }), (error) => error instanceof ConfigError && error.message.startsWith('DACS_CHAIN_RPC_URL must use https'));
  assert.throws(() => tp1EndpointFromConfig({ chain: null }), (error) => error.code === 'tp1_local_binding_invalid', 'no chain RPC at all');
});

test('DACS_SDK_PURCHASES is off by default and its deploy value is off', () => {
  const s = entry();
  assert.ok(s, 'the switch file exists');
  assert.equal(s.kind, 'enum');
  assert.deepEqual([...s.values], ['off', 'on']);
  assert.equal(s.default, 'off');
  assert.equal(s.deployValue, 'off');
  assert.equal(s.configKey, 'sdkPurchases');
  assert.deepEqual(s.held, {}, 'on is a deploy setting, not a held value');
  assert.equal(loadConfig(base).sdkPurchases, 'off');
  assert.equal(loadConfig({ ...base, DACS_SDK_PURCHASES: 'off' }).sdkPurchases, 'off');
});

test('DACS_SDK_PURCHASES accepts only off or on, and 1, true and the empty string are refused by loadConfig', () => {
  assert.throws(() => loadConfig(on), (error) => error instanceof ConfigError && error.message !== 'DACS_SDK_PURCHASES must be off or on', 'on is a known value, refused later by its own rules');
  for (const value of ['1', 'true', '', 'ON', ' on']) {
    assert.throws(() => loadConfig({ ...base, DACS_SDK_PURCHASES: value }), (error) => error instanceof ConfigError && error.message === 'DACS_SDK_PURCHASES must be off or on', JSON.stringify(value));
  }
});

test('loadConfig with the evidence recorder absent refuses DACS_SDK_PURCHASES=on with sdk_part_missing naming its part, the installed namespace refuses the same way, with every named part present it refuses switch_on_not_validated, and off is accepted', () => {
  const withoutRecorder = { ...installedClient };
  delete withoutRecorder.createPurchaseEvidenceRecorder;
  assert.throws(() => loadConfig(on, { clientNamespace: withoutRecorder }), refusedWith('sdk_part_missing', RECORDER_MISSING));
  assert.equal(typeof installedClient.createPurchaseEvidenceRecorder, 'undefined', 'the installed client has no evidence recorder yet');
  assert.throws(() => loadConfig(on), refusedWith('sdk_part_missing', RECORDER_MISSING));
  const rootOnly = { ...installedClient, createPurchaseEvidenceRecorder: inertRecorderFactory };
  assert.throws(() => loadConfig(on, { clientNamespace: rootOnly }), refusedWith('sdk_part_missing', RECORDER_MISSING), 'a root export is not the recorder subpath');
  assert.throws(() => loadConfig(on, { recorderNamespace: recorderSubpath }), (error) => error instanceof ConfigError && error.code === 'switch_on_not_validated' && error.message.startsWith('switch_on_not_validated: '));
  for (const clientNamespace of [withoutRecorder, rootOnly, undefined]) {
    assert.equal(loadConfig({ ...base, ...remoteChain }, { clientNamespace, recorderNamespace: recorderSubpath }).sdkPurchases, 'off');
  }
});

test('with DACS_SDK_PURCHASES=on the chain RPC must be https and not loopback, checked before the SDK parts', () => {
  const message = 'DACS_SDK_PURCHASES=on requires an https, non-loopback DACS_CHAIN_RPC_URL';
  for (const chain of [{}, { DACS_CHAIN_RPC_URL: 'https://127.0.0.1:8443' }, { DACS_CHAIN_RPC_URL: 'https://localhost' }, { DACS_CHAIN_RPC_URL: 'http://localhost:9', DACS_ALLOW_INSECURE_LOCALHOST: '1' }]) {
    const env = { ...base, ...chain, DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on' };
    assert.throws(() => loadConfig(env, { recorderNamespace: recorderSubpath }), (error) => error instanceof ConfigError && error.message === message, JSON.stringify(chain));
    assert.equal(loadConfig({ ...env, DACS_SDK_PURCHASES: 'off' }).sdkPurchases, 'off', 'off keeps any chain RPC the other settings allow');
  }
});

test('the configuration carries no chain identity of its own, whatever the environment says', () => {
  const config = loadConfig({ ...base, ...remoteChain, DACS_CHAIN_NETWORK: 'demos-testnet', DACS_CHAIN_PINNED_IDENTITY: 'ab'.repeat(32) });
  assert.deepEqual(Object.keys(config.chain).sort(), ['network', 'rpcUrl', 'timeoutMs']);
  assert.ok(!JSON.stringify(config).includes('ab'.repeat(32)));
});

const BIN = fileURLToPath(new URL('../bin/dacs-chatgpt-plugin.mjs', import.meta.url));
const SHIPPED_LOADCONFIG_CALLERS = ['bin/dacs-chatgpt-plugin.mjs', 'bin/offline-fixtures/operator.mjs'];
const silentLogger = () => createLogger({ level: 'error', sink: () => {} });

function scratchDir(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// A bin run sees only PATH and these settings, never the test's own environment.
const binEnv = (dataDir, settings) => ({ PATH: process.env.PATH, DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: dataDir, HOST: '127.0.0.1', ...settings });

/** Runs the installed bin (after `execArgv`, such as a test-only --import) with the switch on to its exit. Returns its exit code, signal, output and the files left in its data directory. */
function runBinOn(t, extra = {}, execArgv = []) {
  const dataDir = scratchDir(t, 'sdk-switch-on-');
  const run = spawnSync(process.execPath, [...execArgv, BIN], { env: binEnv(dataDir, { ...on, PORT: '0', ...extra }), encoding: 'utf8', timeout: 60_000 });
  return { status: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr, dataFiles: readdirSync(dataDir) };
}

const RECORDER_SUBPATH = '@kynesyslabs/dacs-client/purchase/evidence-recorder';
const RECORDER_MARK = 'test-hook: recorder subpath resolved';
/**
 * Writes a test-only ESM hook module for `node --import`: each resolution of the recorder subpath writes RECORDER_MARK to
 * stderr; `mode` `absent` then fails it as a package without that export, `broken` with another import error. The
 * shipped bin has no hook of its own.
 */
function recorderHook(t, mode) {
  const file = join(scratchDir(t, 'sdk-switch-hook-'), `recorder-${mode}.mjs`);
  writeFileSync(file, `import { registerHooks } from 'node:module';
import { writeSync } from 'node:fs';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === ${JSON.stringify(RECORDER_SUBPATH)}) {
    writeSync(2, ${JSON.stringify(`${RECORDER_MARK}\n`)});
    if (${JSON.stringify(mode)} === 'absent') throw Object.assign(new Error("Package subpath './purchase/evidence-recorder' is not defined by \\"exports\\""), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    if (${JSON.stringify(mode)} === 'broken') throw Object.assign(new Error('the recorder subpath failed to load'), { code: 'ERR_TEST_RECORDER_BROKEN' });
  }
  return next(specifier, context);
} });
`);
  return ['--import', pathToFileURL(file).href];
}
// The hook's marks, and the output without them.
const marks = (stderr) => stderr.split('\n').filter((line) => line === RECORDER_MARK).length;
const unmarked = (stderr) => stderr.split('\n').filter((line) => line !== RECORDER_MARK).join('\n');

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Starts the installed bin (after `execArgv`) with every switch off and waits for its listening log line. Stopped with SIGTERM after the test. */
async function startBinOff(t, execArgv = []) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [...execArgv, BIN], {
    env: binEnv(scratchDir(t, 'sdk-switch-off-'), { DACS_PUBLIC_ORIGIN: origin, DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_ALLOWED_REDIRECT_ORIGINS: CALLBACK_ORIGIN, PORT: String(port) }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  });
  const startup = [];
  for await (const line of createInterface({ input: child.stderr })) {
    startup.push(line);
    if (line.includes('"event":"listening"')) break;
  }
  assert.equal(child.exitCode, null, 'the bin is still running');
  return { origin, mcpUrl: `${origin}/mcp`, startup, stop: async () => { child.kill('SIGTERM'); const [code] = await exited; return code; } };
}

test('the off bin skips the recorder import and the on bin resolves only the evidence recorder subpath', async (t) => {
  // A package without the subpath: the one import before the configuration maps to the plain missing-recorder refusal.
  const absent = runBinOn(t, {}, recorderHook(t, 'absent'));
  assert.equal(marks(absent.stderr), 1, 'one recorder subpath import');
  assert.deepEqual({ ...absent, stderr: unmarked(absent.stderr) }, { status: 2, signal: null, stdout: '', stderr: `configuration error: ${RECORDER_MISSING}\n`, dataFiles: [] });  // Any other import failure keeps its own error and is not mapped; the import runs before the configuration is read,
  // so it is reported even for a configuration loadConfig refuses.
  for (const extra of [{}, { DACS_PUBLIC_ORIGIN: 'not an origin' }]) {
    const broken = runBinOn(t, extra, recorderHook(t, 'broken'));
    assert.equal(marks(broken.stderr), 1);
    assert.equal(broken.status, 1, broken.stderr);
    assert.match(broken.stderr, /the recorder subpath failed to load/);
    assert.match(broken.stderr, /ERR_TEST_RECORDER_BROKEN/);
    assert.doesNotMatch(broken.stderr, /configuration error|sdk_part_missing/);
    assert.deepEqual(broken.dataFiles, []);
  }
  // Off never imports the subpath, so a package without it still boots.
  const bin = await startBinOff(t, recorderHook(t, 'absent'));
  assert.equal(bin.startup.filter((line) => line === RECORDER_MARK).length, 0, 'the off bin imports no recorder');
  assert.equal((await fetch(`${bin.origin}/health`)).status, 200);
  assert.equal(await bin.stop(), 0);
});

test('the re-pinned SDK leaves the shipped purchase switch closed', async (t) => {
  assert.equal(loadConfig(base).sdkPurchases, 'off', 'off is the default');
  // The installed bin with the recorder subpath present still refuses on, before a database file or a listener.
  const refused = runBinOn(t);
  assert.equal(refused.status, 2);
  assert.equal(refused.signal, null);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /^configuration error: switch_on_not_validated: [^\n]+\n$/);
  assert.deepEqual(refused.dataFiles, []);
  assert.doesNotMatch(refused.stderr, /"event":"listening"/);

  const bin = await startBinOff(t);
  const health = await fetch(`${bin.origin}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual((await health.json()).sdkPurchases, { switch: 'off', evidence: 'unavailable' });
  assert.equal(await bin.stop(), 0, 'SIGTERM stops the bin cleanly');

  // The off composition attaches no public chain reader: its chain has the identity read only.
  const dataDir = scratchDir(t, 'sdk-switch-off-reader-');
  const config = loadConfig({ ...base, ...remoteChain, DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_DATA_DIR: dataDir });
  let requests = 0;
  const app = await createApp({ config, logger: silentLogger(), fetchImpl: async () => { requests += 1; throw new Error('no request is sent'); } });
  t.after(() => app.close());
  assert.equal(app.services.chain.getTransactionFees, undefined, 'no fee read');
  assert.equal(app.services.chain.pinnedIdentity, null, 'no pinned public reader');
  assert.equal(typeof app.services.chain.getIdentities, 'function');
  assert.equal(requests, 0);
});

test('every shipped call of loadConfig (bin/dacs-chatgpt-plugin.mjs and bin/offline-fixtures/operator.mjs) passes the environment, and in the bin only { recorderNamespace } as a second argument; an environment variable clientNamespace and an environment variable DACS_CLIENT_NAMESPACE, each holding a namespace path, leave the unhooked installed bin\'s on result, exit, database and listener state equal to a plain run on the same pin; and with the bin running off, a purchase tool call carrying a clientNamespace argument still refuses sdk_purchases_off and changes no configuration', async (t) => {
  const allowedSecond = { 'bin/dacs-chatgpt-plugin.mjs': ['process.env, { recorderNamespace }'] };
  for (const file of SHIPPED_LOADCONFIG_CALLERS) {
    const calls = [...readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8').matchAll(/\bloadConfig\(([^()]*)\)/g)].map((match) => match[1]);
    assert.ok(calls.length > 0, file);
    const allowed = allowedSecond[file] ?? [];
    assert.deepEqual(calls.filter((args) => (args.includes(',') && !allowed.includes(args.trim())) || args.trim() === ''), [], `${file} passes the environment alone, or in the bin { recorderNamespace }`);
  }

  const namespaceFile = join(scratchDir(t, 'sdk-switch-namespace-'), 'namespace.mjs');
  writeFileSync(namespaceFile, 'export const createPurchaseEvidenceRecorder = () => ({});\n');
  const plain = runBinOn(t);
  for (const variable of ['clientNamespace', 'DACS_CLIENT_NAMESPACE']) {
    assert.deepEqual(runBinOn(t, { [variable]: namespaceFile }), plain, variable);
  }

  const bin = await startBinOff(t);
  const user = await linkedUser(bin);
  const purchase = { listingId: 'fixture-report', version: 1, seller: `did:demos:agent:${'a'.repeat(64)}`, idempotencyKey: 'switch-off-namespace-1' };
  const withNamespace = await toolRaw(bin, user, 'prepare_purchase', { ...purchase, clientNamespace: namespaceFile }).catch((error) => ({ isError: true, content: [{ text: error.message }] }));
  assert.equal(withNamespace.isError, true, 'a clientNamespace argument is refused');
  assert.equal((await tool(bin, user, 'prepare_purchase', purchase)).error, 'sdk_purchases_off');
  assert.deepEqual((await (await fetch(`${bin.origin}/health`)).json()).sdkPurchases, { switch: 'off', evidence: 'unavailable' }, 'the configuration is unchanged');
  assert.equal(await bin.stop(), 0);
});

test('with DACS_SDK_PURCHASES off a purchase never reaches a client purchase path', async (t) => {
  const dataDir = scratchDir(t, 'sdk-switch-app-');
  const config = loadConfig({ ...base, DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_DATA_DIR: dataDir });
  const app = await createApp({ config, logger: silentLogger() });
  t.after(() => app.close());
  await assert.rejects(app.services.purchases.prepare({ accountId: 'acct_1', listingId: 'fixture-report', version: 1 }), (error) => error.code === 'sdk_purchases_off');
});

test('with DACS_SDK_PURCHASES=on, a purchase reaches the SDK client purchase path; a build without that path refuses `on` at config load', async (t) => {
  assert.throws(() => loadConfig(on), (error) => error instanceof ConfigError && error.code === 'sdk_part_missing');
  const { h, node } = await switchOnHarness(t);
  assert.equal(h.app.services.switchOn.startupResult.ok, true);
  assert.equal((await (await fetch(`${h.origin}/health`)).json()).sdkPurchases.switch, 'on');
  const user = await linkedUser(h);
  const readsAtStartup = node.reads.length;
  // The client's own purchase hold answers: the call went through the session's client purchase service.
  const prepared = await tool(h, user, 'prepare_purchase', { listingId: 'fixture-report', version: 1, seller: user.wallet.claim, idempotencyKey: 'switch-on-1' });
  assert.equal(prepared.error, 'profile_not_admitted');
  assert.ok(node.reads.length > readsAtStartup, 'the buyer session bound over the node before the client answered');
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, user, 'switch-on-2')), (error) => error.code === 'profile_not_admitted' && error.cause === undefined);
});

test("the SDK purchases switch needs the intent approval switch and the refusal names both", () => {
  for (const approval of [undefined, 'off']) {
    assert.throws(() => loadConfig({ ...base, DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: approval }),
      (error) => error instanceof ConfigError && error.message === 'DACS_SDK_PURCHASES=on requires DACS_INTENT_APPROVAL=on');
  }
});
