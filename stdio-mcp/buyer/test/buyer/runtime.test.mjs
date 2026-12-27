import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { loadConfig } from '../../dist/config.js';
import { SpendLedger } from '../../dist/spend.js';
import { assertDailyLimit } from '../../src/daily-limit.mjs';
import { createPayeeAllowlist, createPurchaseFactory, createPurchaseRuntime, directoryOrigin, listingPortFor, paymentReadsFrom, purchaseConfigOf, resolutionPortsOf } from '../../src/runtime.mjs';
import { stepFeeCeilings } from '../../src/fee-ceilings.mjs';
import { ADMISSION_REFUSED, DEC16_TESTNET, NetworkBindingError,
  createTestnetAdmission, createTestnetReader } from '../../src/admission.mjs';
import { createCloser } from '../../src/composition-close.mjs';
import { createDirectoryClient, parseDirectoryOrigin } from '../../src/directory.mjs';
import { createKeystoreWalletActions } from '../../src/wallet-seam.mjs';
import { BLOCK_ONE_HASH } from '../helpers/block-one.mjs';
import { signEnrollmentAnswer, trustedNode } from '../helpers/enrollment-proof-fixture.mjs';
import { runEntry } from '../helpers/entry-child.mjs';
import { createProductionOpenerWorld, entry as openerEntry, stepWallet } from '../helpers/production-opener-world.mjs';
import { EIGHT_DEM, withSignedCreate } from '../helpers/saved-create.mjs';
import { PURCHASE } from '../helpers/wallet-for-world.mjs';

const origin = 'https://directory.invalid', rpcUrl = 'https://rpc.invalid/', approvalOrigin = 'https://buyer.invalid';
const foreign = '9'.repeat(64);
const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
const BUYER_ADDRESS = '0x' + 'b'.repeat(64);
const OTHER_PAYEE = '0x' + 'c'.repeat(64);
const FEE_CEILING_FN = () => ({ sessionCeilingOs: '18000000000', passCeilingOs: '18000000000' });

function blockReply(number, previousHash) {
  if (number === 0) return { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false };
  if (number === '0') return { result: 200, require_reply: false, extra: '', response: { number: 0, hash: previousHash } };
  const hashes = [previousHash, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
  return {
    result: 200, require_reply: false, extra: '',
    response: {
      id: number + 1, number, hash: hashes[number], status: 'confirmed', proposer: '', next_proposer: '',
      validation_data: {}, attrs: {},
      content: {
        previousHash: hashes[number - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
        per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {},
      },
    },
  };
}

function setup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-runtime-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'buyer.keystore');
  writeFileSync(key, JSON.stringify({ version: 1, address: BUYER_ADDRESS }));
  writeFileSync(join(dir, 'limits.json'), JSON.stringify({ version: 1, dailyCapOs: String(1_000n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z' }) + '\n');
  const env = {
    DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: key,
    DEMOS_RPC_URL: rpcUrl, DACS_DIRECTORY_ORIGIN: origin, DEMOS_KEYSTORE_PASSPHRASE: 'TEST-runtime-password',
  };
  const events = [], requests = [], node = { previousHash: DEC16_TESTNET.chainIdentity, delay: null };
  const fetchImpl = async (url, init) => {
    if (node.delay) await node.delay;
    const parsed = JSON.parse(init.body), { message, data } = parsed.params[0];
    if (message === 'getBlockByNumber') {
      requests.push(data.blockNumber);
      assert.equal(String(url), env.DEMOS_RPC_URL);
      if (node.failure) throw node.failure;
      const response = new Response(JSON.stringify(blockReply(data.blockNumber, node.previousHash)), { status: 200, headers: { 'content-type': 'application/json' } });
      return Object.defineProperty(response, 'url', { value: String(url) });
    }
    if (message === 'getLastBlockNumber') {
      const response = new Response(JSON.stringify({ result: 200, response: 2, require_reply: false, extra: '' }), { status: 200, headers: { 'content-type': 'application/json' } });
      return Object.defineProperty(response, 'url', { value: String(url) });
    }
    throw Error(`unexpected node message: ${message}`);
  };
  const loadKeystore = t.mock.fn(assert.fail), openWallet = t.mock.fn(assert.fail);
  const options = { fetchImpl, now: () => 1_700_000_000_000, loadKeystore, openWallet, observe: event => events.push(event) };
  const calls = (fn, phase = 'enter') => events.filter(event => event.fn === fn && event.phase === phase);
  const run = (settings, deps) => createPurchaseRuntime({ ...env, ...settings }, { ...options, ...deps });
  const factoryConfig = async (settings = {}, extraPurchase = {}) => (await run(settings, {
    observe: undefined,
    purchaseConfig: { trustedNode, approvalOrigin, ...extraPurchase },
  })).purchaseConfig;
  const factorySeams = (extra = {}) => ({
    fetchImpl, directoryFetchImpl: fetchImpl, chainFetchImpl: fetchImpl,
    clock: { now: () => 1_700_000_000_000 }, stepFeeCeilings: FEE_CEILING_FN,
    disconnect: { signal: new AbortController().signal }, stopWithClient: page => page,
    exit: () => assert.fail('unexpected exit'), ...extra,
  });
  function untouched() {
    assert.deepEqual(readdirSync(dir).sort(), ['buyer.keystore', 'limits.json']);
    assert.equal(JSON.parse(readFileSync(key, 'utf8')).address, BUYER_ADDRESS);
    assert.deepEqual(requests, []);
  }
  t.after(() => {
    assert.equal(loadKeystore.mock.callCount(), 0);
    assert.equal(openWallet.mock.callCount(), 0);
  });
  return { dir, key, env, events, requests, node, options, calls, run, factoryConfig, factorySeams, untouched };
}

test('below-floor Node is refused before admission, journal, ledger, keystore or wallet actions', async t => {
  const h = setup(t);
  // Startup succeeds without enforcing the purchase Node floor.
  const runtime = await h.run();
  assert.equal(runtime.actions, undefined);
  assert.deepEqual(h.requests, []);
  const cfg = await h.factoryConfig();
  for (const nodeVersion of ['20.19.0', '22.12.9', '18.0.0', '23.3.0']) {
    const factory = createPurchaseFactory(cfg, h.factorySeams({ nodeVersion }));
    await assert.rejects(factory.get(), error => {
      assert.equal(error.code, 'runtime_unsupported');
      assert.ok(error.message.includes(nodeVersion), error.message);
      assert.equal(error.cause?.code, 'runtime_unsupported');
      return true;
    }, nodeVersion);
    assert.equal(factory.built(), false);
  }
  await assert.rejects(h.run({ DEMOS_NETWORK: 'unknown' }), error => {
    assert.equal(error.message, 'purchase_configuration_refused');
    assert.match(error.cause.message, /DEMOS_NETWORK/);
    return true;
  });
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
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'buyer.keystore'), JSON.stringify({ address: BUYER_ADDRESS }));
    const module = new URL(`../../src/${name}.mjs`, import.meta.url).href;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', openOnce, module, dir, ...reported], { timeout: 60_000 });
    return { ...JSON.parse(stdout), files: readdirSync(dir) };
  }
  for (const name of ['wallet-seam', 'wallet']) {
    const { code, message, touched, called, files } = await openIn(name, '23.3.0');
    assert.equal(code, 'runtime_unsupported', name);
    assert.match(message, /23\.3\.0/);
    assert.deepEqual({ touched, called, files }, { touched: [], called: [], files: ['buyer.keystore'] });

    const opened = await openIn(name);
    assert.equal(opened.mode, 'keystore-purchase-only', opened.message);
    assert.ok(opened.touched.length > 0);
    assert.deepEqual(opened.called, ['settlementEvidence']);
    assert.ok(opened.files.includes('buyer.keystore.purchase-only'));
  }
});

test('mainnet refuses before admission with opt-in off and on', async t => {
  const h = setup(t);
  for (const extra of [{ DEMOS_NETWORK: 'mainnet', DEMOS_ALLOW_MAINNET: '1' }, { DEMOS_NETWORK: 'mainnet' },
    { DEMOS_NETWORK: 'Mainnet', DEMOS_ALLOW_MAINNET: 'true' }, { DEMOS_ALLOW_MAINNET: '1' }, { DEMOS_ALLOW_MAINNET: 'yes' }]) {
    await assert.rejects(h.run(extra), { message: 'mainnet_refused' });
  }
  assert.equal(h.calls(loadConfig).length, 0);
  assert.equal(h.calls(createTestnetAdmission).length, 0);
  h.untouched();
});

test('keystore without purchase-only refuses before creating wallet actions', async t => {
  const h = setup(t);
  await assert.rejects(h.run({ DEMOS_WALLET_MODE: undefined }), { message: 'purchase_only_mode_required' });
  await assert.rejects(h.run({ DEMOS_WALLET_MODE: 'full' }), { message: 'purchase_configuration_refused' });
  for (const DEMOS_KEYSTORE of [h.key, undefined]) {
    await assert.rejects(h.run({ DEMOS_KEYSTORE, DEMOS_MNEMONIC_FILE: join(h.dir, 'unused') }), { message: 'mnemonic_file_refused' });
  }
  h.untouched();
  const file = join(h.dir, 'wallet.keystore.json');
  writeFileSync(file, JSON.stringify({ version: 1, address: BUYER_ADDRESS }));
  const runtime = await h.run({ DEMOS_KEYSTORE: undefined, DACS_BUYER_WALLET_MODE: undefined }, { observe: undefined });
  assert.equal(runtime.config.keystorePath, file);
  assert.equal(runtime.actions, undefined);
  assert.equal(runtime.purchaseConfig.walletMode, 'keystore');
  assert.equal(runtime.purchaseConfig.keystorePath, file);
});

test('unset, empty and blank Directory origin refuse directory_origin_required without a client', async t => {
  const h = setup(t);
  for (const value of [undefined, '', '  ', ' ${DIRECTORY} ']) {
    assert.throws(() => directoryOrigin(value), { message: 'directory_origin_required' });
    await assert.rejects(h.run({ DACS_DIRECTORY_ORIGIN: value, DACS_DIRECTORY_URL: origin }), { message: 'directory_origin_required' });
  }
  assert.equal(h.calls(createDirectoryClient).length, 0);
  h.untouched();
});

test('noncanonical origins refuse; a custom canonical https origin reaches the client', async t => {
  const h = setup(t);
  for (const value of ['http://dir.invalid', origin + '/', origin + '/v2', origin + '?q', origin + '#f',
    'https://u:p@dir.invalid', 'dir.invalid', 'file:///tmp', 'HTTPS://Directory.Invalid']) {
    assert.throws(() => directoryOrigin(value), { message: 'directory_origin_refused' });
    await assert.rejects(h.run({ DACS_DIRECTORY_ORIGIN: value }), { message: 'directory_origin_refused' });
  }
  h.untouched();
  assert.equal(h.calls(createDirectoryClient).length, 0);
  const custom = origin + ':8443';
  assert.equal(directoryOrigin(custom), custom);
  const runtime = await h.run({ DACS_DIRECTORY_ORIGIN: custom });
  assert.equal(runtime.directoryOrigin, custom);
  assert.equal(runtime.directory.origin, custom);
  assert.equal(runtime.purchaseConfig.directoryOrigin, custom);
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
    // Startup sends zero requests.
    const runtime = await h.run({}, { purchaseConfig: { trustedNode, approvalOrigin } });
    assert.deepEqual(h.requests, []);
    const factory = createPurchaseFactory(runtime.purchaseConfig, h.factorySeams());
    await assert.rejects(factory.get(), error => {
      assert.equal(error.message, ADMISSION_REFUSED);
      assert.equal(error.code, ADMISSION_REFUSED);
      assert.equal(error.cause?.message, ADMISSION_REFUSED);
      assert.equal(error.cause?.code, code);
      assert.ok(error.cause?.cause instanceof NetworkBindingError);
      assert.equal(error.cause.cause.code, code);
      if (h.node.failure) assert.equal(error.cause.cause.cause, h.node.failure);
      return true;
    });
    assert.deepEqual(h.requests, h.node.failure ? [0] : [0, 1]);
    assert.equal(factory.built(), false);
    assert.deepEqual(readdirSync(h.dir).sort(), ['buyer.keystore', 'limits.json']);
  }
});

test('the runtime refuses the former offline mode and every other mode before any effect', async t => {
  const h = setup(t);
  for (const mode of ['offline', '', ' keystore', 'other', null]) {
    await assert.rejects(h.run({ DACS_BUYER_WALLET_MODE: mode }), { message: 'wallet_mode_invalid' });
  }
  assert.deepEqual(h.events, []);
  h.untouched();
  assert.doesNotMatch(readFileSync(new URL('../../src/runtime.mjs', import.meta.url), 'utf8'), /adapters\.mjs/);
});

test('keystore runtime awaits wallet actions only after admission succeeds', async t => {
  const h = setup(t), runtime = await h.run();
  const { admission, purchaseConfig } = runtime;
  assert.ok(Object.isFrozen(runtime) && Object.isFrozen(admission) && Object.isFrozen(purchaseConfig));
  assert.deepEqual(Object.keys(runtime).sort(), ['admission', 'config', 'directory', 'directoryOrigin', 'fetchImpl', 'purchaseConfig', 'rpcUrl']);
  assert.equal(runtime.actions, undefined);
  assert.deepEqual(h.requests, []);
  assert.deepEqual(h.events.filter(event => event.phase === 'enter').map(event => event.fn),
    [loadConfig, parseDirectoryOrigin, createDirectoryClient, createTestnetReader, createTestnetAdmission]);
  assert.equal(purchaseConfig.walletMode, 'keystore');
  assert.equal(purchaseConfig.expectedChainIdentity, TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  assert.equal(purchaseConfig.writesEnabled, true);
  assert.equal(purchaseConfig.dailyCapOs, 100_000_000_000n);
  assert.equal(purchaseConfig.recipientAllowlist, null);
  assert.equal(purchaseConfig.trustedNode, undefined);
  assert.equal(purchaseConfig.approvalOrigin, undefined);

  // Unset or empty DEMOS_DAILY_CAP_DEM omits dailyCapOs so the 10 DEM default never reaches a purchase.
  for (const DEMOS_DAILY_CAP_DEM of [undefined, '', '  ']) {
    const withoutCap = await h.run({ DEMOS_DAILY_CAP_DEM }, { observe: undefined });
    assert.equal(Object.hasOwn(withoutCap.purchaseConfig, 'dailyCapOs'), false);
  }
  // runtimeDeps.purchaseConfig accepts only the four plain data overrides and refuses extra keys, functions, or overriding an env allowlist.
  await assert.rejects(h.run({}, { purchaseConfig: { extraKey: 1 } }), { code: 'purchase_composition_invalid', details: { field: 'extraKey' } });
  await assert.rejects(h.run({}, { purchaseConfig: { approvalOrigin: () => 'x' } }), { code: 'purchase_composition_invalid', details: { field: 'approvalOrigin' } });
  await assert.rejects(h.run({}, { purchaseConfig: { trustedNode: { fn: () => {} } } }), { code: 'purchase_composition_invalid', details: { field: 'trustedNode' } });
  await assert.rejects(h.run({ DEMOS_RECIPIENT_ALLOWLIST: OTHER_PAYEE }, { purchaseConfig: { recipientAllowlist: [OTHER_PAYEE] } }),
    { code: 'purchase_composition_invalid', details: { field: 'recipientAllowlist' } });
  h.untouched();
});

test('the keystore runtime gives the wallet its configured state directory, and a relative one is refused', async t => {
  const h = setup(t), state = join(h.dir, 'state');
  mkdirSync(state, { mode: 0o700 });
  const { purchaseConfig } = await h.run({ DEMOS_STATE_DIR: state }, { purchaseConfig: { trustedNode, approvalOrigin } });
  assert.equal(purchaseConfig.stateDir, state);
  const relConfig = (await h.run({ DEMOS_STATE_DIR: 'state' }, { purchaseConfig: { trustedNode, approvalOrigin } })).purchaseConfig;
  const factory = createPurchaseFactory(relConfig, h.factorySeams());
  await assert.rejects(factory.get(), { code: 'purchase_limit_invalid' });
  assert.deepEqual(h.requests, []);
});

test('the runtime and read-only chain share one admission and endpoint', async t => {
  const h = setup(t);
  h.env.DEMOS_RPC_URL = 'https://node.invalid:8443/path';
  const runtime = await h.run();
  assert.equal(h.calls(createTestnetAdmission).length, 1);
  assert.deepEqual(h.requests, []);
  const original = h.calls(createTestnetAdmission, 'return')[0].value;
  for (const fn of [createTestnetReader, createTestnetAdmission]) {
    assert.equal(h.calls(fn).length, 1);
    assert.equal(h.calls(fn)[0].rpcUrl, h.env.DEMOS_RPC_URL);
    assert.equal(h.calls(fn)[0].fetchImpl, h.options.fetchImpl);
  }
  function createChainReader({ admission, rpcUrl: url, fetchImpl }) {
    assert.equal(admission, original);
    assert.equal(url, runtime.config.rpcUrl);
    assert.equal(url, h.env.DEMOS_RPC_URL);
    assert.equal(fetchImpl, h.options.fetchImpl);
    return Object.freeze({ storageRead: assert.fail, async addressInfo(address) {
      assert.equal(await admission.admit(), true);
      return { address, nonce: 7 };
    } });
  }
  const chain = createChainReader({ admission: runtime.admission, rpcUrl: runtime.rpcUrl, fetchImpl: runtime.fetchImpl });
  const address = '0x' + 'a'.repeat(64);
  assert.deepEqual(await chain.addressInfo(address), { address, nonce: 7 });
  assert.deepEqual(h.requests, [0, 1]);
});

test('the RPC setting needs a canonical URL and the refusal never echoes it', async t => {
  const h = setup(t);
  for (const value of [undefined, 'https://rpc.invalid', 'https://u:p@rpc.invalid/', rpcUrl + '?q', 'http://localhost:53550']) {
    await assert.rejects(h.run({ DEMOS_RPC_URL: value }), error => {
      assert.equal(error.cause.message, 'rpc_url_refused');
      assert.match(error.message, /DEMOS_RPC_URL.*https:\/\/rpc\.example\//);
      assert.ok(!error.message.includes(value ?? loadConfig({ ...h.env, DEMOS_RPC_URL: undefined }).rpcUrl));
      return true;
    });
  }
  assert.equal(h.calls(createTestnetAdmission).length, 0);
  h.untouched();
  const runtime = await h.run();
  assert.equal(runtime.rpcUrl, rpcUrl);
  assert.deepEqual(h.requests, []);
});

test('a refused journal open is never retried and a restart checks the lock again', async t => {
  const h = setup(t), lock = h.key + '.purchase-lock';
  writeFileSync(lock, '', { flag: 'wx' });
  const cfg = await h.factoryConfig();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const factory = createPurchaseFactory(cfg, h.factorySeams());
    await assert.rejects(factory.get(), { code: 'journal_locked' });
    assert.equal(factory.built(), false);
    assert.equal(readFileSync(lock, 'utf8'), '');
    assert.deepEqual(readdirSync(h.dir).sort(), ['buyer.keystore', 'buyer.keystore.purchase-lock', 'limits.json']);
  }
});

test('restarting with a purchase marker or journal never replays a wallet action', async t => {
  const h = setup(t), path = h.key + '.purchases.json';
  writeFileSync(h.key + '.purchase-only', '');
  const cfg = await h.factoryConfig();
  const first = await createKeystoreWalletActions({ stateDir: cfg.stateDir, config: cfg, admitTestnet: async () => true, bindTestnet: async () => ({}), fences: {} });
  const state = readFileSync(path);
  await assert.rejects(first.start(), { message: 'funded_purchase_unavailable' });
  rmSync(path);
  const factory = createPurchaseFactory(cfg, h.factorySeams());
  await assert.rejects(factory.get(), { code: 'purchase_journal_missing_reconciliation_required' });
  assert.equal(factory.built(), false);
  assert.ok(state.length > 0);
});

// --- Purchase factory, step bridge, and listing port tests ---

test('the purchase composition imports only public SDK entries', () => {
  const clientPkg = JSON.parse(readFileSync(new URL('../../node_modules/@kynesyslabs/dacs-client/package.json', import.meta.url), 'utf8'));
  const corePkg = JSON.parse(readFileSync(new URL('../../node_modules/@kynesyslabs/dacs/package.json', import.meta.url), 'utf8'));
  const allowed = new Set([
    ...Object.keys(clientPkg.exports).map(sub => sub === '.' ? '@kynesyslabs/dacs-client' : `@kynesyslabs/dacs-client/${sub.slice(2)}`),
    ...Object.keys(corePkg.exports).map(sub => sub === '.' ? '@kynesyslabs/dacs' : `@kynesyslabs/dacs/${sub.slice(2)}`),
  ]);
  for (const file of ['runtime.mjs', 'step-wallet.mjs']) {
    const text = readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');
    const specs = [...text.matchAll(/(?:from|import\s*\()\s*['"](@kynesyslabs\/[^'"]+)['"]/g)].map(m => m[1]);
    assert.ok(specs.length > 0, file);
    for (const spec of specs) assert.ok(allowed.has(spec), `${file} imports non-public SDK entry ${spec}`);
  }
});

test('the wallet session is the Node build and no browser shim is loaded', () => {
  const srcDir = new URL('../../src/', import.meta.url);
  for (const name of readdirSync(srcDir).filter(f => f.endsWith('.mjs'))) {
    const text = readFileSync(new URL(name, srcDir), 'utf8');
    assert.doesNotMatch(text, /embedded-wallet|\bwindow\.|\bglobalThis\.document\b|\blocalStorage\b|createSellerSessionKeys|sessionSignerFor/, name);
  }
});

test('no buyer module reaches the legacy chain module or an execution readback', () => {
  const srcDir = new URL('../../src/', import.meta.url);
  for (const name of readdirSync(srcDir).filter(f => f.endsWith('.mjs'))) {
    const text = readFileSync(new URL(name, srcDir), 'utf8');
    assert.doesNotMatch(text, /\bgetTxByHash\b|(?:from|import\s*\()\s*['"][^'"]*(?:http-mcp|chain\.ts)/, name);
  }
});

test('the seller transport declaration is reached only through the local seller client module', () => {
  const srcDir = new URL('../../src/', import.meta.url);
  const files = readdirSync(srcDir).filter(f => f.endsWith('.mjs'));
  const direct = files.filter(name => /createSourceDemoSellerTransport/.test(readFileSync(new URL(name, srcDir), 'utf8'))
    && /['"]@kynesyslabs\/dacs-client['"]/.test(readFileSync(new URL(name, srcDir), 'utf8'))
    && name !== 'runtime.mjs');
  assert.deepEqual(direct, ['seller-client.mjs']);
  const runtimeText = readFileSync(new URL('runtime.mjs', srcDir), 'utf8');
  assert.match(runtimeText, /createSourceDemoSellerTransport[\s\S]*import\(['"]\.\/seller-client\.mjs['"]\)/);
  assert.doesNotMatch(runtimeText, /dacsClient\.createSourceDemoSellerTransport/);
});

test('only the current step can use its wallet for an anchor', async t => {
  const closer = createCloser({ exit: () => assert.fail('unexpected exit') });
  const baseRouter = stepWallet.createStepBoundaryRouter();
  const draftRouter = {
    signerFor: (...a) => baseRouter.signerFor(...a),
    withSession: (...a) => baseRouter.withSession(...a),
    trackStep: (...a) => closer.trackStep(...a),
    closing: (...a) => closer.closing(...a),
  };
  const bridge = stepWallet.stepBridgeFor(draftRouter);
  assert.deepEqual(Object.keys(bridge).sort(), ['bridgeWalletFactory', 'getPublicAccount', 'getWriteProfile']);
  assert.ok(Object.isFrozen(bridge));
  const router = Object.freeze({ signerFor: baseRouter.signerFor, withSession: draftRouter.withSession });
  assert.deepEqual(Object.keys(router).sort(), ['signerFor', 'withSession']);
  assert.equal(router.signerFor, baseRouter.signerFor);
  // Every closer method (including enterPass and trackRenewal) is forwarded.
  const openerCloser = Object.freeze({ ...closer, trackStep: draftRouter.trackStep });
  for (const name of ['own', 'trackStep', 'enterPass', 'trackRenewal', 'closing', 'close', 'unwind']) {
    assert.equal(typeof openerCloser[name], 'function', name);
  }

  const world = await createProductionOpenerWorld(t, { inputs: { closer: openerCloser, router } });
  const expectedRefusal = field => ({ code: 'purchase_composition_invalid', details: { field } });
  // Outside any pass, all three refuse before opening or calling anything.
  const laneArg = Object.freeze({ get() {}, put() {}, entries() {}, withWalletLock() {}, appendUnderLock() {}, withOwnedOrAcquiredLane() {} });
  assert.throws(() => bridge.bridgeWalletFactory({ anchorJournal: laneArg }), expectedRefusal('bridgeWalletFactory'));
  assert.throws(() => bridge.getPublicAccount(), expectedRefusal('getPublicAccount'));
  assert.throws(() => bridge.getWriteProfile(), expectedRefusal('getWriteProfile'));

  let lateResolveGate, lateResolveCalls, lateThrowGate, lateThrowCall;
  await world.journal.withLock(async owner => {
    const { wallet } = await world.openStep(owner);
    assert.deepEqual(Object.keys(wallet).sort(), ['authorizePaidWrite', 'close', 'preparePaidWrite', 'request', 'runStep']);
    const composition = openerEntry.compositions.at(-1);
    // Inside the registered pass, all three resolve this exact session and forward {anchorJournal} unchanged.
    await wallet.runStep(async () => {
      const view = bridge.bridgeWalletFactory({ anchorJournal: laneArg });
      assert.equal(typeof view.request, 'function');
      assert.equal(typeof view.preparePaidWrite, 'function');
      assert.equal(typeof view.authorizePaidWrite, 'function');
      assert.deepEqual(bridge.getPublicAccount(), composition.wallet.getPublicAccount());
      assert.deepEqual(bridge.getWriteProfile(), composition.wallet.getWriteProfile());
      // A delayed continuation inheriting this pass's async context loses access once runStep resolves.
      lateResolveGate = Promise.withResolvers();
      lateResolveCalls = [
        [lateResolveGate.promise.then(() => bridge.bridgeWalletFactory({ anchorJournal: laneArg })), 'bridgeWalletFactory'],
        [lateResolveGate.promise.then(() => bridge.getPublicAccount()), 'getPublicAccount'],
        [lateResolveGate.promise.then(() => bridge.getWriteProfile()), 'getWriteProfile'],
      ];
    });
    // Verify exact anchorJournal argument identity forwarding and idempotent release on a dedicated bridge draft.
    const spyCloser = createCloser({ exit: () => assert.fail('unexpected exit') }), spyBase = stepWallet.createStepBoundaryRouter();
    const spyDraft = { signerFor: (...a) => spyBase.signerFor(...a), withSession: (...a) => spyBase.withSession(...a), trackStep: (...a) => spyCloser.trackStep(...a), closing: (...a) => spyCloser.closing(...a) };
    const spyBridge = stepWallet.stepBridgeFor(spyDraft);
    let capturedOpt, closes = 0;
    const spyComp = { effectBoundary: {}, close() { closes++; }, walletFactory(opt) { capturedOpt = opt; return { ok: true }; }, wallet: { isLocked: () => false, getPublicAccount: () => ({ a: 1 }), getWriteProfile: () => ({ p: 1 }) } };
    const releaseSpy = spyDraft.trackStep(spyComp);
    await spyDraft.withSession(spyComp.effectBoundary, async () => {
      assert.deepEqual(spyBridge.bridgeWalletFactory({ anchorJournal: laneArg }), { ok: true });
      assert.equal(capturedOpt.anchorJournal, laneArg);
    });
    releaseSpy(); releaseSpy();
    assert.equal(closes, 0);
    await spyDraft.withSession(spyComp.effectBoundary, async () => {
      assert.throws(() => spyBridge.getPublicAccount(), expectedRefusal('getPublicAccount'));
    });
    lateResolveGate.resolve();
    for (const [promise, field] of lateResolveCalls) {
      await assert.rejects(promise, expectedRefusal(field));
    }

    // Throwing work also revokes the pass scope before propagating.
    await assert.rejects(wallet.runStep(async () => {
      lateThrowGate = Promise.withResolvers();
      lateThrowCall = lateThrowGate.promise.then(() => bridge.getPublicAccount());
      throw Error('work failed');
    }), { message: 'work failed' });
    lateThrowGate.resolve();
    await assert.rejects(lateThrowCall, expectedRefusal('getPublicAccount'));

    // Under a second router's pass, this bridge refuses.
    const otherCloser = createCloser({ exit: () => assert.fail('unexpected exit') });
    const otherBase = stepWallet.createStepBoundaryRouter();
    const otherDraft = { signerFor: (...a) => otherBase.signerFor(...a), withSession: (...a) => otherBase.withSession(...a), trackStep: (...a) => otherCloser.trackStep(...a), closing: (...a) => otherCloser.closing(...a) };
    stepWallet.stepBridgeFor(otherDraft);
    await otherDraft.withSession(composition.effectBoundary, async () => {
      assert.throws(() => bridge.bridgeWalletFactory({ anchorJournal: laneArg }), expectedRefusal('bridgeWalletFactory'));
      assert.throws(() => bridge.getPublicAccount(), expectedRefusal('getPublicAccount'));
      assert.throws(() => bridge.getWriteProfile(), expectedRefusal('getWriteProfile'));
    });

    await wallet.close();
  });
  await closer.close();
  // After closing, still refused.
  assert.throws(() => bridge.getPublicAccount(), expectedRefusal('getPublicAccount'));
  assert.equal(world.counts().signatures, 0);
  assert.equal(world.counts().broadcasts, 0);
});

const PRICE_OS = '50000000000', ONE_MORE_OS = '50000000001', LEFT_OS = '10000000000';
/** A new world for a payment of 50 DEM after a CREATE of 8 DEM. The product's own calculation gives the fee limits of the step. */
const dearWorld = t => createProductionOpenerWorld(t, { inputs: { stepFeeCeilings }, saved: { priceOs: BigInt(PRICE_OS), savedAs: operation => withSignedCreate(operation, EIGHT_DEM) } });

/** Send a payment that is open and prepared, as the payment step does: record, permit, and in one pass claim, last check and request. */
async function sendPrepared({ guard }, owner, { wallet, names, material, originalRequest }, { prepared, content }) {
  await guard.recordPreparedWrite(owner, { ...names, content, material, originalRequest });
  const paidApproval = await wallet.authorizePaidWrite(prepared, content);
  return wallet.runStep(async () => {
    await guard.claimPreparedWrite(owner, names);
    guard.finalCheck({ phase: 'sign' });
    return wallet.request(originalRequest, { paidApproval });
  });
}

test('a payment priced above the fee limit is sent once', async t => {
  const world = await dearWorld(t), { LIMIT: feeCeilingOs, node } = world;
  assert.equal(feeCeilingOs, LEFT_OS, 'the CREATE of 8 DEM left 10 of the 18 DEM');
  await world.runLocked(async owner => {
    const paid = await world.payStep(owner, { last: 'open' }), { wallet, material, originalRequest } = paid;
    assert.deepEqual(Object.keys(wallet).sort(), ['authorizePaidWrite', 'close', 'preparePaidWrite', 'request', 'runStep']);
    const ready = await wallet.preparePaidWrite(originalRequest, { feeCeilingOs }), { content: shown } = ready.content;
    const answer = await sendPrepared(world, owner, paid, ready);
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    assert.deepEqual([material.feeCeilingOs, shown.feeCeilingOs, shown.amountOs], [LEFT_OS, LEFT_OS, PRICE_OS]);
    assert.deepEqual(world.counts(), { opened: 1, signatures: 1, confirms: 1, broadcasts: 1 });
    const [{ response: { data: { transaction: { content: { to, amount } } } } }] = node.applied;
    assert.deepEqual([to, String(amount), node.applied.length], [world.readOperation(PURCHASE).payee, PRICE_OS, 1], 'the node took the approved payment');
    assert.deepEqual([openerEntry.calls[0].feeCeilingOs, openerEntry.passes[0].feeCeilingOs], [LEFT_OS, LEFT_OS]);
    assert.deepEqual([world.slot(owner).write, world.slot(owner).entry], ['issued', 'issued']);
  });
});

test('a price one unit too high is refused although the fees fit', async t => {
  // Every field of the payment that names the amount, or every one that names the receiver, changes together. The approval stays.
  for (const [name, change] of Object.entries({ amount: { amountOs: ONE_MORE_OS }, receiver: { to: OTHER_PAYEE }, control: {} })) {
    const world = await dearWorld(t), { LIMIT: feeCeilingOs, guard } = world, { payee } = world.readOperation(PURCHASE), { amountOs = PRICE_OS, to = payee } = change;
    await world.runLocked(async owner => {
      const paid = await world.payStep(owner, { last: 'open', ...change }), { wallet, names, material, originalRequest } = paid;
      const ready = await wallet.preparePaidWrite(originalRequest, { feeCeilingOs }), { content: shown } = ready.content, [{ content: { data: [, { args }], ...transfer } }] = originalRequest.params;
      assert.deepEqual([transfer.amount, args[1], shown.amountOs, material.transactionSummary.amountOs], Array(4).fill(amountOs), name);
      assert.deepEqual([transfer.to, args[0], shown.to, material.transactionSummary.to], Array(4).fill(to), name);
      const feesOs = BigInt(shown.debit.totalOs) - BigInt(amountOs);
      assert.ok(shown.feeCeilingOs === LEFT_OS && material.feeCeilingOs === LEFT_OS && feesOs > 0n && feesOs <= BigInt(LEFT_OS), `${name}: the fees fit into what is left`);
      const saved = JSON.stringify(await world.journal.read());
      if (name === 'control') {
        assert.equal((await sendPrepared(world, owner, paid, ready)).success, true, 'the control: the approved payment is sent');
        assert.deepEqual(world.counts(), { opened: 1, signatures: 1, confirms: 1, broadcasts: 1 });
        return;
      }
      await assert.rejects(async () => guard.recordPreparedWrite(owner, { ...names, content: ready.content, material, originalRequest }), { code: 'approval_material_invalid' }, name);
      assert.equal(JSON.stringify(await world.journal.read()), saved, `${name}: nothing is recorded`);
      assert.deepEqual(world.counts(), { opened: 1, signatures: 0, confirms: 0, broadcasts: 0 }, name);
    });
  }
});

test('a purchase over plain HTTP refuses before anything is opened', async t => {
  const h = setup(t);
  const httpCfg = await h.factoryConfig({}, { chainRpcUrl: 'http://127.0.0.1:53550/' });
  const factory = createPurchaseFactory(httpCfg, h.factorySeams());
  await assert.rejects(factory.get(), { code: 'purchase_https_required' });
  for (const bad of ['https://rpc.invalid/v1', 'https://u:p@rpc.invalid/', 'https://rpc.invalid/?q=1', 'https://rpc.invalid/#frag']) {
    const badCfg = await h.factoryConfig({}, { chainRpcUrl: bad });
    await assert.rejects(createPurchaseFactory(badCfg, h.factorySeams()).get(), { code: 'rpc_endpoint_mismatch' });
  }
  assert.equal(factory.built(), false);
  h.untouched();
});

test('a purchase needs a valid daily limit, keystore path, writesEnabled, allowlist, trusted pin, stop check, and stepFeeCeilings before any read', async t => {
  const h = setup(t), base = await h.factoryConfig();
  // Missing, string, or negative dailyCapOs -> purchase_limit_invalid.
  for (const dailyCapOs of [undefined, '100', -1n, 100]) {
    const cfg = { ...base, dailyCapOs };
    await assert.rejects(createPurchaseFactory(cfg, h.factorySeams()).get(), { code: 'purchase_limit_invalid' });
    // The repair of saved records needs the setting too.
    if (dailyCapOs !== -1n) await assert.rejects(createPurchaseFactory(cfg, h.factorySeams({ recordsOnly: true })).get(), { code: 'purchase_limit_invalid' });
  }
  // Missing keystorePath -> keystore_path_required.
  await assert.rejects(createPurchaseFactory({ ...base, keystorePath: '' }, h.factorySeams()).get(), { code: 'keystore_path_required' });
  // Missing or malformed recipientAllowlist -> purchase_composition_invalid naming recipientAllowlist.
  for (const recipientAllowlist of [undefined, '0x' + 'a'.repeat(64), ['not-an-address'], ['0x' + 'A'.repeat(64)]]) {
    await assert.rejects(createPurchaseFactory({ ...base, recipientAllowlist }, h.factorySeams()).get(),
      { code: 'purchase_composition_invalid', details: { field: 'recipientAllowlist' } });
  }
  // Missing or malformed trustedNode or wrong chainIdentity -> purchase_composition_invalid naming trustedNode.
  for (const badPin of [undefined, {}, { chainIdentity: foreign, publicKey: trustedNode.publicKey },
    { chainIdentity: trustedNode.chainIdentity, publicKey: 'A'.repeat(43) }, { chainIdentity: trustedNode.chainIdentity, publicKey: 'short' }]) {
    await assert.rejects(createPurchaseFactory({ ...base, trustedNode: badPin }, h.factorySeams()).get(),
      { code: 'purchase_composition_invalid', details: { field: 'trustedNode' } });
  }
  // writesEnabled !== true -> purchase_configuration_refused naming writesEnabled.
  for (const writesEnabled of [false, undefined, '1', 1]) {
    await assert.rejects(createPurchaseFactory({ ...base, writesEnabled }, h.factorySeams()).get(),
      { code: 'purchase_configuration_refused', details: { field: 'writesEnabled' } });
  }
  // Missing or non-function stepFeeCeilings -> purchase_composition_invalid naming stepFeeCeilings.
  for (const stepFeeCeilings of [undefined, null, '18000000000', {}]) {
    await assert.rejects(createPurchaseFactory(base, h.factorySeams({ stepFeeCeilings })).get(),
      { code: 'purchase_composition_invalid', details: { field: 'stepFeeCeilings' } });
  }
  // Function-valued config -> purchase_composition_invalid naming field.
  await assert.rejects(createPurchaseFactory({ ...base, approvalOrigin: () => approvalOrigin }, h.factorySeams()).get(),
    { code: 'purchase_composition_invalid', details: { field: 'approvalOrigin' } });
  // Malformed optional server ports -> purchase_composition_invalid naming port.
  for (const [field, bad] of [['terminal', {}], ['getListing', {}], ['disconnect', {}], ['stopWithClient', {}], ['recordsOnly', false], ['clock', {}], ['fetchImpl', null], ['exit', 1]]) {
    await assert.rejects(createPurchaseFactory(base, h.factorySeams({ [field]: bad })).get(),
      { code: 'purchase_composition_invalid', details: { field } });
  }
  // Both callbacks of the client are required: without one of them or both, the factory refuses before any node request or file touch.
  for (const [missing, field] of [[['disconnect'], 'disconnect'], [['stopWithClient'], 'stopWithClient'], [['disconnect', 'stopWithClient'], 'disconnect']]) {
    const seams = h.factorySeams();
    for (const name of missing) delete seams[name];
    await assert.rejects(createPurchaseFactory(base, seams).get(), { code: 'purchase_composition_invalid', details: { field } }, missing.join(' and '));
  }
  // Null allows any payee; empty array refuses every payee; listed payee passes in upper case or without 0x; mutating caller array has no effect.
  assert.equal(createPayeeAllowlist(null)(OTHER_PAYEE), undefined);
  assert.throws(() => createPayeeAllowlist([])(OTHER_PAYEE), { code: 'purchase_payee_not_allowed' });
  const callerList = [OTHER_PAYEE], checkPayee = createPayeeAllowlist(callerList);
  callerList.push(BUYER_ADDRESS);
  callerList.length = 0;
  assert.equal(checkPayee(OTHER_PAYEE), undefined);
  assert.equal(checkPayee(OTHER_PAYEE.toUpperCase()), undefined);
  assert.equal(checkPayee(OTHER_PAYEE.slice(2)), undefined);
  assert.throws(() => checkPayee(BUYER_ADDRESS), { code: 'purchase_payee_not_allowed' });
  assert.throws(() => checkPayee('not-an-address'), { code: 'purchase_payee_not_allowed' });
  // Filesystem STOP file refuses before any node request or lock, and before the password is read.
  const noPassword = { ...base, keystorePassphrase: undefined };
  writeFileSync(join(h.dir, 'STOP'), '');
  for (const cfg of [base, noPassword]) await assert.rejects(createPurchaseFactory(cfg, h.factorySeams()).get(), { code: 'writes_stopped' });
  rmSync(join(h.dir, 'STOP'));
  await assert.rejects(createPurchaseFactory(noPassword, h.factorySeams()).get(), { code: 'keystore_passphrase_unavailable' });
  h.untouched();
});

test('close before get constructs nothing, repeated close returns the same promise, and close during get publishes nothing', async t => {
  const h = setup(t), cfg = await h.factoryConfig();
  const f1 = createPurchaseFactory(cfg, h.factorySeams());
  assert.equal(f1.built(), false);
  assert.equal(f1.heldStep('pur_0000000000000000'), null);
  const c1 = f1.close(), c2 = f1.close();
  assert.equal(c1, c2);
  await c1;
  await assert.rejects(f1.get(), { code: 'purchase_composition_closed' });
  assert.equal(f1.built(), false);
  assert.equal(f1.heldStep('pur_0000000000000000'), null);
  h.untouched();

  // Close while get() is awaiting admission publishes nothing and rejects get() with purchase_composition_closed.
  const gate = Promise.withResolvers();
  h.node.delay = gate.promise;
  const f2 = createPurchaseFactory(cfg, h.factorySeams());
  const pA = f2.get(), pB = f2.get();
  assert.equal(pA, pB);
  const closing = f2.close();
  assert.equal(f2.close(), closing);
  gate.resolve();
  await assert.rejects(pA, { code: 'purchase_composition_closed' });
  await closing;
  assert.equal(f2.built(), false);
  assert.equal(f2.heldStep('pur_0000000000000000'), null);
});

test('a construction that fails late unwinds acquired resources, leaves no lock, and allows retry', async t => {
  const h = setup(t), cfg = await h.factoryConfig(), locked = () => readdirSync(h.dir).includes('buyer.keystore.purchase-lock');
  // The page is wired after the store, the wallet journal, the sources and the guard are open.
  let failure = new Error('the page was not wired');
  const factory = createPurchaseFactory(cfg, h.factorySeams({ disconnect: { signal: new AbortController().signal },
    stopWithClient: page => { if (failure) throw failure; return page; } }));
  // The second attempt opens the same store and journal files again, so the first one closed them.
  for (const attempt of ['first', 'second']) {
    await assert.rejects(factory.get(), error => error === failure, attempt);
    assert.equal(factory.built(), false);
    assert.equal(factory.heldStep('pur_0000000000000000'), null);
    assert.equal(locked(), false, attempt);
  }
  failure = null;
  const built = await factory.get();
  assert.deepEqual(Object.keys(built), ['adapter', 'reconciliation', 'readers']);
  assert.equal(factory.built(), true);
  assert.equal(await factory.get(), built);
  await factory.close();
  assert.equal(factory.built(), false);
  assert.equal(locked(), false);
});

test('a wallet journal file without a recorded identity refuses reconciliation required and unwinds store', async t => {
  const h = setup(t), cfg = await h.factoryConfig();
  writeFileSync(h.key + '.wallet-journal.sqlite', 'orphan');
  const factory = createPurchaseFactory(cfg, h.factorySeams());
  await assert.rejects(factory.get(), { code: 'purchase_wallet_journal_missing_reconciliation_required' });
  assert.equal(factory.built(), false);
  assert.equal(readFileSync(h.key + '.wallet-journal.sqlite', 'utf8'), 'orphan');
  assert.ok(!readdirSync(h.dir).includes('buyer.keystore.purchase-lock'));
  await factory.close();
});

test('the reads that confirm a payment come from the wallet source on the same node and chain, and only with its signed copy', async () => {
  const { network, chainIdentity } = TP1_APPROVED_IDENTITY_RECORD, pins = { endpoint: 'https://rpc.example/', network, chainIdentity };
  const chain = { network: 'testnet', rpcOrigin: 'https://rpc.example', pinnedIdentity: chainIdentity }, state = { closing: false, simulated: false, seen: null };
  const source = Object.fromEntries(['observeTransfer', 'observePurchaseTransfer', 'getTransaction', 'getAddressNonce', 'observePassiveTransfer'].map(name => [name, async (...given) => state.seen ?? { name, given }]));
  const passiveChain = { observePassiveTransfer: async (...given) => ({ name: 'observePassiveTransfer', given }) };
  const readsFrom = more => paymentReadsFrom({ chain, passiveChain, sourceCapability: { pins, chainReader: () => source }, isClosing: () => state.closing, isSimulated: () => state.simulated, ...more });
  const reads = readsFrom();
  assert.deepEqual(Object.keys(reads).sort(), ['getTransaction', 'observePassiveTransfer', 'observePurchaseTransfer', 'observeTransfer']);
  for (const [name, read] of Object.entries(reads)) assert.deepEqual(await read('hash', { signal: 1 }), { name, given: ['hash', { signal: 1 }] });

  // An included payment counts with the source's comparison to its signed copy, and is unavailable without one.
  for (const sourceDisposition of ['included', 'failed']) {
    state.seen = { status: 'included', sourceDisposition };
    assert.equal(await reads.observePurchaseTransfer('hash'), state.seen);
  }
  state.seen = { status: 'included' };
  assert.equal((await reads.observePurchaseTransfer('hash')).status, 'unavailable');
  assert.equal(await reads.observeTransfer('hash'), state.seen);
  state.seen = { status: 'pending' };
  assert.equal(await reads.observePurchaseTransfer('hash'), state.seen);

  for (const [name, code] of [['simulated', 'network_identity_mismatch'], ['closing', 'purchase_composition_closed']]) {
    state[name] = true;
    for (const read of Object.values(reads)) await assert.rejects(read('hash'), { code });
    state[name] = false;
  }
  for (const change of [{ endpoint: 'https://other.example/' }, { network: 'testnet' }, { chainIdentity: 'f'.repeat(64) }]) {
    assert.throws(() => readsFrom({ sourceCapability: { pins: { ...pins, ...change }, chainReader: () => source } }), { code: 'purchase_composition_invalid', details: { field: 'sourceCapability.pins' } });
  }
  for (const name of ['observeTransfer', 'observePurchaseTransfer', 'getTransaction']) {
    assert.throws(() => readsFrom({ sourceCapability: { pins, chainReader: () => ({ ...source, [name]: undefined }) } }), { code: 'purchase_composition_invalid', details: { field: `chain.${name}` } });
  }
  assert.throws(() => readsFrom({ passiveChain: undefined }), { code: 'purchase_composition_invalid', details: { field: 'chain.observePassiveTransfer' } }, 'the passive read never falls back to the source');
});

test('listingPortFor shares one port per config object, validates transport inputs, and closes idempotently', async t => {
  const h = setup(t), cfg = await h.factoryConfig();
  const p1 = listingPortFor(cfg, h.factorySeams()), p2 = listingPortFor(cfg, { fetchImpl: assert.fail });
  assert.equal(p1, p2);
  const c1 = p1.close(), c2 = p1.close();
  assert.equal(c1, c2);
  await c1;
  await assert.rejects(p1.ready(), { code: 'purchase_composition_closed' });

  // Bad transport inputs refuse purchase_composition_invalid naming the field before owner creation, and say to restart the server.
  for (const [field, override] of [
    ['network', { network: 'mainnet' }],
    ['expectedChainIdentity', { expectedChainIdentity: foreign }],
    ['chainRpcUrl', { chainRpcUrl: 'https://rpc.invalid/extra' }],
    ['chainRpcUrl', { chainRpcUrl: 'https://u:p@rpc.invalid/' }],
    ['chainRpcUrl', { chainRpcUrl: 'https://rpc.invalid/?q=1' }],
    ['chainRpcUrl', { chainRpcUrl: 'https://rpc.invalid/#f' }],
  ]) {
    const badPort = listingPortFor({ ...cfg, ...override }, h.factorySeams());
    await assert.rejects(badPort.ready(), error => {
      assert.equal(error.code, 'purchase_composition_invalid');
      assert.deepEqual(error.details, { field });
      assert.match(error.message, /restart the server/i);
      return true;
    });
    // Repeated ready() keeps the failure and still states that the server must be restarted.
    await assert.rejects(badPort.ready(), error => {
      assert.equal(error.code, 'purchase_composition_invalid');
      assert.match(error.message, /restart the server/i);
      return true;
    });
    await badPort.close();
  }
  assert.deepEqual(h.requests, []);
});

test('a failed node read ends only its own attempt: the display port and the purchase port try again and keep the first success', async t => {
  const h = setup(t), cfg = await h.factoryConfig(), reads = () => h.requests.splice(0).length;
  const { createDisplayListingVerifier } = await import('../../src/runtime.mjs');
  for (const [name, open] of [['display', createDisplayListingVerifier], ['purchase', listingPortFor]]) {
    const port = open({ ...cfg }, h.factorySeams());
    h.node.failure = new TypeError('fetch failed');
    const down = [port.ready(), port.ready()];
    assert.equal(down[0], down[1], `${name}: two requests at the same moment share one attempt`);
    const refusal = await down[0].then(() => assert.fail('a dead node was accepted'), error => error);
    assert.doesNotMatch(refusal.message, /restart the server/i, `${name}: a later request tries again, so no restart is asked for`);
    const spent = reads();
    assert.ok(spent > 0, name);
    await assert.rejects(port.ready());
    assert.equal(reads(), spent, `${name}: a request after a failure asks the node again, once`);

    h.node.failure = null;
    const up = [port.ready(), port.ready()];
    assert.equal(up[0], up[1], `${name}: two requests after the failure share one attempt too`);
    const ready = await up[0];
    assert.ok(reads() > 0, name);
    assert.equal(await port.ready(), ready);
    assert.equal(reads(), 0, `${name}: a success is made once and used from then on`);
    await port.close();
    await assert.rejects(port.ready(), { code: 'purchase_composition_closed' }, name);
  }
});

test('a purchase factory whose port met a dead node is built by the next get()', async t => {
  const h = setup(t), cfg = await h.factoryConfig();
  let isDown = true, refused = 0;
  // The admission and the wallet files come first. Only the port reads the node after the wallet journal is there.
  const fetchImpl = async (url, init) => {
    if (isDown && existsSync(h.key + '.wallet-journal.sqlite')) { refused++; throw new TypeError('fetch failed'); }
    return h.options.fetchImpl(url, init);
  };
  const factory = createPurchaseFactory(cfg, h.factorySeams({ fetchImpl, directoryFetchImpl: fetchImpl, chainFetchImpl: fetchImpl }));
  await assert.rejects(factory.get());
  assert.ok(refused > 0, 'the port met the dead node');
  assert.equal(factory.built(), false);
  isDown = false;
  const built = await factory.get();
  assert.equal(factory.built(), true);
  assert.equal(await factory.get(), built);
  await factory.close();
  assert.equal(readdirSync(h.dir).includes('buyer.keystore.purchase-lock'), false);
});

// --- Server composition, dedicated display checker, pre-get gates, cold status, and Node 20.19 floor tests ---

function listingNodeAndDirFetch(listing, { rpc = rpcUrl, dirOrigin = origin, previousHash = DEC16_TESTNET.chainIdentity, now = () => 1_700_000_000_000, onReq, detailFail } = {}) {
  const claim = listing.seller.identity.presentedBy;
  return async (url, init) => {
    const target = String(url);
    onReq?.(target, init);
    if (target.startsWith(dirOrigin)) {
      const { row } = await import('./fixtures/listing.mjs');
      const summaryRow = row(listing, { catalogObservedAt: now() - 60_000 });
      if (target === `${dirOrigin}/api/dacs/sellers/${encodeURIComponent(claim)}`) {
        const identity = { bundleVersion: 1, presentedBy: claim, claims: [{ ref: claim }], presentation: {} };
        return Object.defineProperty(Response.json({ identity, reputation: {}, deals: [], listings: [summaryRow] }), 'url', { value: target });
      }
      if (target.startsWith(`${dirOrigin}/api/dacs/listings?`)) {
        return Object.defineProperty(Response.json({ listings: [{ ...summaryRow, offering: listing.offering, pricing: listing.pricing }] }), 'url', { value: target });
      }
      if (target.startsWith(`${dirOrigin}/api/dacs/listings/`)) {
        if (detailFail) throw detailFail;
        return Object.defineProperty(Response.json(listing), 'url', { value: target });
      }
      return Object.defineProperty(Response.json({ listings: [] }), 'url', { value: target });
    }
    if (target.includes('/storage-program/')) {
      const { addressForClaim } = await import('../../src/listing.mjs');
      return Object.defineProperty(Response.json({ success: true, data: listing, owner: addressForClaim(claim) }), 'url', { value: target });
    }
    const parsed = JSON.parse(init.body), { message, data } = parsed.params[0];
    if (message === 'getBlockByNumber') {
      return Object.defineProperty(Response.json(blockReply(data.blockNumber, previousHash)), 'url', { value: target });
    }
    if (message === 'getLastBlockNumber') {
      return Object.defineProperty(Response.json({ result: 200, response: 2, require_reply: false, extra: '' }), 'url', { value: target });
    }
    if (message === 'getStorageProgram') {
      const { record } = await import('./fixtures/listing.mjs');
      return Object.defineProperty(Response.json({ result: 200, response: record(listing) }), 'url', { value: target });
    }
    if (message === 'getAddressNonce') {
      return Object.defineProperty(Response.json({ result: 200, response: { nonce: 0 } }), 'url', { value: target });
    }
    if (target !== rpc) throw Error(`unexpected url: ${target}`);
    throw Error(`unexpected node message: ${message}`);
  };
}

test('server startup builds no purchase or display component, display uses its own lazy checker, and Listing shown is never registered for purchase', async t => {
  const h = setup(t);
  const { signedListing } = await import('./fixtures/listing.mjs');
  const { createBuyerServerFromEnv } = await import('../../src/server.mjs');
  const { connectTools, expectResult } = await import('../helpers/tool-client.mjs');
  const { createDisplayListingVerifier } = await import('../../src/runtime.mjs');

  const listing = signedListing({ validity: { notBefore: 1_600_000_000_000, notAfter: 4_000_000_000_000 } });
  const coords = { listingId: listing.listingId, version: 1, seller: listing.seller.identity.presentedBy };
  const reqs = [];
  const fetchImpl = listingNodeAndDirFetch(listing, { onReq: u => reqs.push(u) });
  const clock = () => 1_700_000_000_000;

  const server = await createBuyerServerFromEnv(h.env, { clock, runtimeDeps: { fetchImpl, now: clock, purchaseConfig: { trustedNode, approvalOrigin } } });
  assert.deepEqual(reqs, [], 'startup makes zero node or directory requests');
  assert.deepEqual(readdirSync(h.dir).sort(), ['buyer.keystore', 'limits.json'], 'startup creates no store or journal files');

  const call = await connectTools(t, server);
  const shown = await call('dacs_get_listing', coords);
  assert.equal(shown.isError ?? false, false);
  assert.equal(shown.structuredContent.purchasable, false);
  assert.equal(shown.structuredContent.fundedPurchaseAvailable, false);
  assert.equal(shown.structuredContent.purchaseReason, 'funded_purchase_unavailable');
  assert.ok(reqs.some(u => u.includes('/api/dacs/listings/')), 'SDK display verifier ran getListingDetail');
  assert.deepEqual(readdirSync(h.dir).sort(), ['buyer.keystore', 'limits.json'], 'display opens no store, journal, or wallet');

  // Showing a Listing creates no listingPortFor entry and registers nothing in purchase authority sources.
  const cfgA = await h.factoryConfig();
  const seamsAll = h.factorySeams({ fetchImpl, directoryFetchImpl: fetchImpl, chainFetchImpl: fetchImpl });
  const disp = createDisplayListingVerifier(cfgA, seamsAll);
  const dispReady = await disp.ready();
  assert.equal(typeof dispReady.verifier.verify, 'function');
  const verdict = await dispReady.verifier.verify({ ...coords, fresh: true });
  assert.equal(verdict.transactable, true);
  // Purchase factory on the SAME config object has its own separate listingPortFor and does not inherit display registration.
  const factory = createPurchaseFactory(cfgA, seamsAll);
  const built = await factory.get();
  assert.equal(factory.built(), true);
  assert.notEqual(dispReady.owner.currentLocal().connectionId, (await listingPortFor(cfgA, seamsAll).ready()).owner.currentLocal().connectionId);
  await disp.close();
  await factory.close();
  assert.equal(built.reconciliation.heldStep('pur_0000000000000000'), null);

  // Failed display construction and untyped detail failure return closed buyer_operation_refused with no marker leak.
  const marker = 'PRIVATE_NODE_MARKER_999';
  const badFetch = listingNodeAndDirFetch(listing, { detailFail: Error(marker) });
  const badServer = await createBuyerServerFromEnv(h.env, { clock, runtimeDeps: { fetchImpl: badFetch, now: clock, purchaseConfig: { trustedNode, approvalOrigin } } });
  const badCall = await connectTools(t, badServer);
  const badRes = await badCall('dacs_get_listing', coords);
  expectResult(badRes, { code: 'buyer_operation_refused' }, true);
  assert.ok(!JSON.stringify(badRes).includes(marker));

  // Bad chainRpcUrl on display refuses purchase_composition_invalid inside and buyer_operation_refused outside.
  for (const badUrl of ['https://rpc.invalid/v1', 'https://u:p@rpc.invalid/', 'https://rpc.invalid/?q=1', 'https://rpc.invalid/#f']) {
    const badDisp = createDisplayListingVerifier({ ...cfgA, chainRpcUrl: badUrl }, h.factorySeams({ fetchImpl }));
    await assert.rejects(badDisp.ready(), { code: 'purchase_composition_invalid', details: { field: 'chainRpcUrl' } });
    await badDisp.close();
    const sBad = await createBuyerServerFromEnv(h.env, { clock, runtimeDeps: { fetchImpl, now: clock, purchaseConfig: { trustedNode, approvalOrigin, chainRpcUrl: badUrl } } });
    const cBad = await connectTools(t, sBad);
    expectResult(await cBad('dacs_get_listing', coords), { code: 'buyer_operation_refused' }, true);
  }
});

/** A second copy of the server that notes which port its runtime module hands out. The ports themselves are the real ones. */
async function serverNotingPorts(t) {
  const { registerHooks } = await import('node:module'), runtimeUrl = new URL('../../src/runtime.mjs', import.meta.url).href, seen = [], ports = [];
  globalThis.__NOTE_PORT__ = (name, open, args) => { seen.push(name); ports.push(open(...args)); return ports.at(-1); };
  const hook = registerHooks({
    resolve: (spec, ctx, next) => ctx.parentURL?.endsWith('/src/server.mjs?noting-ports') && spec === './runtime.mjs' ? { url: runtimeUrl + '?noting-ports', shortCircuit: true } : next(spec, ctx),
    load: (url, ctx, next) => url !== runtimeUrl + '?noting-ports' ? next(url, ctx) : { format: 'module', shortCircuit: true, source: `
      import * as real from '${runtimeUrl}';
      export * from '${runtimeUrl}';
      export const createDisplayListingVerifier = (...args) => globalThis.__NOTE_PORT__('display', real.createDisplayListingVerifier, args);
      export const listingPortFor = (...args) => globalThis.__NOTE_PORT__('purchase', real.listingPortFor, args);` },
  });
  t.after(() => { hook.deregister(); delete globalThis.__NOTE_PORT__; });
  return { ...await import('../../src/server.mjs?noting-ports'), seen, ports };
}

test('through the server a dead node blocks only the call that met it, an unread chain has its own reason, and only the display checker is used', async t => {
  const h = setup(t), clock = () => 1_700_000_000_000, { createBuyerServerFromEnv, seen, ports } = await serverNotingPorts(t);
  const { signedListing } = await import('./fixtures/listing.mjs'), { connectTools, expectResult } = await import('../helpers/tool-client.mjs');
  const listing = signedListing({ validity: { notBefore: 1_600_000_000_000, notAfter: 4_000_000_000_000 } });
  const coords = { listingId: listing.listingId, version: 1, seller: listing.seller.identity.presentedBy };
  let fault = 'node', isRead = false, blocks = 0, unread = 0;
  const answer = listingNodeAndDirFetch(listing), fetchImpl = async (url, init) => {
    const message = init?.body && JSON.parse(init.body).params[0].message;
    // The Listing reader has read the chain. What asks for a block after that is the display checker being made.
    if (message === 'getStorageProgram') isRead = true;
    if (message === 'getBlockByNumber') { blocks++; if (fault === 'node' && isRead) throw new TypeError('fetch failed'); }
    if (fault === 'chain' && String(url).includes('/storage-program/')) { unread++; throw new TypeError('fetch failed'); }
    return answer(url, init);
  };
  const server = await createBuyerServerFromEnv(h.env, { clock, runtimeDeps: { fetchImpl, now: clock, purchaseConfig: { trustedNode, approvalOrigin } } });
  const call = await connectTools(t, server), show = async () => { blocks = 0; const shown = await call('dacs_get_listing', coords); return { shown, blocks }; };
  const reasons = ({ shown: { isError, structuredContent: { purchasable, fundedPurchaseAvailable, reason, purchaseReason } } }) => ({ isError: isError ?? false, purchasable, fundedPurchaseAvailable, reason, purchaseReason });
  const usual = { isError: false, purchasable: false, fundedPurchaseAvailable: false, reason: undefined, purchaseReason: 'funded_purchase_unavailable' };

  expectResult((await show()).shown, { code: 'buyer_operation_refused' }, true);
  fault = null;
  const second = await show(), third = await show();
  for (const shown of [second, third]) assert.deepEqual(reasons(shown), usual);
  assert.ok(third.blocks < second.blocks, 'the checker that was made for the second call serves the third');

  fault = 'chain';
  assert.deepEqual(reasons(await show()), { ...usual, reason: 'listing_read_unavailable', purchaseReason: 'listing_read_unavailable' });
  assert.ok(unread > 0, 'the second check met the unread chain');
  fault = null;
  assert.deepEqual(reasons(await show()), usual);
  assert.deepEqual(seen, ['display'], 'one display checker, and never the port of the purchase');
  // The connection ends as it does when the client leaves. The server itself is still open.
  await server.server.transport.close();
  await assert.rejects(ports[0].ready(), { code: 'purchase_composition_closed' }, 'the display checker closes with the connection');
});

test('server verifiedInputs attaches testnet_admission_refused code and pre-get gates run in order for Listing and purchaseId forms', async t => {
  const h = setup(t);
  const { signedListing } = await import('./fixtures/listing.mjs');
  const { createBuyerServerFromEnv } = await import('../../src/server.mjs');
  const { connectTools, expectResult } = await import('../helpers/tool-client.mjs');

  const listing = signedListing({ validity: { notBefore: 1_600_000_000_000, notAfter: 4_000_000_000_000 } });
  const coords = { listingId: listing.listingId, version: 1, seller: listing.seller.identity.presentedBy };
  const validId = 'pur_' + 'a'.repeat(16);
  const reqs = [];
  const fetchImpl = listingNodeAndDirFetch(listing, { onReq: u => reqs.push(u) });
  const clock = () => 1_700_000_000_000;

  // Shipped 'held' activation: both Listing form and purchaseId form refuse funded_purchase_unavailable before any factory/store/node access.
  const server = await createBuyerServerFromEnv(h.env, { clock, runtimeDeps: { fetchImpl, now: clock, purchaseConfig: { trustedNode, approvalOrigin } } });
  const call = await connectTools(t, server);
  expectResult(await call('dacs_buy', coords), { code: 'funded_purchase_unavailable' }, true);
  expectResult(await call('dacs_buy', { purchaseId: validId }), { code: 'funded_purchase_unavailable' }, true);
  // Malformed purchaseId and mixed forms refuse before activation hold and before get().
  expectResult(await call('dacs_buy', { purchaseId: 'bad-id' }), { code: 'purchase_id_invalid' }, true);
  expectResult(await call('dacs_buy', { purchaseId: validId, ...coords }), {
    code: 'buy_input_invalid',
    message: 'The request has a field that this tool does not know. Nothing was signed or paid.',
    fields: [{ field: null, problem: 'extra' }],
  }, true);
  // Status uses cold status without calling factory.get(): returns purchase_not_found on empty wallet, zero node requests.
  expectResult(await call('dacs_purchase_status', { purchaseId: validId }), { code: 'purchase_not_found' }, true);
  assert.deepEqual(reqs, []);
  assert.deepEqual(readdirSync(h.dir).sort(), ['buyer.keystore', 'limits.json']);

  // Admitted child (test-only activation hook): check HTTPS, daily limit, allowlist, stop, node admission, and seams identity on registered dacs_buy (Listing & ID forms).
  const activationHook = new URL('../helpers/activation-hook.mjs', import.meta.url).href;
  const childScript = `
    import assert from 'node:assert/strict';
    import { writeFileSync, rmSync, readdirSync } from 'node:fs';
    import { join } from 'node:path';
    import { Client } from '@modelcontextprotocol/sdk/client/index.js';
    import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
    import { createBuyerServerFromEnv } from './src/server.mjs';
    const { env, coords, validId, trustedNode, approvalOrigin, listing, dir } = JSON.parse(process.argv[1]);
    const blockReply = (n, prev) => n === 0 ? { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false }
      : { result: 200, require_reply: false, extra: '', response: { id: n + 1, number: n, hash: n === 1 ? '4d6e8f3c5c197493d6c88cb7d3977c04714c3f3d335c5556e35c6e46a7d39c88' : 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5', status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {}, content: { previousHash: n === 1 ? prev : '4d6e8f3c5c197493d6c88cb7d3977c04714c3f3d335c5556e35c6e46a7d39c88', timestamp: 1792496197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } } };
    let nodeReqs = 0, prevHash = '${DEC16_TESTNET.chainIdentity}';
    const fetchImpl = async (url, init) => {
      nodeReqs++;
      const { message, data } = JSON.parse(init.body).params[0];
      if (message === 'getBlockByNumber') return Object.defineProperty(Response.json(blockReply(data.blockNumber, prevHash)), 'url', { value: String(url) });
      throw Error('unexpected ' + message);
    };
    const open = async (e, pc) => {
      const s = await createBuyerServerFromEnv(e, { clock: () => 1700000000000, runtimeDeps: { fetchImpl, now: () => 1700000000000, purchaseConfig: { trustedNode, approvalOrigin, ...pc } } });
      const [a, b] = InMemoryTransport.createLinkedPair(), c = new Client({ name: 't', version: '1' });
      await s.connect(a); await c.connect(b);
      return { call: (n, args) => c.callTool({ name: n, arguments: args }), close: async () => { await c.close(); await s.close(); } };
    };
    const out = {};
    // 1. Plain HTTP -> purchase_https_required on both forms, zero node requests.
    const sHttp = await open(env, { chainRpcUrl: 'http://127.0.0.1:53550/' });
    out.httpListing = (await sHttp.call('dacs_buy', coords)).structuredContent.code;
    out.httpId = (await sHttp.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
    out.httpReqs = nodeReqs;
    await sHttp.close();

    // 2. HTTPS with path -> rpc_endpoint_mismatch on both forms, zero node requests.
    const sPath = await open(env, { chainRpcUrl: 'https://rpc.invalid/v1' });
    out.pathListing = (await sPath.call('dacs_buy', coords)).structuredContent.code;
    out.pathId = (await sPath.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
    out.pathReqs = nodeReqs;
    await sPath.close();

    // 3. Missing DEMOS_DAILY_CAP_DEM -> purchase_limit_invalid on both forms, zero node requests.
    const sCap = await open({ ...env, DEMOS_DAILY_CAP_DEM: '' }, {});
    out.capListing = (await sCap.call('dacs_buy', coords)).structuredContent.code;
    out.capId = (await sCap.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
    out.capReqs = nodeReqs;
    await sCap.close();

    // 4. Malformed recipientAllowlist -> purchase_allowlist_invalid on both forms, zero node requests.
    const sAllow = await open(env, { recipientAllowlist: ['not-an-address'] });
    out.allowListing = (await sAllow.call('dacs_buy', coords)).structuredContent.code;
    out.allowId = (await sAllow.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
    out.allowReqs = nodeReqs;
    await sAllow.close();

    // 5. STOP file -> writes_stopped on both forms, zero node requests.
    writeFileSync(join(dir, 'STOP'), '');
    const sStop = await open(env, {});
    out.stopListing = (await sStop.call('dacs_buy', coords)).structuredContent.code;
    out.stopId = (await sStop.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
    out.stopReqs = nodeReqs;
    await sStop.close();

    // With two faults the earlier gate answers: HTTPS, then the limit, then the allowlist, then the stop file, which is there in every case.
    out.order = [];
    for (const [cap, pc] of [['', { chainRpcUrl: 'http://127.0.0.1:53550/' }], ['', { recipientAllowlist: ['not-an-address'] }], [env.DEMOS_DAILY_CAP_DEM, { recipientAllowlist: ['not-an-address'] }], [env.DEMOS_DAILY_CAP_DEM, {}]]) {
      const s = await open({ ...env, DEMOS_DAILY_CAP_DEM: cap }, pc);
      out.order.push([(await s.call('dacs_buy', coords)).structuredContent.code, (await s.call('dacs_buy', { purchaseId: validId })).structuredContent.code]);
      await s.close();
    }
    out.orderReqs = nodeReqs;
    rmSync(join(dir, 'STOP'));

    // 6. Wrong chain identity at node -> testnet_admission_refused in both MCP representations, zero journal/store files.
    prevHash = '${foreign}';
    const sNode = await open(env, {});
    const nodeRes = await sNode.call('dacs_buy', coords);
    out.nodeRes = { isError: nodeRes.isError, structured: nodeRes.structuredContent, text: JSON.parse(nodeRes.content[0].text) };
    out.filesAfterNode = readdirSync(dir);
    await sNode.close();
    process.stdout.write(JSON.stringify(out));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', activationHook, '--input-type=module', '-e', childScript, JSON.stringify({
    env: h.env, coords, validId, trustedNode, approvalOrigin, listing, dir: h.dir,
  })], { cwd: new URL('../..', import.meta.url), env: { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1' }, timeout: 60_000 });
  const res = JSON.parse(stdout);
  assert.deepEqual([res.httpListing, res.httpId, res.httpReqs], ['purchase_https_required', 'purchase_https_required', 0]);
  assert.deepEqual([res.pathListing, res.pathId, res.pathReqs], ['rpc_endpoint_mismatch', 'rpc_endpoint_mismatch', 0]);
  assert.deepEqual([res.capListing, res.capId, res.capReqs], ['purchase_limit_invalid', 'purchase_limit_invalid', 0]);
  assert.deepEqual([res.allowListing, res.allowId, res.allowReqs], ['purchase_allowlist_invalid', 'purchase_allowlist_invalid', 0]);
  assert.deepEqual([res.stopListing, res.stopId, res.stopReqs], ['writes_stopped', 'writes_stopped', 0]);
  assert.deepEqual([res.order, res.orderReqs], [['purchase_https_required', 'purchase_limit_invalid', 'purchase_allowlist_invalid', 'writes_stopped'].map(code => [code, code]), 0]);
  assert.deepEqual(res.nodeRes, { isError: true, structured: { code: 'testnet_admission_refused' }, text: { code: 'testnet_admission_refused' } });
  assert.deepEqual(res.filesAfterNode.sort(), ['buyer.keystore', 'limits.json']);
});

test('on Node 20.19 the server starts and refuses a Listing without exposing the raw result', async t => {
  const externalNode20 = process.env.DACS_TEST_NODE20;
  const childExec = externalNode20 || process.execPath;
  const h = setup(t);
  const { signedListing } = await import('./fixtures/listing.mjs');
  const listing = signedListing({ validity: { notBefore: 1_600_000_000_000, notAfter: 4_000_000_000_000 } });
  const coords = { listingId: listing.listingId, version: 1, seller: listing.seller.identity.presentedBy };
  const validId = 'pur_' + 'a'.repeat(16);
  const script = `
    const { env, coords, validId, listing, trustedNode, approvalOrigin, simulateOlder } = JSON.parse(process.argv[1]);
    if (simulateOlder) {
      Object.defineProperty(process, 'version', { value: 'v20.20.0' });
      Object.defineProperty(process.versions, 'node', { value: '20.20.0' });
    }
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { createBuyerServerFromEnv } = await import('./src/server.mjs');
    const { record, row } = await import('./test/buyer/fixtures/listing.mjs');
    const blockReply = n => n === 0 ? { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false }
      : n === '0' ? { result: 200, require_reply: false, extra: '', response: { number: 0, hash: '${DEC16_TESTNET.chainIdentity}' } }
      : { result: 200, require_reply: false, extra: '', response: { id: n + 1, number: n, hash: n === 1 ? '${BLOCK_ONE_HASH}' : '${BLOCK_TWO_HASH}', status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {}, content: { previousHash: n === 1 ? '${DEC16_TESTNET.chainIdentity}' : '${BLOCK_ONE_HASH}', timestamp: 1792496197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } } };
    let storageReads = 0, blockReads = 0;
    const fetchImpl = async (url, init) => {
      const target = String(url);
      if (target.startsWith(env.DACS_DIRECTORY_ORIGIN)) {
        if (target.includes('/api/dacs/sellers/')) {
          const claim = listing.seller.identity.presentedBy;
          return Object.defineProperty(Response.json({ identity: { bundleVersion: 1, presentedBy: claim, claims: [{ ref: claim }], presentation: {} }, reputation: {}, deals: [], listings: [row(listing, { catalogObservedAt: 1699999900000 })] }), 'url', { value: target });
        }
        return Object.defineProperty(Response.json({ listings: [] }), 'url', { value: target });
      }
      const { message, data } = JSON.parse(init.body).params[0];
      if (message === 'getBlockByNumber') { blockReads++; return Object.defineProperty(Response.json(blockReply(data.blockNumber)), 'url', { value: target }); }
      if (message === 'getStorageProgram') { storageReads++; return Object.defineProperty(Response.json({ result: 200, response: record(listing) }), 'url', { value: target }); }
      throw Error('unexpected ' + message);
    };
    const server = await createBuyerServerFromEnv(env, { clock: () => 1700000000000, runtimeDeps: { fetchImpl, now: () => 1700000000000, purchaseConfig: { trustedNode, approvalOrigin } } });
    const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 't', version: '1' });
    await server.connect(a); await client.connect(b);
    const search = await client.callTool({ name: 'dacs_search', arguments: {} });
    const first = await client.callTool({ name: 'dacs_get_listing', arguments: coords });
    const blockAfterFirst = blockReads;
    const second = await client.callTool({ name: 'dacs_get_listing', arguments: coords });
    const buyList = await client.callTool({ name: 'dacs_buy', arguments: coords });
    const buyId = await client.callTool({ name: 'dacs_buy', arguments: { purchaseId: validId } });
    await client.close(); await server.close();
    process.stdout.write(JSON.stringify({ version: process.version, searchOk: !search.isError, first, second, storageReads, blockAfterFirst, blockReads, buyList, buyId }));
  `;
  const { stdout } = await promisify(execFile)(childExec, ['--input-type=module', '-e', script, JSON.stringify({
    env: h.env, coords, validId, listing, trustedNode, approvalOrigin, simulateOlder: !externalNode20,
  })], { cwd: new URL('../..', import.meta.url), timeout: 60_000 });
  const r = JSON.parse(stdout);
  assert.match(r.version, /^v20\./);
  assert.equal(r.searchOk, true);
  for (const res of [r.first, r.second]) {
    assert.equal(res.isError, true);
    assert.deepEqual(res.structuredContent, { code: 'buyer_operation_refused' });
    assert.deepEqual(res.content, [{ type: 'text', text: '{"code":"buyer_operation_refused"}' }]);
  }
  assert.equal(r.storageReads, 2, 'each Listing call does its own raw read');
  // A checker that could not be made is not kept, so the second call asks the node exactly as much as the first: one attempt for each call.
  // That a checker which was made is used from then on is shown by the tests of the two ports and of the dead node above.
  assert.ok(r.blockAfterFirst > 2, 'the first call read the chain and tried to make the display checker');
  assert.equal(r.blockReads, 2 * r.blockAfterFirst, 'one attempt to make the display checker for each call');
  assert.equal(r.buyList.isError, true);
  assert.equal(r.buyList.structuredContent.code, 'runtime_unsupported');
  assert.equal(r.buyId.isError, true);
  assert.equal(r.buyId.structuredContent.code, 'runtime_unsupported');
});

test('registered status follows live heldStep before publication, on unmatched hold, and after close; seams preserve identities and concurrent buys share one factory', async t => {
  const h = setup(t);
  const { signedListing } = await import('./fixtures/listing.mjs');
  const { world: reconcileWorld } = await import('./reconcile-fixture.mjs');
  const DAY = 86_400_000;
  const listing = signedListing({ validity: { notBefore: 1_600_000_000_000, notAfter: 4_000_000_000_000 } });
  const coords = { listingId: listing.listingId, version: 1, seller: listing.seller.identity.presentedBy };

  // Build a real unmatched-reservation hold on a real store & journal, then drive registered dacs_purchase_status through server.mjs.
  const w = await reconcileWorld(t);
  const heldId = await w.buy('held');
  writeFileSync(w.keystorePath, JSON.stringify({ version: 1, address: w.wallet.address }));
  w.clock.offset += DAY;
  w.ledger.rollover = () => { throw Error('stopped'); };
  await assert.rejects(w.locked(owner => w.lanes.rolloverIfDue(owner, { purchaseId: heldId, moveId: 'day-two' })), { message: 'stopped' });
  await w.start();
  await w.run();
  assert.equal(w.reconciliation.heldStep(heldId), 'unmatched-reservation');
  writeFileSync(join(w.dir, 'limits.json'), readFileSync(join(h.dir, 'limits.json')));
  const wEnv = { ...h.env, DEMOS_STATE_DIR: w.dir, DEMOS_KEYSTORE: w.keystorePath };

  const activationHook = new URL('../helpers/activation-hook.mjs', import.meta.url).href;
  const child = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { Client } from '@modelcontextprotocol/sdk/client/index.js';
    import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
    import { stepFeeCeilings } from './src/fee-ceilings.mjs';
    const { env, coords, heldId, trustedNode, approvalOrigin } = JSON.parse(process.argv[1]);
    let factoryCreates = 0, getCalls = 0, closeCalls = 0, published = false, closed = false, capturedSeams = null, createdFactory = null;
    const adapterCalls = [];
    const fakeAdapter = {
      async buy(arg) { adapterCalls.push(['buy', this === fakeAdapter, arg]); return { purchaseId: heldId, outcome: { class: 'progress', code: 'purchase_in_progress', retry: 'resume', transportInvoked: false }, status: 'agreement_pending', stage: 'identity', approvals: { 1: 'open', 2: 'none' }, labels: { network: 'unbound', status: "Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller's finalized commitment is read back and you approve the payment." }, next: 'resume', message: null }; },
      async resume(arg) { adapterCalls.push(['resume', this === fakeAdapter, arg]); return { purchaseId: heldId, outcome: { class: 'unknown', code: 'agreement_pending', retry: 'resume', transportInvoked: null }, status: 'agreement_pending', stage: 'agreement-signing', approvals: { 1: 'approved', 2: 'none' }, labels: { network: 'unbound', status: "Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller's finalized commitment is read back and you approve the payment." }, next: 'resume', message: null }; },
      async status() { throw Error('adapter.status must not be called'); },
    };
    const runtimeUrl = new URL('./src/runtime.mjs', import.meta.url).href;
    globalThis.__OBSERVE_FACTORY__ = (real, cfg, seams) => {
      factoryCreates++;
      capturedSeams = seams;
      createdFactory = Object.freeze({
        async get() { getCalls++; published = true; return { adapter: fakeAdapter, reconciliation: { heldStep: id => id === heldId ? 'unmatched-reservation' : null }, readers: {} }; },
        async close() { closeCalls++; closed = true; published = false; },
        built: () => published && !closed,
        heldStep: id => (published && !closed && id === heldId ? 'unmatched-reservation' : null),
      });
      return createdFactory;
    };
    const hook = registerHooks({
      resolve(spec, ctx, next) {
        if (ctx.parentURL?.endsWith('/src/server.mjs') && spec === './runtime.mjs') return { url: runtimeUrl + '?wrap-factory', shortCircuit: true };
        return next(spec, ctx);
      },
      load(url, ctx, next) {
        if (!url.endsWith('?wrap-factory')) return next(url, ctx);
        return { format: 'module', shortCircuit: true, source: \`
          import * as real from '\${runtimeUrl}';
          export * from '\${runtimeUrl}';
          export const createPurchaseFactory = (cfg, seams) => globalThis.__OBSERVE_FACTORY__(real.createPurchaseFactory, cfg, seams);
        \` };
      },
    });
    const { createBuyerServerFromEnv, stopWithClient } = await import('./src/server.mjs');
    const { writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const customClock = () => 1_700_000_000_000;
    const customFetch = async () => { throw Error('unexpected fetch'); };
    const customTerminal = { acquire: () => { throw Error('terminal'); } };
    // 0. Pre-get gates (HTTPS, daily limit, allowlist, stop) refuse BEFORE createPurchaseFactory is ever called (factoryCreates stays 0).
    for (const [eMod, pcMod, expectedCode, stopFile] of [
      [{}, { chainRpcUrl: 'http://127.0.0.1:53550/' }, 'purchase_https_required', false],
      [{ DEMOS_DAILY_CAP_DEM: '' }, {}, 'purchase_limit_invalid', false],
      [{}, { recipientAllowlist: ['bad'] }, 'purchase_allowlist_invalid', false],
      [{}, {}, 'writes_stopped', true],
    ]) {
      if (stopFile) writeFileSync(join(env.DEMOS_STATE_DIR, 'STOP'), '');
      try {
        const gs = await createBuyerServerFromEnv({ ...env, ...eMod }, { clock: customClock, terminal: customTerminal, runtimeDeps: { fetchImpl: customFetch, now: customClock, purchaseConfig: { trustedNode, approvalOrigin, ...pcMod } } });
        const [ga, gb] = InMemoryTransport.createLinkedPair(), gc = new Client({ name: 'g', version: '1' });
        await gs.connect(ga); await gc.connect(gb);
        assert.equal((await gc.callTool({ name: 'dacs_buy', arguments: coords })).structuredContent.code, expectedCode);
        const saved = (await gc.callTool({ name: 'dacs_buy', arguments: { purchaseId: heldId } })).structuredContent;
        // While the limit refuses, a saved purchase is shown as it is saved. Every other gate gives its refusal.
        if (expectedCode === 'purchase_limit_invalid') assert.deepEqual([saved.code, saved.purchaseId, saved.labels.verification], [undefined, heldId, 'Saved record only. Not verified.']);
        else assert.equal(saved.code, expectedCode);
        assert.equal(factoryCreates, 0, expectedCode + ' must not call createPurchaseFactory');
        await gc.close(); await gs.close();
      } finally { if (stopFile) rmSync(join(env.DEMOS_STATE_DIR, 'STOP')); }
    }
    const server = await createBuyerServerFromEnv(env, { clock: customClock, terminal: customTerminal, runtimeDeps: { fetchImpl: customFetch, now: customClock, purchaseConfig: { trustedNode, approvalOrigin } } });
    const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 't', version: '1' });
    await server.connect(a); await client.connect(b);
    const call = (name, args) => client.callTool({ name, arguments: args });

    // 1. Before publication: status reads normally (verified: false) without calling factory.get().
    const before = await call('dacs_purchase_status', { purchaseId: heldId });
    const beforeCounts = { factoryCreates, getCalls };

    // 2. Two concurrent buys trigger one factory creation and publish unmatched hold.
    const [buy1, buy2] = await Promise.all([call('dacs_buy', coords), call('dacs_buy', coords)]);
    const seamsOk = capturedSeams !== null
      && capturedSeams.clock.now === customClock
      && capturedSeams.fetchImpl === customFetch
      && capturedSeams.directoryFetchImpl === customFetch
      && capturedSeams.chainFetchImpl === customFetch
      && capturedSeams.terminal === customTerminal
      && capturedSeams.stopWithClient === stopWithClient
      && typeof capturedSeams.getListing === 'function'
      && capturedSeams.disconnect?.signal instanceof AbortSignal
      && capturedSeams.stepFeeCeilings === stepFeeCeilings;

    // 3. ID-only resume through server delegate preserves receiver and exact {purchaseId}.
    const resumed = await call('dacs_buy', { purchaseId: heldId });

    // 4. While published and held: status returns purchase_held_unmatched with exact text and transportInvoked: null, zero extra get() calls.
    const getBeforeDuring = getCalls;
    const during = await call('dacs_purchase_status', { purchaseId: heldId });
    const getAfterDuring = getCalls;

    // 5. After closing the factory with the server delegate retained, status maps normally again (verified: false) without calling get().
    await createdFactory.close();
    const afterClose = await call('dacs_purchase_status', { purchaseId: heldId });
    const getAfterClose = getCalls, closedByTest = closeCalls;
    await server.close();
    const closedByServer = closeCalls - closedByTest;
    await client.close();
    hook.deregister();
    process.stdout.write(JSON.stringify({
      before: before.structuredContent, beforeCounts, factoryCreates, getCalls, closedByServer, seamsOk,
      buy1Ok: !buy1.isError, buy2Ok: !buy2.isError, resumedOk: !resumed.isError, adapterCalls,
      during: during.structuredContent, afterClose: afterClose.structuredContent, getBeforeDuring, getAfterDuring, getAfterClose,
    }));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', activationHook, '--input-type=module', '-e', child, JSON.stringify({
    env: wEnv, coords, heldId, trustedNode, approvalOrigin,
  })], { cwd: new URL('../..', import.meta.url), env: { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1' }, timeout: 60_000 });
  const r = JSON.parse(stdout);
  assert.deepEqual(r.beforeCounts, { factoryCreates: 0, getCalls: 0 });
  assert.equal(r.before.verified, false);
  assert.notEqual(r.before.outcome.code, 'purchase_held_unmatched');
  assert.equal(r.factoryCreates, 1);
  assert.equal(r.seamsOk, true);
  assert.equal(r.buy1Ok, true);
  assert.equal(r.buy2Ok, true);
  assert.equal(r.resumedOk, true);
  assert.deepEqual(r.adapterCalls, [
    ['buy', true, { ...coords, newPurchase: false }],
    ['buy', true, { ...coords, newPurchase: false }],
    ['resume', true, { purchaseId: heldId }],
  ]);
  assert.equal(r.getAfterDuring, r.getBeforeDuring, 'status never calls factory.get()');
  assert.equal(r.getAfterClose, r.getBeforeDuring, 'status after close never calls factory.get()');
  assert.equal(r.during.verified, false);
  assert.deepEqual(r.during.outcome, { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null });
  assert.equal(r.during.next, 'none');
  assert.equal(r.during.message, 'This purchase is held, because the records about it on this computer do not match. Nothing more is signed or sent for it, and any amount still reserved for it stays reserved. Keep the records and see "Limits and cost" in the buyer guide. Do not buy it again.');
  assert.equal(r.afterClose.verified, false);
  assert.notEqual(r.afterClose.outcome.code, 'purchase_held_unmatched');
  // Its amounts are reserved the whole time, and the text of the hold says so itself.
  for (const view of [r.before, r.afterClose]) assert.equal(view.message, 'The reserved amount still counts toward the daily limit of the day it is counted for.');
  assert.equal(r.closedByServer, 2, 'the end of the connection and the close of the server each close the factory');
});

/** A child whose purchase factory is a stand-in with this `close`. The client leaves after a purchase call, or `early`: while that call still loads.
 * With `display` the stand-in is the checker of a shown Listing, and the client leaves after it asked for one. */
async function clientLeaves(h, { early = false, fails = false, display = false } = {}) {
  const coords = { listingId: 'report', version: 1, seller: 'did:demos:agent:' + 'c'.repeat(64) };
  const child = `
    import { registerHooks } from 'node:module';
    import { Client } from '@modelcontextprotocol/sdk/client/index.js';
    import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
    const { env, coords, early, fails, display, trustedNode, approvalOrigin } = JSON.parse(process.argv[1]);
    const at = name => new URL('./src/' + name, import.meta.url).href, loading = Promise.withResolvers(), gate = Promise.withResolvers();
    const seen = { creates: 0, closes: 0 };
    globalThis.__LEAVE__ = { gate: gate.promise, create() {
      seen.creates++;
      let closed = false;
      return { heldStep: () => null, built: () => !closed,
        async get() { if (closed) throw Object.assign(Error('closed'), { code: 'purchase_composition_closed' }); return { adapter: { async buy() { throw Object.assign(Error('stopped here'), { code: 'writes_stopped' }); }, async resume() {} } }; },
        async ready() { return { verifier: { async verify() { throw Object.assign(Error('profile_not_admitted'), { code: 'profile_not_admitted' }); } } }; },
        async close() { seen.closes++; closed = true; if (fails) throw Object.assign(Error('PRIVATE_MESSAGE', { cause: Error('PRIVATE_PATH /somewhere/buyer.keystore') }), { code: 'purchase_close_incomplete' }); } };
    } };
    registerHooks({
      resolve(spec, ctx, next) {
        if (ctx.parentURL === at('server.mjs') && ['./runtime.mjs', './fee-ceilings.mjs', ...(display ? ['./listing.mjs'] : [])].includes(spec)) return { url: at(spec.slice(2)) + '?stand-in', shortCircuit: true };
        return next(spec, ctx);
      },
      load(url, ctx, next) {
        if (!url.endsWith('?stand-in')) return next(url, ctx);
        const real = JSON.stringify(url.replace('?stand-in', ''));
        if (url.includes('fee-ceilings')) { loading.resolve(); return { format: 'module', shortCircuit: true, source: 'await globalThis.__LEAVE__.gate; export * from ' + real }; }
        if (url.includes('listing')) return { format: 'module', shortCircuit: true, source: 'export * from ' + real + '; export const createListingVerifier = () => ({ getListing: async () => ({ verified: true, purchasable: true }) });' };
        return { format: 'module', shortCircuit: true, source: 'export * from ' + real + '; export const ' + (display ? 'createDisplayListingVerifier' : 'createPurchaseFactory') + ' = () => globalThis.__LEAVE__.create();' };
      },
    });
    const { createBuyerServerFromEnv } = await import('./src/server.mjs');
    const server = await createBuyerServerFromEnv(env, { runtimeDeps: { fetchImpl: async () => { throw Error('unexpected fetch'); }, purchaseConfig: { trustedNode, approvalOrigin } } });
    const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 't', version: '1' });
    await server.connect(a); await client.connect(b);
    const asked = client.callTool({ name: display ? 'dacs_get_listing' : 'dacs_buy', arguments: coords }).then(({ structuredContent }) => structuredContent.code ?? structuredContent.purchasable, () => 'gone');
    if (!display) await loading.promise;
    if (!early) { gate.resolve(); seen.answer = await asked; }
    await client.close();
    seen.before = seen.closes;
    gate.resolve();
    seen.answer = await asked;
    for (let left = 200; left && !seen.closes; left--) await new Promise(resolve => setTimeout(resolve, 10));
    await new Promise(resolve => setImmediate(resolve));
    process.stdout.write(JSON.stringify(seen));
  `;
  const activationHook = new URL('../helpers/activation-hook.mjs', import.meta.url).href;
  return promisify(execFile)(process.execPath, ['--import', activationHook, '--input-type=module', '-e', child, JSON.stringify({ env: h.env, coords, early, fails, display, trustedNode, approvalOrigin })],
    { cwd: new URL('../..', import.meta.url), env: { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1' }, timeout: 60_000 }).then(({ stdout, stderr }) => ({ exit: 0, stdout, stderr }), ({ code, stdout, stderr }) => ({ exit: code, stdout, stderr }));
}

test('a client that leaves while a purchase is loading leaves no factory behind, and a close that fails leaves only its code and the exit code', async t => {
  const h = setup(t), closeLines = stderr => stderr.split('\n').filter(line => line.includes('close')).filter(line => !line.includes('dacs_buy'));
  // Nothing is made for a client that left while the call was loading, so there is nothing that could fail to close.
  for (const fails of [false, true]) {
    const early = await clientLeaves(h, { early: true, fails });
    assert.equal(early.exit, 0, early.stderr);
    assert.deepEqual(JSON.parse(early.stdout), { creates: 0, closes: 0, answer: 'gone', before: 0 });
    assert.deepEqual(closeLines(early.stderr), []);
  }

  const good = await clientLeaves(h), bad = await clientLeaves(h, { fails: true }), seen = { creates: 1, closes: 1, answer: 'writes_stopped', before: 1 };
  assert.equal(good.exit, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout), seen);
  assert.doesNotMatch(good.stderr, /purchase_close_incomplete/);

  assert.equal(bad.stderr.includes('PRIVATE'), false, bad.stderr);
  assert.deepEqual(closeLines(bad.stderr), ['dacs-buyer close: purchase_close_incomplete']);
  assert.equal(bad.exit, 1);
  assert.deepEqual(JSON.parse(bad.stdout), seen);
});

test('a checker of shown Listings is closed when the client leaves, and a close that fails leaves only its code and the exit code', async t => {
  const h = setup(t), [good, bad] = await Promise.all([false, true].map(fails => clientLeaves(h, { display: true, fails }))), seen = { creates: 1, closes: 1, answer: false, before: 1 };
  assert.deepEqual([good.exit, JSON.parse(good.stdout)], [0, seen], good.stderr);
  assert.doesNotMatch(good.stderr, /dacs-buyer/);

  assert.equal(bad.stderr.includes('PRIVATE'), false, bad.stderr);
  assert.deepEqual(bad.stderr.split('\n').filter(line => line.includes('dacs-buyer') || line.includes('close')), ['dacs-buyer close: purchase_close_incomplete']);
  assert.deepEqual([bad.exit, JSON.parse(bad.stdout)], [1, seen]);
});

test('outside the Node versions of the purchase store dacs_buy refuses before the node is asked or a file is written', async t => {
  const h = setup(t), { plainRefusal } = await import('../../src/outcomes.mjs'), purchaseId = 'pur_' + 'a'.repeat(16);
  const coords = { listingId: 'report', version: 1, seller: 'did:demos:agent:' + 'c'.repeat(64) };
  const child = `
    import { readdirSync, rmSync, writeFileSync } from 'node:fs';
    import { Client } from '@modelcontextprotocol/sdk/client/index.js';
    import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
    import { createBuyerServerFromEnv } from './src/server.mjs';
    const { env, forms, versions, blocks, trustedNode, approvalOrigin } = JSON.parse(process.argv[1]), rows = [];
    let asked = 0;
    const fetchImpl = async (url, init) => { asked++; return Object.defineProperty(Response.json(blocks[JSON.parse(init.body).params[0].data?.blockNumber] ?? {}), 'url', { value: String(url) }); };
    for (const [version, isStopped] of versions) {
      if (isStopped) writeFileSync(env.DEMOS_STATE_DIR + '/STOP', '');
      Object.defineProperty(process, 'version', { value: 'v' + version, configurable: true });
      Object.defineProperty(process.versions, 'node', { value: version, configurable: true });
      const server = await createBuyerServerFromEnv(env, { clock: () => 1700000000000, runtimeDeps: { fetchImpl, now: () => 1700000000000, purchaseConfig: { trustedNode, approvalOrigin } } });
      const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 't', version: '1' });
      await server.connect(a); await client.connect(b);
      const answers = [];
      for (const form of forms) answers.push((await client.callTool({ name: 'dacs_buy', arguments: form })).structuredContent);
      await client.close(); await server.close();
      if (isStopped) rmSync(env.DEMOS_STATE_DIR + '/STOP');
      rows.push({ version, answers, asked, files: readdirSync(env.DEMOS_STATE_DIR).sort() });
    }
    process.stdout.write(JSON.stringify(rows));
  `;
  const older = ['20.19.0', '22.12.9', '22.13.0', '22.22.1', '23.4.0', '24.0.0', '24.14.9', '25.0.0', '26.1.0'], current = ['22.22.2', '24.15.0'];
  const activationHook = new URL('../helpers/activation-hook.mjs', import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', activationHook, '--input-type=module', '-e', child, JSON.stringify({
    env: h.env, forms: [coords, { purchaseId }], versions: [...older.map(version => [version, false]), ...current.map(version => [version, true])], trustedNode, approvalOrigin,
    blocks: [0, 1, 2].map(number => blockReply(number, DEC16_TESTNET.chainIdentity)),
  })], { cwd: new URL('../..', import.meta.url), env: { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1' }, timeout: 60_000 });
  const rows = JSON.parse(stdout);
  // The sentence leaves only with the mark that it was refused before any approval.
  const refused = { code: 'runtime_unsupported', message: plainRefusal('runtime_unsupported') };
  for (const version of older) assert.deepEqual(rows.find(row => row.version === version), { version, answers: [refused, refused], asked: 0, files: ['buyer.keystore', 'limits.json'] }, version);
  // The control: a supported version passes this gate and meets the stop file, the last gate.
  for (const version of current) assert.deepEqual(rows.find(row => row.version === version), { version, answers: [{ code: 'writes_stopped' }, { code: 'writes_stopped' }], asked: 0, files: ['buyer.keystore', 'limits.json'] }, version);
});

test('close during the window before activePort is set still closes the shared transport port', async t => {
  const h = setup(t), cfg = await h.factoryConfig();
  let closing = null, block1Seen = 0, closedBeforePort = false, isSettled = false, turns = 0;
  const baseFetch = h.options.fetchImpl;
  const waitForJournal = () => {
    // The waiter holds back every timer and file answer, so it ends with the build, and after a fixed number of turns in any case.
    if (isSettled || ++turns > 200_000) return;
    // Once wallet-journal.sqlite exists and the lock is released, durableJournal is registered on closer and activePort is not yet set.
    if (existsSync(h.key + '.wallet-journal.sqlite') && !existsSync(h.key + '.purchase-lock')) {
      closedBeforePort = block1Seen === 1;
      closing = factory.close();
      return;
    }
    queueMicrotask(waitForJournal);
  };
  const fetchImpl = async (url, init) => {
    const parsed = JSON.parse(init.body), { message, data } = parsed.params[0];
    const reply = await baseFetch(url, init);
    // Right after admission's block 1 reply returns, construct() awaits wallet/store/durableJournal before setting activePort.
    if (message === 'getBlockByNumber' && data.blockNumber === 1 && ++block1Seen === 1) {
      queueMicrotask(waitForJournal);
    }
    return reply;
  };
  const sharedPort = listingPortFor(cfg, h.factorySeams({ fetchImpl }));
  const factory = createPurchaseFactory(cfg, h.factorySeams({ fetchImpl }));
  const building = factory.get(), ended = () => { isSettled = true; };
  building.then(ended, ended);
  await assert.rejects(building, { code: 'purchase_composition_closed' });
  assert.ok(closing && closedBeforePort, 'close() fired after durableJournal opened and before activePort was set');
  await closing;
  await assert.rejects(sharedPort.ready(), { code: 'purchase_composition_closed' });
  assert.equal(factory.built(), false);
  assert.equal(readdirSync(h.dir).includes('buyer.keystore.purchase-lock'), false);
});

function snapshotTree(root) {
  const out = {};
  for (const name of readdirSync(root).sort()) {
    const full = join(root, name);
    try { out[name] = readFileSync(full, 'base64'); } catch (e) { out[name] = `entry:${e.code}`; }
  }
  return out;
}

test('a missing, unreadable, malformed, zero or relative daily limit refuses every purchase and creates nothing', async t => {
  const fixedMs = 1_700_000_000_000;
  const fixedNow = () => new Date(fixedMs);
  const limitJson = (dailyCapOs, extra = {}) => JSON.stringify({ version: 1, dailyCapOs: String(dailyCapOs), setAt: fixedNow().toISOString(), ...extra }) + '\n';
  const freshDir = (prefix) => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    return d;
  };
  const assertNoPathLeak = (error, paths) => {
    for (const p of paths) assert.ok(!error.message.includes(p), `refusal message leaked path ${p}: ${error.message}`);
  };

  // Missing, non-bigint or negative dailyCapOs, and missing/relative stateDir refuse purchase_limit_invalid and create nothing.
  {
    const h = setup(t), base = await h.factoryConfig();
    const before = snapshotTree(h.dir);
    for (const dailyCapOs of [undefined, '100', 100, -1n]) {
      assert.throws(() => assertDailyLimit({ stateDir: h.dir, keystorePath: h.key, dailyCapOs }, fixedNow), error => {
        assert.equal(error.code, 'purchase_limit_invalid');
        assertNoPathLeak(error, [h.dir, h.key]);
        return true;
      });
      await assert.rejects(createPurchaseFactory({ ...base, dailyCapOs }, h.factorySeams()).get(), { code: 'purchase_limit_invalid' });
    }
    for (const stateDir of [undefined, '', 'state', './state']) {
      assert.throws(() => assertDailyLimit({ stateDir, keystorePath: h.key, dailyCapOs: 10n ** 9n }, fixedNow), error => {
        assert.equal(error.code, 'purchase_limit_invalid');
        assert.equal(error.message, 'purchase_limit_invalid');
        return true;
      });
    }
    assert.deepEqual(snapshotTree(h.dir), before);
    h.untouched();
  }

  // Absent spend files pass preview and create zero files, folders, locks or registrations; refusals also create nothing.
  {
    const stateDir = freshDir('daily-absent-state-'), ksDir = freshDir('daily-absent-ks-');
    const keystorePath = join(ksDir, 'buyer.keystore');
    writeFileSync(keystorePath, JSON.stringify({ version: 1, address: BUYER_ADDRESS }));
    writeFileSync(join(stateDir, 'limits.json'), limitJson(100n * 10n ** 9n));
    const stateBefore = snapshotTree(stateDir), ksBefore = snapshotTree(ksDir);
    assert.equal(assertDailyLimit({ stateDir, keystorePath, dailyCapOs: 100n * 10n ** 9n }, fixedNow), undefined);
    assert.deepEqual(snapshotTree(stateDir), stateBefore);
    assert.deepEqual(snapshotTree(ksDir), ksBefore);
    // Refusal (zero cap) also creates nothing.
    assert.throws(() => assertDailyLimit({ stateDir, keystorePath, dailyCapOs: 0n }, fixedNow), { code: 'purchase_budget_cap_exceeded' });
    assert.deepEqual(snapshotTree(stateDir), stateBefore);
    assert.deepEqual(snapshotTree(ksDir), ksBefore);
  }

  // Missing, unreadable, malformed limits.json, malformed dailyPurchases, and effective zero limit (both configured 0 and limits.json 0).
  {
    const stateDir = freshDir('daily-limits-'), keystorePath = join(stateDir, 'buyer.keystore');
    writeFileSync(keystorePath, JSON.stringify({ version: 1, address: BUYER_ADDRESS }));
    // Missing limits.json, and a state folder that is not there.
    assert.throws(() => assertDailyLimit({ stateDir: join(stateDir, 'none'), keystorePath, dailyCapOs: 10n ** 9n }, fixedNow), { code: 'purchase_limit_missing', message: 'purchase_limit_missing' });
    assert.throws(() => assertDailyLimit({ stateDir, keystorePath, dailyCapOs: 10n ** 9n }, fixedNow), error => {
      assert.equal(error.code, 'purchase_limit_missing');
      assertNoPathLeak(error, [stateDir]);
      return true;
    });
    // Malformed JSON, unknown version, and malformed dailyPurchases.
    for (const content of ['{bad json', JSON.stringify({ version: 2, dailyCapOs: '10', setAt: fixedNow().toISOString() }),
      limitJson(10n ** 9n, { dailyPurchases: -1 }), limitJson(10n ** 9n, { dailyPurchases: '0' })]) {
      writeFileSync(join(stateDir, 'limits.json'), content);
      assert.throws(() => assertDailyLimit({ stateDir, keystorePath, dailyCapOs: 10n ** 9n }, fixedNow), error => {
        assert.equal(error.code, 'purchase_limit_damaged');
        assertNoPathLeak(error, [stateDir]);
        return true;
      });
    }
    // Effective zero via limits.json = "0" with nonzero configured cap.
    writeFileSync(join(stateDir, 'limits.json'), limitJson(0n));
    assert.throws(() => assertDailyLimit({ stateDir, keystorePath, dailyCapOs: 10n ** 9n }, fixedNow), { code: 'purchase_budget_cap_exceeded' });
    // Effective zero via configured dailyCapOs = 0n with nonzero limits.json.
    writeFileSync(join(stateDir, 'limits.json'), limitJson(10n ** 9n));
    assert.throws(() => assertDailyLimit({ stateDir, keystorePath, dailyCapOs: 0n }, fixedNow), { code: 'purchase_budget_cap_exceeded' });
    // Unreadable limits.json (when non-root).
    if (process.getuid?.() !== 0) {
      const limitsPath = join(stateDir, 'limits.json');
      chmodSync(limitsPath, 0o000);
      t.after(() => { try { chmodSync(limitsPath, 0o600); } catch {} });
      assert.throws(() => assertDailyLimit({ stateDir, keystorePath, dailyCapOs: 10n ** 9n }, fixedNow), error => {
        assert.equal(error.code, 'purchase_limit_damaged');
        assertNoPathLeak(error, [stateDir]);
        return true;
      });
      chmodSync(limitsPath, 0o600);
    }
  }

  // The factory gives the same three codes, before any node request.
  for (const [code, change] of [['purchase_limit_missing', file => rmSync(file)], ['purchase_limit_damaged', file => writeFileSync(file, '{broken')], ['purchase_budget_cap_exceeded', file => writeFileSync(file, limitJson(0n))]]) {
    const h = setup(t), factory = createPurchaseFactory(await h.factoryConfig(), h.factorySeams());
    change(join(h.dir, 'limits.json'));
    const before = snapshotTree(h.dir);
    await assert.rejects(factory.get(), { code, message: code });
    assert.deepEqual([snapshotTree(h.dir), h.requests, factory.built()], [before, [], false], code);
  }

  // Corrupt, unknown-version, unreadable and broken-symlink spend ledgers (legacy, buyer and registered peer) refuse purchase_limit_invalid.
  {
    const h = setup(t), base = await h.factoryConfig();
    const buyerDir = `${realpathSync(h.key)}.purchase-budget`;
    const peerDir = join(h.dir, 'peer.keystore.purchase-budget');
    mkdirSync(buyerDir, { mode: 0o700 });
    mkdirSync(peerDir, { mode: 0o700 });
    writeFileSync(join(h.dir, 'purchase-budgets.json'), JSON.stringify({ version: 1, directories: [peerDir] }));
    const validLedger = JSON.stringify({ version: 1, days: {} });
    const files = [join(h.dir, 'spend-ledger.json'), join(buyerDir, 'spend-ledger.json'), join(peerDir, 'spend-ledger.json')];
    for (const target of files) {
      for (const f of files) writeFileSync(f, validLedger);
      // Malformed JSON and unknown version.
      for (const corrupt of ['{broken', JSON.stringify({ version: 99, days: {} })]) {
        writeFileSync(target, corrupt);
        assert.throws(() => assertDailyLimit({ stateDir: h.dir, keystorePath: h.key, dailyCapOs: 0n }, fixedNow), error => {
          // Preview runs before zero check so damaged spend file refuses purchase_limit_invalid even when dailyCapOs is 0n.
          assert.equal(error.code, 'purchase_limit_invalid');
          assertNoPathLeak(error, [h.dir, buyerDir, peerDir]);
          return true;
        });
        await assert.rejects(createPurchaseFactory(base, h.factorySeams()).get(), { code: 'purchase_limit_invalid' });
      }
      // Broken symlink in place of spend file is unreadable, never absent.
      rmSync(target);
      symlinkSync(join(h.dir, 'does-not-exist-target'), target);
      assert.throws(() => assertDailyLimit({ stateDir: h.dir, keystorePath: h.key, dailyCapOs: 10n ** 9n }, fixedNow), { code: 'purchase_limit_invalid' });
      rmSync(target);
      // Unreadable file (chmod 000) when non-root.
      if (process.getuid?.() !== 0) {
        writeFileSync(target, validLedger);
        chmodSync(target, 0o000);
        t.after(() => { try { chmodSync(target, 0o600); } catch {} });
        assert.throws(() => assertDailyLimit({ stateDir: h.dir, keystorePath: h.key, dailyCapOs: 10n ** 9n }, fixedNow), { code: 'purchase_limit_invalid' });
        chmodSync(target, 0o600);
      }
      writeFileSync(target, validLedger);
    }
    // Removing search right on buyer budget directory refuses purchase_limit_invalid.
    if (process.getuid?.() !== 0) {
      chmodSync(buyerDir, 0o600);
      t.after(() => { try { chmodSync(buyerDir, 0o700); } catch {} });
      assert.throws(() => assertDailyLimit({ stateDir: h.dir, keystorePath: h.key, dailyCapOs: 10n ** 9n }, fixedNow), { code: 'purchase_limit_invalid' });
      chmodSync(buyerDir, 0o700);
    }
    assert.deepEqual(h.requests, []);
  }

  // Combined debits across legacy and buyer ledgers: exact limit passes, cap - 1 OS refuses, and factory forwards clock.now() as () => Date.
  {
    const h = setup(t);
    const buyerDir = `${realpathSync(h.key)}.purchase-budget`;
    const legacy = new SpendLedger(h.dir, 100n * 10n ** 9n, fixedNow);
    const buyer = new SpendLedger(buyerDir, 100n * 10n ** 9n, fixedNow, h.dir);
    legacy.reserve({ priceOs: 30n, networkFeeOs: 0n, storageFeeOs: 0n }, 'legacy-1');
    buyer.reserveKeyed(JSON.stringify(['pur_1', 'payment']), { priceOs: 70n, networkFeeOs: 0n, storageFeeOs: 0n });
    // Combined spent on 2023-11-14 is 100 OS. At cap 100n preview passes; at 99n it refuses.
    assert.equal(assertDailyLimit({ stateDir: h.dir, keystorePath: h.key, dailyCapOs: 100n }, fixedNow), undefined);
    assert.throws(() => assertDailyLimit({ stateDir: h.dir, keystorePath: h.key, dailyCapOs: 99n }, fixedNow), { code: 'purchase_budget_cap_exceeded' });
    // Factory passes () => new Date(clock.now()) so the 2023-11-14 debit is caught even though wall clock is another day.
    const cfg = { ...(await h.factoryConfig()), dailyCapOs: 99n };
    await assert.rejects(createPurchaseFactory(cfg, h.factorySeams()).get(), { code: 'purchase_budget_cap_exceeded' });
    assert.deepEqual(h.requests, []);
  }

  // Symlink keystore uses realpathSync: corrupt ledger beside target refuses, corrupt ledger beside link does not; a dangling link refuses with a closed code and keeps ENOENT as its cause.
  {
    const stateDir = freshDir('daily-sym-state-'), targetDir = freshDir('daily-sym-target-'), linkDir = freshDir('daily-sym-link-');
    writeFileSync(join(stateDir, 'limits.json'), limitJson(100n * 10n ** 9n));
    const targetKs = join(targetDir, 'real.keystore'), linkKs = join(linkDir, 'alias.keystore');
    writeFileSync(targetKs, JSON.stringify({ version: 1, address: BUYER_ADDRESS }));
    symlinkSync(targetKs, linkKs);
    // Corrupt ledger beside link only -> ignored (passes).
    mkdirSync(`${linkKs}.purchase-budget`, { mode: 0o700 });
    writeFileSync(join(`${linkKs}.purchase-budget`, 'spend-ledger.json'), '{corrupt');
    assert.equal(assertDailyLimit({ stateDir, keystorePath: linkKs, dailyCapOs: 10n ** 9n }, fixedNow), undefined);
    // Corrupt ledger beside real target -> refuses purchase_limit_invalid.
    mkdirSync(`${targetKs}.purchase-budget`, { mode: 0o700 });
    writeFileSync(join(`${targetKs}.purchase-budget`, 'spend-ledger.json'), '{corrupt');
    assert.throws(() => assertDailyLimit({ stateDir, keystorePath: linkKs, dailyCapOs: 10n ** 9n }, fixedNow), { code: 'purchase_limit_invalid' });
    // Missing keystore file and dangling keystore symlink refuse with a closed code, leak no path, and keep ENOENT as cause.
    const missingKs = join(targetDir, 'missing.keystore');
    const danglingKs = join(linkDir, 'dangling.keystore');
    symlinkSync(missingKs, danglingKs);
    for (const badKs of [missingKs, danglingKs]) {
      assert.throws(() => assertDailyLimit({ stateDir, keystorePath: badKs, dailyCapOs: 10n ** 9n }, fixedNow), error => {
        assert.equal(error.code, 'keystore_address_unavailable');
        assert.equal(error.message, 'keystore_address_unavailable');
        assertNoPathLeak(error, [targetDir, linkDir, 'missing.keystore', 'dangling.keystore']);
        assert.equal(error.cause?.code, 'ENOENT');
        return true;
      });
    }
  }

  // Damaged purchase-budgets.json preserves purchase_budget_reconciliation_required (never mapped to purchase_limit_invalid).
  {
    const stateDir = freshDir('daily-badlist-'), keystorePath = join(stateDir, 'buyer.keystore');
    writeFileSync(keystorePath, JSON.stringify({ version: 1, address: BUYER_ADDRESS }));
    writeFileSync(join(stateDir, 'limits.json'), limitJson(100n * 10n ** 9n));
    writeFileSync(join(stateDir, 'purchase-budgets.json'), '{broken-list');
    assert.throws(() => assertDailyLimit({ stateDir, keystorePath, dailyCapOs: 10n ** 9n }, fixedNow), error => {
      assert.equal(error.code, 'purchase_budget_reconciliation_required');
      assert.equal(error.message, 'purchase_budget_reconciliation_required');
      assertNoPathLeak(error, [stateDir]);
      return true;
    });
  }

  // Damaged legacy spend file after a factory is already open: an open ledger's proven release finishes, while a new factory open refuses.
  {
    const h = setup(t), cfg = await h.factoryConfig();
    const factory = createPurchaseFactory(cfg, h.factorySeams());
    await factory.get();
    assert.equal(factory.built(), true);
    const buyerDir = `${realpathSync(h.key)}.purchase-budget`;
    const openLedger = new SpendLedger(buyerDir, 100n * 10n ** 9n, fixedNow, h.dir);
    const key = JSON.stringify(['pur_rel', 'payment']);
    openLedger.reserveKeyed(key, { priceOs: 50n, networkFeeOs: 0n, storageFeeOs: 0n });
    writeFileSync(join(h.dir, 'spend-ledger.json'), '{damaged-legacy');
    const released = openLedger.settle(key, 'rel_1', { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n }, { release: true });
    assert.equal(released.released, true);
    const secondFactory = createPurchaseFactory(cfg, h.factorySeams());
    await assert.rejects(secondFactory.get(), { code: 'purchase_limit_invalid' });
    assert.equal(secondFactory.built(), false);
    await factory.close();
  }
});

/** Every entry below `dir`: a folder, the target of a link, or the bytes of a file. */
function treeOf(dir) {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).map(entry => [join(entry.parentPath, entry.name), entry]).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([path, entry]) => [path, entry.isDirectory() ? 'folder' : entry.isSymbolicLink() ? 'link to ' + readlinkSync(path) : readFileSync(path, 'base64')]));
}

test('through the real server a purchase without a usable daily limit gives its listed refusal, asks no node and writes no file', async t => {
  const { OUTWARD_REFUSALS } = await import('../../src/seller-output.mjs'), { expectResult } = await import('../helpers/tool-client.mjs');
  const purchaseId = 'pur_' + 'a'.repeat(16), coords = { listingId: 'report', version: 1, seller: 'did:demos:agent:' + 'c'.repeat(64) };
  const cases = [], add = (name, code, { change = () => {}, settings = {}, status = 'purchase_not_found', isAsked = false, hasText = true } = {}) => {
    const h = setup(t);
    const env = { ...h.env, ...settings, ...change(h) };
    cases.push({ name, code, status, isAsked, hasText, h, env, before: treeOf(h.dir) });
  };
  const limits = text => ({ change: h => writeFileSync(join(h.dir, 'limits.json'), text) });
  const limit = more => limits(JSON.stringify({ version: 1, dailyCapOs: String(100n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z', ...more }) + '\n');
  const damages = { malformed: path => writeFileSync(path, '{broken'), 'of an unknown version': path => writeFileSync(path, JSON.stringify({ version: 99, days: {} })), 'a link to nothing': path => symlinkSync(path + '.gone', path) };
  const budgetOf = key => { mkdirSync(key + '.purchase-budget', { mode: 0o700 }); return join(key + '.purchase-budget', 'spend-ledger.json'); };

  for (const cap of [undefined, '', '${user_config.daily_cap_dem}']) add(`limit setting ${cap}`, 'purchase_limit_invalid', { settings: { DEMOS_DAILY_CAP_DEM: cap } });
  for (const [how, damage] of Object.entries(damages)) {
    add(`the older spend file is ${how}`, 'purchase_limit_invalid', { change: h => damage(join(h.dir, 'spend-ledger.json')) });
    add(`the buyer's spend file is ${how}`, 'purchase_limit_invalid', { change: h => damage(budgetOf(h.key)) });
    add(`a listed spend file is ${how}`, 'purchase_limit_invalid', { change: h => {
      const file = budgetOf(join(h.dir, 'peer.keystore'));
      writeFileSync(join(h.dir, 'purchase-budgets.json'), JSON.stringify({ version: 1, directories: [join(file, '..')] }));
      damage(file);
    } });
  }
  add('no limits file', 'purchase_limit_missing', { change: h => rmSync(join(h.dir, 'limits.json')) });
  add('no state folder', 'purchase_limit_missing', { change: h => ({ DEMOS_STATE_DIR: join(h.dir, 'none') }) });
  add('a malformed limits file', 'purchase_limit_damaged', limits('{broken'));
  add('an empty limits file', 'purchase_limit_damaged', limits(''));
  add('a limits file that is a link to nothing', 'purchase_limit_damaged', { change: h => { rmSync(join(h.dir, 'limits.json')); symlinkSync(join(h.dir, 'gone'), join(h.dir, 'limits.json')); } });
  add('a limits file with a malformed count', 'purchase_limit_damaged', limit({ dailyPurchases: '0' }));
  add('a saved limit of zero', 'purchase_budget_cap_exceeded', limit({ dailyCapOs: '0' }));
  add('a limit setting of zero', 'purchase_budget_cap_exceeded', { settings: { DEMOS_DAILY_CAP_DEM: '0' } });
  add('a damaged list of spend files', 'purchase_budget_reconciliation_required', { change: h => writeFileSync(join(h.dir, 'purchase-budgets.json'), '{broken') });
  // The settings may name a link. The spend file that counts lies beside the keystore itself.
  // A later step refuses the link itself, which shows that the limit was passed.
  const linked = damaged => ({ status: 'keystore_address_unavailable', change: h => {
    const target = join(h.dir, 'target'), link = join(h.dir, 'link');
    for (const dir of [target, link]) mkdirSync(dir, { mode: 0o700 });
    const real = join(target, 'real.keystore'), alias = join(link, 'alias.keystore');
    writeFileSync(real, readFileSync(h.key));
    symlinkSync(real, alias);
    writeFileSync(budgetOf(damaged === 'target' ? real : alias), '{broken');
    return { DEMOS_KEYSTORE: alias };
  } });
  add('a damaged spend file beside the target of the link', 'purchase_limit_invalid', linked('target'));
  add('no keystore', 'keystore_address_unavailable', { change: h => { rmSync(h.key); }, status: 'keystore_address_unavailable' });
  add('no keystore setting and no wallet yet', 'keystore_address_unavailable', { settings: { DEMOS_KEYSTORE: undefined }, status: 'keystore_address_unavailable' });
  add('a damaged spend file beside the link', 'keystore_address_unavailable', { ...linked('link'), hasText: false });
  // The controls pass the limit, read the keystore's address and ask the node, which does not answer here.
  for (const cap of ['10', '4000']) add(`limit setting ${cap}`, 'testnet_admission_refused', { isAsked: true, settings: { DEMOS_DAILY_CAP_DEM: cap } });

  const results = await runEntry({ watched: cases.map(({ h }) => h.dir), startAt: 1_700_000_000_000, trustedNode, approvalOrigin,
    jobs: cases.map(({ env }) => ({ env, calls: [['dacs_buy', coords], ['dacs_buy', { purchaseId }], ['dacs_purchase_status', { purchaseId }]] })) });
  for (const [index, { name, code, status, isAsked, hasText, h, env, before }] of cases.entries()) await t.test(name, () => {
    const buys = results[index].slice(0, 2), [saved] = results[index].slice(2), text = hasText && OUTWARD_REFUSALS[code];
    for (const [at, { answer, opened, databases, requests, links }] of buys.entries()) {
      // The second request names a purchase that this wallet has not saved: a limit refusal is the code alone. Without a keystore nothing is looked up.
      const hasSentence = text && (at === 0 || code === 'keystore_address_unavailable');
      expectResult(answer, hasSentence ? { code, message: text } : { code }, true);
      assert.deepEqual([requests > 0, databases, links, opened.includes(env.DEMOS_KEYSTORE)], [isAsked, [], 0, isAsked]);
    }
    // A saved purchase is still looked up, whatever the limit is.
    expectResult(saved.answer, { code: status }, true);
    assert.equal(saved.requests, 0);
    assert.deepEqual(treeOf(h.dir), before);
  });
});

test('createPurchaseFactory.get() refuses Node 23.3 in a fresh child before opening any purchase file or sqlite', async t => {
  const runProbe = async (...reported) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-floor-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'buyer.keystore'), JSON.stringify({ version: 1, address: BUYER_ADDRESS }));
    writeFileSync(join(dir, 'limits.json'), JSON.stringify({ version: 1, dailyCapOs: String(1_000n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z' }) + '\n');
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../helpers/factory-floor-child.mjs', import.meta.url)), dir, ...reported], { timeout: 60_000 });
    return { ...JSON.parse(stdout), files: readdirSync(dir).sort() };
  };
  const refused = await runProbe('23.3.0');
  assert.equal(refused.code, 'runtime_unsupported');
  assert.match(refused.message, /23\.3\.0/);
  assert.deepEqual({ built: refused.built, touched: refused.touched, netCalls: refused.netCalls, sqliteLoaded: refused.sqliteLoaded, files: refused.files },
    { built: false, touched: [], netCalls: 0, sqliteLoaded: false, files: ['buyer.keystore', 'limits.json'] });

  // Positive control on running Node 22.23.3: passes the floor and reaches limit reads + network admission.
  const admitted = await runProbe();
  assert.equal(admitted.code, ADMISSION_REFUSED);
  assert.ok(admitted.touched.length > 0);
  assert.ok(admitted.netCalls > 0);
});

test('purchaseConfigOf builds frozen factory config with optional trustedNode and approvalOrigin and omits unset optional fields', () => {
  const full = purchaseConfigOf({
    stateDir: '/tmp/s', keystorePath: '/tmp/s/ks', keystorePassphrase: 'pw', keystorePassphraseFile: '/tmp/s/pw', walletMode: 'keystore',
    network: 'testnet', directoryOrigin: origin, chainRpcUrl: rpcUrl, expectedChainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    dailyCapOs: 50n, recipientAllowlist: [OTHER_PAYEE], writesEnabled: true, trustedNode: { ...trustedNode }, approvalOrigin,
  });
  assert.ok(Object.isFrozen(full) && Object.isFrozen(full.trustedNode) && Object.isFrozen(full.recipientAllowlist));
  assert.deepEqual(full.trustedNode, trustedNode);
  assert.equal(full.approvalOrigin, approvalOrigin);
  assert.equal(full.keystorePassphrase, 'pw');
  assert.equal(full.keystorePassphraseFile, '/tmp/s/pw');

  const minimal = purchaseConfigOf({
    stateDir: '/tmp/s', keystorePath: '/tmp/s/ks', network: 'testnet', directoryOrigin: origin,
    chainRpcUrl: rpcUrl, recipientAllowlist: null, writesEnabled: false,
  });
  assert.equal(minimal.walletMode, 'keystore');
  assert.equal(minimal.expectedChainIdentity, TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  for (const omitted of ['keystorePassphrase', 'keystorePassphraseFile', 'dailyCapOs', 'trustedNode', 'approvalOrigin']) {
    assert.equal(Object.hasOwn(minimal, omitted), false, omitted);
  }
});

test("the command gets the wallet's own records and cannot open the wallet", async t => {
  const { createLocalPurchaseAccount, createPurchaseOperations } = await import('@kynesyslabs/dacs-client');
  const { openPurchaseStore, PURCHASE_ROW_TTL_MS } = await import('../../src/purchase-store.mjs');
  const { fileURLToPath } = await import('node:url');
  const h = setup(t), id = 'pur_0123456789abcdef';
  const entryPath = fileURLToPath(new URL('../../src/resolve-purchase.mjs', import.meta.url));
  const launcher = fileURLToPath(new URL('../helpers/pty-launcher.py', import.meta.url));
  const runtimeUrl = new URL('../../src/runtime.mjs', import.meta.url).href;
  const coldUrl = new URL('../../src/cold-status.mjs', import.meta.url).href;

  // Instrument runtime.mjs and cold-status.mjs below the guarded production settings path on a real PTY.
  const traceFile = join(h.dir, 'trace.json'), hookFile = join(h.dir, 'settings-hook.mjs'), driverFile = join(h.dir, 'pty-driver.mjs');
  writeFileSync(hookFile, `
    import { registerHooks } from 'node:module';
    import { writeFileSync } from 'node:fs';
    const traceFile = process.env.TRACE_FILE;
    const realRuntimeUrl = ${JSON.stringify(runtimeUrl)};
    const realColdUrl = ${JSON.stringify(coldUrl)};
    const trace = { runtimeCalls: [], statusCalls: [], factoryCalls: [], sameConfig: null, writesEnabled: null, passphraseInSnapshot: false, passphraseFileInSnapshot: false, passphraseInConfig: null };
    const flush = () => writeFileSync(traceFile, JSON.stringify(trace));
    process.on('exit', flush);
    const rtWrap = 'data:text/javascript,' + encodeURIComponent(\`
      import * as real from '\${realRuntimeUrl}';
      const t = globalThis.__RESOLVE_TRACE__, refs = globalThis.__RESOLVE_REFS__;
      export * from '\${realRuntimeUrl}';
      export async function createPurchaseRuntime(e, opts) {
        const keys = Object.keys(e).sort();
        t.runtimeCalls.push(keys);
        if ('DEMOS_KEYSTORE_PASSPHRASE' in e) t.passphraseInSnapshot = true;
        if ('DEMOS_KEYSTORE_PASSPHRASE_FILE' in e) t.passphraseFileInSnapshot = true;
        const res = await real.createPurchaseRuntime(e, opts);
        refs.lastConfig = res.purchaseConfig;
        t.passphraseInConfig = res.purchaseConfig.keystorePassphrase ?? null;
        return res;
      }
      export function createPurchaseFactory(cfg, seams) {
        t.factoryCalls.push({ sameAsRuntime: cfg === refs.lastConfig, writesEnabled: cfg.writesEnabled, hasStepFeeCeilings: typeof seams?.stepFeeCeilings === 'function',
          recordsOnly: seams?.recordsOnly, hasClientSeams: seams?.disconnect?.signal instanceof AbortSignal && typeof seams?.stopWithClient === 'function' });
        t.writesEnabled = cfg.writesEnabled;
        if (refs.statusConfig) t.sameConfig = cfg === refs.statusConfig && cfg === refs.lastConfig;
        return real.createPurchaseFactory(cfg, seams);
      }
    \`);
    const coldWrap = 'data:text/javascript,' + encodeURIComponent(\`
      import * as real from '\${realColdUrl}';
      const t = globalThis.__RESOLVE_TRACE__, refs = globalThis.__RESOLVE_REFS__;
      export function createColdStatus(cfg, heldStep) {
        t.statusCalls.push({ sameAsRuntime: cfg === refs.lastConfig, heldStepNull: heldStep('pur_0123456789abcdef') === null });
        refs.statusConfig = cfg;
        if (process.env.STUB_STATUS === '1') return async pid => ({ purchaseId: pid, status: 'awaiting_approval', stage: 'seller-committed' });
        return real.createColdStatus(cfg, heldStep);
      }
    \`);
    globalThis.__RESOLVE_TRACE__ = trace;
    globalThis.__RESOLVE_REFS__ = {};
    registerHooks({
      resolve(specifier, context, next) {
        const resolved = next(specifier, context);
        if (context.parentURL?.endsWith('/resolve-purchase.mjs')) {
          if (resolved.url === realRuntimeUrl) return { url: rtWrap, shortCircuit: true };
          if (resolved.url === realColdUrl) return { url: coldWrap, shortCircuit: true };
        }
        return resolved;
      },
    });
  `);
  writeFileSync(driverFile, `
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { ReadStream } from 'node:tty';
    const master = Number(process.env.DEMO_MASTER);
    const s = new ReadStream(master);
    let stdout = '', stderr = '', shown = '';
    s.on('data', c => { shown += c.toString('utf8'); });
    s.on('error', () => {});
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', process.env.HOOK_FILE, process.env.ENTRY_PATH, process.env.PURCHASE_ID], {
      env: JSON.parse(process.env.CHILD_ENV), stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.stdin.end();
    const [code] = await once(child, 'close');
    await new Promise(r => setTimeout(r, 20));
    process.stdout.write(JSON.stringify({ code, stdout, stderr, shown }) + '\\n', () => process.exit(0));
  `);

  async function runGuardedPty(envOverrides, extra = {}) {
    const childEnv = { PATH: process.env.PATH, TRACE_FILE: traceFile, ...h.env, ...envOverrides, ...extra };
    for (const [k, v] of Object.entries(childEnv)) if (v === undefined) delete childEnv[k];
    const { stdout } = await promisify(execFile)('python3', [launcher, process.execPath, '--disable-warning=ExperimentalWarning', driverFile], {
      env: { PATH: process.env.PATH, HOOK_FILE: hookFile, ENTRY_PATH: entryPath, PURCHASE_ID: id, CHILD_ENV: JSON.stringify(childEnv) }, timeout: 60_000,
    });
    return { ...JSON.parse(stdout), trace: JSON.parse(readFileSync(traceFile, 'utf8')) };
  }

  // Omit each required setting alone (and empty / unsubstituted): stops before status and parsing.
  const required = ['DACS_BUYER_WALLET_MODE', 'DEMOS_WALLET_MODE', 'DEMOS_NETWORK', 'DEMOS_STATE_DIR', 'DEMOS_KEYSTORE',
    'DEMOS_MCP_ENABLE_WRITES', 'DEMOS_DAILY_CAP_DEM', 'DACS_DIRECTORY_ORIGIN', 'DEMOS_RPC_URL'];
  for (const name of required) {
    for (const bad of [undefined, '', '  ', '${UNSET}']) {
      const res = await runGuardedPty({ [name]: bad });
      assert.deepEqual([res.code, res.trace.runtimeCalls.length, res.trace.statusCalls.length, res.trace.factoryCalls.length], [1, 0, 0, 0], `${name}=${String(bad)}`);
    }
  }
  // Present false DEMOS_MCP_ENABLE_WRITES and conflicting/refused settings stop before status, node or wallet work.
  for (const [label, override] of [
    ['writes disabled', { DEMOS_MCP_ENABLE_WRITES: '0' }],
    ['fixture origin', { DACS_BUYER_FIXTURE_ORIGIN: '' }],
    ['non-testnet buyer network', { DACS_BUYER_NETWORK: 'demos-mainnet' }],
    ['mainnet opt-in', { DEMOS_ALLOW_MAINNET: '1' }],
    ['mnemonic file', { DEMOS_MNEMONIC_FILE: join(h.dir, 'mnemonic.txt') }],
    ['conflicting directory url', { DACS_DIRECTORY_URL: 'https://other.invalid' }],
  ]) {
    const res = await runGuardedPty(override);
    assert.deepEqual([res.code, res.trace.statusCalls.length, res.trace.factoryCalls.length], [1, 0, 0], label);
  }
  // Valid public settings + passphrase and passphrase-file sentinels: neither sentinel is read or reaches parsing; one parse; same config by identity reaches status and factory; real pre-P49e refusal at factory.
  const sentinelPassFile = join(h.dir, 'never-read.passphrase');
  const full = await runGuardedPty({
    DEMOS_KEYSTORE_PASSPHRASE: 'secret-sentinel-value',
    DEMOS_KEYSTORE_PASSPHRASE_FILE: sentinelPassFile,
    DACS_DIRECTORY_URL: origin,
  }, { STUB_STATUS: '1' });
  assert.equal(full.code, 1);
  assert.equal(full.trace.runtimeCalls.length, 1);
  assert.equal(full.trace.passphraseInSnapshot, false);
  assert.equal(full.trace.passphraseFileInSnapshot, false);
  assert.equal(full.trace.passphraseInConfig, null);
  assert.equal(full.trace.statusCalls.length, 1);
  assert.equal(full.trace.statusCalls[0].sameAsRuntime, true);
  assert.equal(full.trace.statusCalls[0].heldStepNull, true);
  assert.equal(full.trace.factoryCalls.length, 1);
  assert.deepEqual(full.trace.factoryCalls[0], { sameAsRuntime: true, writesEnabled: true, hasStepFeeCeilings: true, recordsOnly: true, hasClientSeams: true });
  assert.equal(full.trace.sameConfig, true);
  assert.ok(full.shown.includes('purchase_composition_invalid'), full.shown);
  assert.deepEqual(h.requests, []);

  // Admitted factory fixture with only the missing public composition inputs supplied below the settings path.
  const cleanSnapshot = Object.fromEntries(required.map(k => [k, h.env[k]]));
  const { purchaseConfig: parsed } = await createPurchaseRuntime(cleanSnapshot, {
    fetchImpl: h.options.fetchImpl, now: h.options.now, purchaseConfig: { trustedNode, approvalOrigin },
  });
  assert.equal(parsed.keystorePassphrase, undefined);
  assert.equal(parsed.writesEnabled, true);
  // The same settings without the password open nothing for a purchase.
  await assert.rejects(createPurchaseFactory({ ...parsed }, h.factorySeams({ stepFeeCeilings })).get(), { code: 'keystore_passphrase_unavailable' });
  const factory = createPurchaseFactory(parsed, h.factorySeams({ stepFeeCeilings, recordsOnly: true }));
  t.after(() => factory.close());
  assert.deepEqual(h.requests, []);
  const nodeGate = Promise.withResolvers();
  h.node.delay = nodeGate.promise;
  const opening = factory.get();
  await new Promise(r => setTimeout(r, 25));
  // Before the node answers admission, no wallet journal, store or marker file is created.
  assert.ok(!readdirSync(h.dir).some(f => f.startsWith('buyer.keystore.')), readdirSync(h.dir).join(','));
  h.node.delay = null;
  nodeGate.resolve();
  const published = await opening;
  // Node-first admission ran, published has exact 3 members, resolutionPortsOf returns the exact 6 frozen ports and 5 evidence members.
  assert.deepEqual(h.requests.slice(0, 2), [0, 1]);
  assert.deepEqual(Object.keys(published).sort(), ['adapter', 'readers', 'reconciliation']);
  const ports = resolutionPortsOf(published);
  assert.ok(Object.isFrozen(ports));
  assert.deepEqual(Object.keys(ports).sort(), ['journal', 'lane', 'ledger', 'readers', 'settlementEvidence', 'withSettlementHistory']);
  assert.deepEqual(Object.keys(ports.settlementEvidence).sort(), ['acceptPassiveResult', 'acceptRevocation', 'currentHistorySeq', 'isVerifiedEvidence', 'withPurchase']);
  assert.notEqual(ports.readers, published.readers);
  // Registered withSettlementHistory enters withPurchase + withEffectHistory for the exact wallet.
  await ports.journal.withLock(async owner => {
    const opened = await openPurchaseStore({ owner, journal: ports.journal, keystoreRealPath: h.key, clock: { now: h.options.now } });
    let savedId;
    try {
      const { secret } = opened.db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get();
      const { accountId } = createLocalPurchaseAccount({ db: opened.db, store: opened.store, wallet: BUYER_ADDRESS, now: h.options.now });
      const ops = createPurchaseOperations({ db: opened.db, store: opened.store, handoffSecret: secret, handoffTtlMs: PURCHASE_ROW_TTL_MS, now: h.options.now });
      const expiresAt = new Date(h.options.now() + 86_400_000).toISOString();
      const domain = { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity };
      const terms = { domain, approvalExpiresAt: expiresAt, buyer: { accountId, wallet: BUYER_ADDRESS }, seller: { claim: 'did:demos:agent:' + 'a'.repeat(64), payee: OTHER_PAYEE },
        listing: { listingId: 'p10', version: 1, contentHash: 'd'.repeat(64) }, price: { amount: '1', currency: 'DEM', amountOs: '1000000000' }, rail: 'demos-native:DEM' };
      ({ operation: { id: savedId } } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'p10', request: { listingId: 'p10' }, status: 'agreement_pending', terms, termsHash: 'a'.repeat(64), expiresAt, state: { protocol: { stage: 'identity' } } }));
    } finally { opened.close(); }
    let callbackRan = false;
    await ports.withSettlementHistory(owner, savedId, 'anchor', async ({ readChecked }) => {
      assert.deepEqual(await readChecked(), []);
      callbackRan = true;
    });
    assert.equal(callbackRan, true);
  });
  // Exact publication identity required: copy, plain object, null all refuse purchase_composition_invalid naming published.
  for (const wrong of [{ ...published }, {}, null, undefined]) {
    assert.throws(() => resolutionPortsOf(wrong), { code: 'purchase_composition_invalid', details: { field: 'published' } });
  }
  await factory.close();

  // Captured step opener with parsed config (absent passphrase only) refuses at preflight before SDK entry.
  const w2 = await createProductionOpenerWorld(t);
  const noPassOpener = stepWallet.createStepSessionOpener({
    ...w2.inputs,
    keystore: { ...w2.opening.keystore, passphrase: parsed.keystorePassphrase },
  });
  await w2.journal.withLock(async owner => {
    await w2.openApproval1(owner, w2.binding1(w2.step().purchaseId));
    w2.register(owner, { stages: ['anchor'] });
    await assert.rejects(noPassOpener(owner, w2.step()), { code: 'purchase_composition_invalid', details: { field: 'keystore.passphrase' } });
  });
  assert.deepEqual(w2.counts(), { opened: 0, signatures: 0, confirms: 0, broadcasts: 0 });
});

test('invalid enrollment or saved job evidence stops at its first failed check', async t => {
  // The real service saves a purchase only where this package and the client both admit purchases. Each switch is read once in a process, so this
  // runs in one of its own.
  if (process.env.DACS_TEST_RUNTIME_SWITCHES !== 'open') {
    const activationHook = new URL('../helpers/activation-hook.mjs', import.meta.url).href, { runInSecondProcess } = await import('../helpers/second-process.mjs');
    const clientHook = new URL('../helpers/client-hold-hook.mjs', import.meta.url).href;
    return runInSecondProcess(t, import.meta.url, { NODE_ENV: 'test', DACS_TEST_RUNTIME_SWITCHES: 'open', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1',
      NODE_OPTIONS: `--import="${activationHook}" --import="${clientHook}"`,
      DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))) });
  }
  // The factory loads its parts when it is first asked, so this is in time to note them. Every real function runs.
  const { construction } = await import('../helpers/construction-observer-hook.mjs');
  const { createFactoryWorld, DEM, SELLER, settle } = await import('../helpers/factory-world.mjs'), { countRequests, effectsOf, filesUnder } = await import('../helpers/world-effects.mjs');
  const { createPurchaseFactory: createWithoutReader } = await import('../helpers/enrollment-missing-hook.mjs'), { wire } = await import('./purchase-world.mjs'), { OFFLINE_AGREEMENT_MODE } = await import('@kynesyslabs/dacs-client');
  const asked = countRequests(), PROOF = 'getParticipantEnrollmentProof';
  let hasWrongKey = false;
  const w = await createFactoryWorld(t, { ...asked, chain(message, data) {
    asked.chain(message);
    if (!hasWrongKey || message !== PROOF) return undefined;
    const { version, ...request } = data;
    assert.equal(version, 1);
    return Response.json(signEnrollmentAnswer({ request, block: { height: 1200, blockHash: 'c'.repeat(64) }, wrongKey: true }));
  } });
  const effects = () => effectsOf(w, { entry: openerEntry, asked }), before = effects(), files = filesUnder(w.dir), spent = { ...before, nodeRequests: undefined, directoryRequests: undefined };

  // Three settings, each wrong alone. The same factory refuses twice at the same check, before it reads the address or asks the node.
  for (const [name, changes, create, code, field] of [
    ['a client without the enrollment reader', {}, createWithoutReader, 'purchase_composition_invalid', 'enrollments'],
    ['a damaged pin', { trustedNode: { ...trustedNode, publicKey: 'A'.repeat(43) } }, undefined, 'purchase_composition_invalid', 'trustedNode'],
    ['an invalid daily limit', { dailyCapOs: String(1_000n * DEM) }, undefined, 'purchase_limit_invalid', undefined],
  ]) {
    construction.clear();
    const { factory } = w.openFactory({ changes, create });
    for (let attempt = 0; attempt < 2; attempt++) {
      const { code: refused, error } = await settle(factory.get());
      assert.deepEqual([refused, error?.details?.field, factory.built()], [code, field, false], name);
    }
    await factory.close();
    assert.deepEqual([construction.calls, effects(), filesUnder(w.dir)], [[], before, files], name);
  }

  // One purchase of this buyer, saved by the real service. Its job is what the seller's enrollment is read for.
  const { readers } = await w.factory.get(), [{ value: { accountId, service } }] = construction.named('buildPurchaseService');
  const { operation: { id } } = await service.prepare({ accountId, ...w.request, idempotencyKey: 'TEST-own-job', protocol: OFFLINE_AGREEMENT_MODE }), { jobId } = readers.operation(id).terms.protocol;
  const { binding, owner } = await listingPortFor(w.config).ready(), [{ value: address }] = construction.named('readKeystoreAddress'), participants = [`did:demos:agent:${address.slice('0x'.length)}`, SELLER.claim];
  /** Settles `work`, and counts the readers that opened and closed for it and the proofs that the node gave. */
  async function count(work) {
    const [opened, closed, proofs] = [construction.named('openEnrollmentReader').length, construction.named('closeEnrollmentReader').length, asked.node.filter(message => message === PROOF).length];
    const { code, value } = await settle(work);
    return [code ?? value, construction.named('openEnrollmentReader').length - opened, construction.named('closeEnrollmentReader').length - closed, asked.node.filter(message => message === PROOF).length - proofs];
  }
  /** Asks the factory's own authority for both parties of one job. */
  const admit = sessionId => count(wire.assertTp1Authority(binding, owner.currentLocal(), participants, sessionId));
  // The last character of a well-formed job ID is another one here, so the ID is well-formed too and names no saved purchase.
  const NOBODY = ['tp1_participant_profile_mismatch', 0, 0, 0], unknownJob = `${jobId.slice(0, -1)}${jobId.endsWith('0') ? '1' : '0'}`;
  assert.deepEqual([await admit(undefined), await admit(unknownJob)], [NOBODY, NOBODY], 'without the job of a saved purchase nobody is asked');
  // The wire refuses a check without a job itself, so the factory's reader of enrollments is asked here as well, outside of any check.
  const [{ args: [{ chain }] }] = construction.named('createStepSessionOpener');
  assert.deepEqual(await count(chain.participantImplementations.entriesFor(SELLER.claim)), [[], 0, 0, 0], 'a read that belongs to no job names nobody');
  hasWrongKey = true;
  assert.deepEqual(await admit(jobId), ['enrollment_unverified', 1, 1, 1], 'the answer of another key is refused');
  hasWrongKey = false;
  assert.deepEqual(await admit(jobId), [undefined, 1, 1, 1], 'the answer of the pinned key is accepted');

  assert.deepEqual({ ...effects(), nodeRequests: undefined, directoryRequests: undefined }, spent);
  // The journal leaves `reservations` out while there is none.
  assert.deepEqual([w.reserved(), JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')).reservations ?? []], [[], []]);
  await w.factory.close();
});
