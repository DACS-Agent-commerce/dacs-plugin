import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { loadConfig } from '../../dist/config.js';
import { createPurchaseRuntime, directoryOrigin } from '../../src/runtime.mjs';
import { ADMISSION_REFUSED, DEC16_TESTNET, DEC16_BLOCK_ONE_HASH, NetworkBindingError,
  createTestnetAdmission, createTestnetReader } from '../../src/admission.mjs';
import { createDirectoryClient, parseDirectoryOrigin } from '../../src/directory.mjs';
import { createKeystoreWalletActions, requirePurchaseRuntime } from '../../src/wallet-seam.mjs';
import { createFixtureSeller, createLoopbackSeller, createOfflineWallet } from '../../src/adapters.mjs';

const origin = 'https://directory.invalid', rpcUrl = 'https://rpc.invalid/';
const offline = [createFixtureSeller, createLoopbackSeller, createOfflineWallet];
const foreign = '9'.repeat(64);

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-runtime-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const key = join(dir, 'buyer.keystore');
  writeFileSync(key, '');
  const env = {DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: key, DEMOS_RPC_URL: rpcUrl, DACS_DIRECTORY_ORIGIN: origin};
  const events = [], requests = [], node = {previousHash: DEC16_TESTNET.chainIdentity};
  const fetchImpl = async (url, init) => {
    const {blockNumber} = JSON.parse(init.body).params[0].data;
    requests.push(blockNumber);
    assert.equal(url, env.DEMOS_RPC_URL);
    if (node.failure) throw node.failure;
    assert.ok(blockNumber === 0 || blockNumber === 1);
    const body = blockNumber === 0 ? {result: 400, response: 'error', extra: 'Block number not provided', require_reply: false}
      : {result: 200, response: {id: 2, number: 1, hash: DEC16_BLOCK_ONE_HASH, status: 'confirmed', content: {previousHash: node.previousHash}}};
    const response = new Response(JSON.stringify(body));
    return {url, status: 200, redirected: false, headers: response.headers, body: response.body};
  };
  const loadKeystore = t.mock.fn(assert.fail), openWallet = t.mock.fn(assert.fail);
  const options = {fetchImpl, now: () => 1_700_000_000_000, loadKeystore, openWallet, observe: event => events.push(event)};
  const calls = (fn, phase = 'enter') => events.filter(event => event.fn === fn && event.phase === phase);
  const run = (settings, deps) => createPurchaseRuntime({...env, ...settings}, {...options, ...deps});
  function untouched() {
    assert.deepEqual(readdirSync(dir), ['buyer.keystore']);
    assert.equal(readFileSync(key, 'utf8'), '');
    assert.equal(calls(createKeystoreWalletActions).length, 0);
    assert.deepEqual(requests, []);
  }
  t.after(() => {
    assert.equal(loadKeystore.mock.callCount(), 0);
    assert.equal(openWallet.mock.callCount(), 0);
    if (env.DACS_BUYER_WALLET_MODE === 'keystore') {
      for (const fn of offline) assert.equal(calls(fn).length, 0);
    }
  });
  return {dir, key, env, events, requests, node, options, calls, run, untouched};
}

test('below-floor Node is refused before admission, journal, ledger, keystore or wallet actions', async t => {
  const h = setup(t);
  const bad = {DEMOS_NETWORK: 'unknown'};
  for (const nodeVersion of ['20.19.0', '22.12.9', '18.0.0', '23.3.0']) {
    await assert.rejects(h.run(bad, {nodeVersion}), error => error.code === 'runtime_unsupported' && error.message.includes(nodeVersion), nodeVersion);
    assert.deepEqual(h.events.map(event => [event.fn, event.nodeVersion]), [[requirePurchaseRuntime, nodeVersion]]);
    h.events.length = 0;
  }
  await assert.rejects(h.run(bad, {nodeVersion: '22.13.0'}), error => {
    assert.equal(error.message, 'purchase_configuration_refused');
    assert.match(error.cause.message, /DEMOS_NETWORK/);
    return true;
  });
  assert.equal(h.calls(loadConfig).length, 1);
  h.untouched();
});

test('the seam and the public wallet export the one shared runtime check', async () => {
  const [floor, seam, wallet] = await Promise.all(['runtime-floor', 'wallet-seam', 'wallet'].map(name => import(`../../src/${name}.mjs`)));
  for (const module of [seam, wallet]) {
    assert.equal(module.requirePurchaseRuntime, floor.requirePurchaseRuntime);
    assert.equal(module.createKeystoreWalletActions, seam.createKeystoreWalletActions);
  }
  assert.equal(floor.purchaseRuntimeSupported(), true, 'this suite needs a Node version that purchases run on');
  assert.equal(floor.requirePurchaseRuntime(), undefined);
  for (const version of ['22.13.0', '23.4.0', '24.0.0'].flatMap(plain => [plain, 'v' + plain])) {
    assert.equal(floor.requirePurchaseRuntime(version), undefined, version);
  }
  for (const version of ['20.19.0', '22.12.0', '22.12.9', '23.0.0', '23.3.0'].flatMap(plain => [plain, 'v' + plain])) {
    assert.throws(() => floor.requirePurchaseRuntime(version),
      error => error.code === 'runtime_unsupported' && error.message.includes(version), version);
  }
});

// Runs in its own process, so that the reported Node version is set before the wallet modules load.
// It opens the wallet once and prints the outcome, each path under the state folder it touched and each callback it called.
const openOnce = `
  import fs from 'node:fs';
  import {syncBuiltinESMExports} from 'node:module';
  const [module, dir, reported] = process.argv.slice(1);
  if (reported) {
    Object.defineProperty(process, 'version', {value: 'v' + reported});
    Object.defineProperty(process.versions, 'node', {value: reported});
  }
  const touched = [], called = [];
  for (const method of ['openSync', 'readFileSync', 'writeFileSync', 'realpathSync', 'statSync', 'lstatSync', 'mkdirSync', 'readdirSync', 'existsSync']) {
    const original = fs[method];
    fs[method] = (path, ...args) => {
      if (String(path).startsWith(dir)) touched.push(String(path));
      return original(path, ...args);
    };
  }
  syncBuiltinESMExports();
  const {createKeystoreWalletActions} = await import(module);
  const counted = Object.fromEntries(['admitTestnet', 'bindTestnet', 'settlementEvidence', 'loadKeystore', 'openWallet']
    .map(name => [name, () => { called.push(name); return {isVerifiedEvidence() {}, currentHistorySeq() {}}; }]));
  const config = {network: 'testnet', writesEnabled: true, stateDir: dir, keystorePath: dir + '/buyer.keystore', dailyCapOs: 1n};
  const outcome = await createKeystoreWalletActions({...counted, stateDir: dir, config})
    .then(actions => ({mode: actions.mode}), ({code, message}) => ({code, message}));
  console.log(JSON.stringify({...outcome, touched, called}));`;

test('either wallet export refuses Node 23.3 before it reads or writes any purchase file', async t => {
  async function openIn(name, ...reported) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-floor-')));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    writeFileSync(join(dir, 'buyer.keystore'), JSON.stringify({address: '0x' + 'b'.repeat(64)}));
    const module = new URL(`../../src/${name}.mjs`, import.meta.url).href;
    const {stdout} = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', openOnce, module, dir, ...reported], {timeout: 60_000});
    return {...JSON.parse(stdout), files: readdirSync(dir)};
  }
  for (const name of ['wallet-seam', 'wallet']) {
    const {code, message, touched, called, files} = await openIn(name, '23.3.0');
    assert.equal(code, 'runtime_unsupported', name);
    assert.match(message, /23\.3\.0/);
    assert.deepEqual({touched, called, files}, {touched: [], called: [], files: ['buyer.keystore']});

    // The same child on the real version opens the wallet, so the counts above can see an access.
    const opened = await openIn(name);
    assert.equal(opened.mode, 'keystore-purchase-only', opened.message);
    assert.ok(opened.touched.length > 0);
    assert.deepEqual(opened.called, ['settlementEvidence']);
    assert.ok(opened.files.includes('buyer.keystore.purchase-only'));
  }
});

test('mainnet refuses before admission with opt-in off and on', async t => {
  const h = setup(t);
  for (const extra of [{DEMOS_NETWORK: 'mainnet', DEMOS_ALLOW_MAINNET: '1'}, {DEMOS_NETWORK: 'mainnet'},
    {DEMOS_NETWORK: 'Mainnet', DEMOS_ALLOW_MAINNET: 'true'}, {DEMOS_ALLOW_MAINNET: '1'}, {DEMOS_ALLOW_MAINNET: 'yes'}]) {
    await assert.rejects(h.run(extra), {message: 'mainnet_refused'});
  }
  assert.equal(h.calls(loadConfig).length, 0);
  assert.equal(h.calls(createTestnetAdmission).length, 0);
  h.untouched();
});

test('keystore without purchase-only refuses before creating wallet actions', async t => {
  const h = setup(t);
  await assert.rejects(h.run({DEMOS_WALLET_MODE: undefined}), {message: 'purchase_only_mode_required'});
  await assert.rejects(h.run({DEMOS_WALLET_MODE: 'full'}), {message: 'purchase_configuration_refused'});
  for (const DEMOS_KEYSTORE of [h.key, undefined]) {
    await assert.rejects(h.run({DEMOS_KEYSTORE, DEMOS_MNEMONIC_FILE: join(h.dir, 'unused')}), {message: 'mnemonic_file_refused'});
  }
  h.untouched();
  const file = join(h.dir, 'wallet.keystore.json');
  writeFileSync(file, '');
  const runtime = await h.run({DEMOS_KEYSTORE: undefined, DACS_BUYER_WALLET_MODE: undefined}, {observe: undefined});
  assert.equal(runtime.config.keystorePath, file);
  assert.equal(runtime.actions.mode, 'keystore-purchase-only');
});

test('unset, empty and blank Directory origin refuse directory_origin_required without a client', async t => {
  const h = setup(t);
  for (const value of [undefined, '', '  ', ' ${DIRECTORY} ']) {
    assert.throws(() => directoryOrigin(value), {message: 'directory_origin_required'});
    await assert.rejects(h.run({DACS_DIRECTORY_ORIGIN: value, DACS_DIRECTORY_URL: origin}), {message: 'directory_origin_required'});
  }
  assert.equal(h.calls(createDirectoryClient).length, 0);
  h.untouched();
});

test('noncanonical origins refuse; a custom canonical https origin reaches the client', async t => {
  const h = setup(t);
  for (const value of ['http://dir.invalid', origin + '/', origin + '/v2', origin + '?q', origin + '#f',
    'https://u:p@dir.invalid', 'dir.invalid', 'file:///tmp', 'HTTPS://Directory.Invalid']) {
    assert.throws(() => directoryOrigin(value), {message: 'directory_origin_refused'});
    await assert.rejects(h.run({DACS_DIRECTORY_ORIGIN: value}), {message: 'directory_origin_refused'});
  }
  h.untouched();
  assert.equal(h.calls(createDirectoryClient).length, 0);
  const custom = origin + ':8443';
  assert.equal(directoryOrigin(custom), custom);
  const runtime = await h.run({DACS_DIRECTORY_ORIGIN: custom});
  assert.equal(runtime.directoryOrigin, custom);
  assert.equal(runtime.directory.origin, custom);
  assert.equal(h.calls(parseDirectoryOrigin).at(-1).origin, custom);
  assert.equal(h.calls(createDirectoryClient).length, 1);
  assert.equal(h.calls(createDirectoryClient)[0].origin, custom);
  assert.equal(h.calls(createDirectoryClient)[0].fetchImpl, h.options.fetchImpl);
});

test('admission refusals propagate unchanged with their cause and create no wallet actions', async t => {
  for (const code of ['identity_mismatch', 'unavailable']) {
    const h = setup(t);
    if (code === 'identity_mismatch') h.node.previousHash = foreign;
    else h.node.failure = Error('transport failed');
    await assert.rejects(h.run(), error => {
      const admission = h.calls(createTestnetAdmission, 'return')[0].value;
      assert.equal(error, h.calls(admission.admit, 'throw')[0].error);
      assert.equal(error.message, ADMISSION_REFUSED);
      assert.equal(error.code, code);
      assert.ok(error.cause instanceof NetworkBindingError);
      assert.equal(error.cause.code, code);
      if (h.node.failure) assert.equal(error.cause.cause, h.node.failure);
      return true;
    });
    assert.deepEqual(h.requests, h.node.failure ? [0] : [0, 1]);
    await assert.rejects(h.run({}, {observe: undefined}), {message: ADMISSION_REFUSED, code});
    assert.equal(h.calls(createKeystoreWalletActions).length, 0);
    assert.deepEqual(readdirSync(h.dir), ['buyer.keystore']);
  }
});

test('offline mode reads no Directory origin, chooses the fixture seller and simulated wallet, and records zero spend', async t => {
  const h = setup(t);
  h.env.DACS_BUYER_WALLET_MODE = 'offline';
  const env = {DACS_BUYER_WALLET_MODE: 'offline', get DACS_DIRECTORY_ORIGIN() { throw Error('Directory read'); }};
  const runtime = await createPurchaseRuntime(env, h.options);
  const [offer] = await runtime.seller.list();
  assert.deepEqual(await runtime.seller.quote(offer.listingId), offer);
  assert.equal((await runtime.actions.start({}, 'test')).actualFeeOs, '0');
  assert.equal((await runtime.actions.purchase(offer, 'test')).actualSpendOs, '0');
  await createPurchaseRuntime(Object.assign(Object.create(env), {DACS_BUYER_FIXTURE_ORIGIN: 'http://127.0.0.1'}), h.options);
  await assert.rejects(h.run({DACS_BUYER_WALLET_MODE: 'other'}), {message: 'wallet_mode_refused'});
  assert.deepEqual(h.events.map(event => event.fn), [createFixtureSeller, createOfflineWallet, createLoopbackSeller, createOfflineWallet]);
  h.untouched();
});

test('keystore runtime awaits wallet actions only after admission succeeds', async t => {
  const h = setup(t), runtime = await h.run();
  const {actions, admission, fences} = runtime;
  assert.ok(Object.isFrozen(runtime) && Object.isFrozen(actions) && Object.isFrozen(admission) && Object.isFrozen(fences));
  assert.deepEqual(Object.keys(runtime).sort(), ['actions', 'admission', 'admitTestnet', 'bindTestnet', 'config',
    'directory', 'directoryOrigin', 'fences', 'fetchImpl', 'rpcUrl']);
  assert.deepEqual(h.requests, [0, 1]);
  assert.deepEqual(h.events.filter(event => event.phase === 'enter').map(event => event.fn),
    [requirePurchaseRuntime, loadConfig, parseDirectoryOrigin, createDirectoryClient, createTestnetReader,
      createTestnetAdmission, admission.admit, createKeystoreWalletActions]);
  const wallet = h.calls(createKeystoreWalletActions)[0];
  const initial = h.calls(admission.admit, 'return')[0];
  assert.equal(initial.value, true);
  assert.ok(h.events.indexOf(initial) < h.events.indexOf(wallet));
  assert.deepEqual(wallet.keys.sort(), ['admitTestnet', 'bindTestnet', 'config', 'fences', 'stateDir']);
  assert.equal(wallet.fences, admission.fences);
  assert.equal(fences, admission.fences);
  assert.deepEqual(Object.keys(fences).sort(), ['beforeBroadcast', 'beforeSignature', 'recheck', 'recover']);
  assert.equal(wallet.admitTestnet, runtime.admitTestnet);
  assert.equal(wallet.bindTestnet, runtime.bindTestnet);
  assert.equal(await wallet.admitTestnet(), true);
  const saved = await wallet.bindTestnet();
  assert.equal(saved, h.calls(admission.bind, 'return')[0].value);
  assert.equal(saved.chainIdentity, DEC16_TESTNET.chainIdentity);
  for (const event of [...h.calls(admission.admit), ...h.calls(admission.bind)]) assert.equal(event.receiver, admission);
  assert.equal(h.calls(admission.admit).length, 2);
  assert.equal(h.calls(admission.bind).length, 1);
  assert.equal((await fences.beforeSignature(saved)).source.blockHash, DEC16_BLOCK_ONE_HASH);
  assert.equal((await fences.beforeBroadcast(saved)).source.blockHash, DEC16_BLOCK_ONE_HASH);
  h.node.previousHash = foreign;
  await assert.rejects(fences.beforeSignature(saved), {message: ADMISSION_REFUSED});
  assert.equal(actions, h.calls(createKeystoreWalletActions, 'return')[0].value);
  assert.equal(actions.then, undefined);
  for (const action of ['start', 'purchase']) await assert.rejects(actions[action](), {message: 'funded_purchase_unavailable'});
  await assert.rejects(actions.checkBudget({}, '0.3'), {message: 'purchase_authority_refused'});
  await actions.checkBudget({price: {amount: '1'}}, '300000000', 1n);
  assert.deepEqual(actions.calls, []);
});

test('the keystore runtime gives the wallet its configured state directory, and a relative one is refused', async t => {
  const h = setup(t), state = join(h.dir, 'state');
  mkdirSync(state);
  const {actions, config} = await h.run({DEMOS_STATE_DIR: state});
  assert.equal(config.stateDir, state);
  assert.equal(actions.guards.stopCheck(), false);
  writeFileSync(join(state, 'STOP'), '');
  assert.equal(actions.guards.stopCheck(), true);
  await assert.rejects(h.run({DEMOS_STATE_DIR: 'state'}), {code: 'wallet_state_dir_required'});
});

test('the runtime and read-only chain share one admission and endpoint', async t => {
  const h = setup(t);
  h.env.DEMOS_RPC_URL = 'https://node.invalid:8443/path';
  const runtime = await h.run();
  assert.equal(h.calls(createTestnetAdmission).length, 1);
  const original = h.calls(createTestnetAdmission, 'return')[0].value;
  assert.equal(h.calls(original.admit)[0].receiver, original);
  for (const fn of [createTestnetReader, createTestnetAdmission]) {
    assert.equal(h.calls(fn).length, 1);
    assert.equal(h.calls(fn)[0].rpcUrl, h.env.DEMOS_RPC_URL);
    assert.equal(h.calls(fn)[0].fetchImpl, h.options.fetchImpl);
  }
  function createChainReader({admission, rpcUrl, fetchImpl}) {
    assert.equal(admission, original);
    assert.equal(rpcUrl, runtime.config.rpcUrl);
    assert.equal(rpcUrl, h.env.DEMOS_RPC_URL);
    assert.equal(fetchImpl, h.options.fetchImpl);
    return Object.freeze({storageRead: assert.fail, async addressInfo(address) {
      assert.equal(await admission.admit(), true);
      return {address, nonce: 7};
    }});
  }
  const chain = createChainReader({admission: runtime.admission, rpcUrl: runtime.rpcUrl, fetchImpl: runtime.fetchImpl});
  const address = '0x' + 'a'.repeat(64);
  assert.deepEqual(await chain.addressInfo(address), {address, nonce: 7});
  assert.deepEqual(h.requests, [0, 1, 0, 1]);
});

test('the RPC setting needs a canonical URL and the refusal never echoes it', async t => {
  const h = setup(t);
  for (const value of [undefined, 'https://rpc.invalid', 'https://u:p@rpc.invalid/', rpcUrl + '?q', 'http://localhost:53550']) {
    await assert.rejects(h.run({DEMOS_RPC_URL: value}), error => {
      assert.equal(error.cause.message, 'rpc_url_refused');
      assert.match(error.message, /DEMOS_RPC_URL.*https:\/\/rpc\.example\//);
      assert.ok(!error.message.includes(value ?? loadConfig({...h.env, DEMOS_RPC_URL: undefined}).rpcUrl));
      return true;
    });
  }
  assert.equal(h.calls(createTestnetAdmission).length, 0);
  h.untouched();
  const runtime = await h.run();
  assert.equal(runtime.rpcUrl, rpcUrl);
  assert.deepEqual(h.requests, [0, 1]);
});

test('a refused journal open is never retried and a restart checks the lock again', async t => {
  const h = setup(t), lock = h.key + '.purchase-lock';
  writeFileSync(lock, '', {flag: 'wx'});
  for (const attempt of [1, 2]) {
    await assert.rejects(h.run(), error => {
      assert.equal(error.code, 'journal_locked');
      assert.equal(error, h.calls(createKeystoreWalletActions, 'throw').at(-1).error);
      return true;
    });
    assert.equal(h.calls(createKeystoreWalletActions).length, attempt);
    assert.equal(h.calls(createKeystoreWalletActions, 'return').length, 0);
    assert.equal(readFileSync(lock, 'utf8'), '');
    assert.deepEqual(readdirSync(h.dir).sort(), ['buyer.keystore', 'buyer.keystore.purchase-lock']);
  }
});

test('restarting with a purchase marker or journal never replays a wallet action', async t => {
  const h = setup(t), path = h.key + '.purchases.json';
  writeFileSync(h.key + '.purchase-only', '');
  const first = await h.run();
  const state = readFileSync(path);
  await assert.rejects(first.actions.start(), {message: 'funded_purchase_unavailable'});
  const restart = await h.run();
  await assert.rejects(restart.actions.purchase(), {message: 'funded_purchase_unavailable'});
  assert.deepEqual(restart.actions.calls, []);
  assert.deepEqual(readFileSync(path), state);
  assert.deepEqual(h.requests, [0, 1, 0, 1]);
  rmSync(path);
  await assert.rejects(h.run(), {code: 'purchase_journal_missing_reconciliation_required'});
  assert.equal(h.calls(createKeystoreWalletActions).length, 3);
});
