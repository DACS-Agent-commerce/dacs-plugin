import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {inspect, promisify} from 'node:util';
import ts from 'typescript';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {createDemosNetworkBinder} from '@kynesyslabs/dacs-client';
import {createNodeTransportOwner} from '@kynesyslabs/dacs-client/node-wallet';
import {loadConfig, readPassphrase} from '../../dist/config.js';
import {assertApprovedRpcEndpoint, assertPurchaseRpcEndpoint} from '../../src/rpc-binding.mjs';
import {BUYER_APPROVAL_ORIGIN, checkTrustedNode, loadResolutionSettings, purchaseToolsConfig, standaloneSettings} from '../../src/purchase-settings.mjs';
import {createPurchaseFactory, purchaseConfigOf} from '../../src/runtime.mjs';
import {trustedNode} from '../helpers/enrollment-proof-fixture.mjs';

const APPROVED_CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const FOREIGN_CHAIN = '9'.repeat(64);
const PAYEE_A = '0x' + 'a'.repeat(64);
const PAYEE_B = '0x' + 'b'.repeat(64);
const DIR_ORIGIN = 'https://directory.invalid';
const RPC_ORIGIN = 'https://rpc.invalid';

function thrown(run) {
  let caught;
  assert.throws(run, error => { caught = error; return true; });
  return caught;
}

function validActiveConfig(overrides = {}) {
  return {
    walletMode: 'keystore',
    stateDir: '/tmp/dacs-buyer-state',
    keystorePath: '/tmp/dacs-buyer-state/buyer.keystore',
    keystorePassphrase: 'secret-passphrase-value',
    directoryOrigin: DIR_ORIGIN,
    chainRpcUrl: `${RPC_ORIGIN}/`,
    network: 'testnet',
    expectedChainIdentity: APPROVED_CHAIN,
    trustedNode: {...trustedNode},
    dailyCapOs: 100_000_000_000n,
    writesEnabled: true,
    recipientAllowlist: [PAYEE_A],
    approvalOrigin: BUYER_APPROVAL_ORIGIN,
    ...overrides,
  };
}

function validEnv(dir, overrides = {}) {
  return {
    DACS_BUYER_WALLET_MODE: 'keystore',
    DEMOS_NETWORK: 'testnet',
    DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_STATE_DIR: dir,
    DEMOS_KEYSTORE: join(dir, 'buyer.keystore'),
    DEMOS_KEYSTORE_PASSPHRASE: 'secret-passphrase-value',
    DEMOS_MCP_ENABLE_WRITES: '1',
    DEMOS_DAILY_CAP_DEM: '100',
    DACS_DIRECTORY_ORIGIN: DIR_ORIGIN,
    DACS_CHAIN_RPC_URL: RPC_ORIGIN,
    DACS_TRUSTED_NODE_PUBLIC_KEY: trustedNode.publicKey,
    ...overrides,
  };
}

function assertNoLeak(error, forbidden) {
  for (const text of forbidden) {
    if (text) assert.ok(!error.message.includes(text), `refusal message leaked ${JSON.stringify(text)}: ${error.message}`);
  }
}

/** Parses each environment in a process of its own that notes every file and network call. */
async function settingsChild(cases) {
  const {stdout} = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../helpers/settings-child.mjs', import.meta.url))],
    {env: {PATH: process.env.PATH, TEST_CASES: JSON.stringify(cases)}, timeout: 60_000});
  return JSON.parse(stdout);
}

test('purchase-settings loads no client, wallet or SQLite at import and opens no files or network', async t => {
  const srcUrl = new URL('../../src/purchase-settings.mjs', import.meta.url);
  const {readFileSync} = await import('node:fs');
  const text = readFileSync(srcUrl, 'utf8');
  const tree = ts.createSourceFile(srcUrl.pathname, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const staticSpecs = [];
  ts.forEachChild(tree, node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      staticSpecs.push(node.moduleSpecifier.text);
    }
  });
  for (const spec of staticSpecs) {
    assert.doesNotMatch(spec, /dacs-client|wallet|sqlite|runtime\.mjs|rpc-binding\.mjs/, spec);
  }

  const dir = mkdtempSync(join(tmpdir(), 'settings-iso-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const passFile = join(dir, 'wallet.passphrase');
  writeFileSync(passFile, 'top-secret-file-passphrase\n', {mode: 0o600});
  const testEnv = validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE_FILE: passFile});
  const {touched, results: [checked], sqliteLoaded} = await settingsChild([testEnv]);
  assert.deepEqual({touched, walletMode: checked.walletMode, approvalOrigin: checked.approvalOrigin, keystorePassphraseFile: checked.keystorePassphraseFile, sqliteLoaded}, {
    touched: [],
    walletMode: 'keystore',
    approvalOrigin: BUYER_APPROVAL_ORIGIN,
    keystorePassphraseFile: passFile,
    sqliteLoaded: false,
  });
});

test('purchaseToolsConfig freezes valid active and no-mode plain data and refuses every fault without calling getters', () => {
  assert.equal(BUYER_APPROVAL_ORIGIN, 'https://stdio.invalid');
  assert.equal(new URL(BUYER_APPROVAL_ORIGIN).origin, BUYER_APPROVAL_ORIGIN);

  const original = validActiveConfig();
  const frozen = purchaseToolsConfig(original);
  assert.ok(Object.isFrozen(frozen));
  assert.ok(Object.isFrozen(frozen.trustedNode));
  assert.ok(Object.isFrozen(frozen.recipientAllowlist));
  // Mutating the caller's object after the call changes nothing in the snapshot.
  original.stateDir = '/tmp/mutated';
  original.trustedNode.publicKey = 'mutated-key';
  original.recipientAllowlist.push(PAYEE_B);
  assert.equal(frozen.stateDir, '/tmp/dacs-buyer-state');
  assert.equal(frozen.trustedNode.publicKey, trustedNode.publicKey);
  assert.deepEqual(frozen.recipientAllowlist, [PAYEE_A]);

  // Valid no-mode records.
  const noModeEmpty = purchaseToolsConfig({walletMode: undefined});
  assert.ok(Object.isFrozen(noModeEmpty));
  assert.deepEqual(noModeEmpty, {walletMode: undefined});
  const noModeDir = purchaseToolsConfig({walletMode: undefined, directoryOrigin: DIR_ORIGIN});
  assert.deepEqual(noModeDir, {walletMode: undefined, directoryOrigin: DIR_ORIGIN});

  // writesEnabled: false is accepted and kept as false.
  assert.equal(purchaseToolsConfig(validActiveConfig({writesEnabled: false})).writesEnabled, false);

  // Missing or unknown walletMode, or active fields under walletMode: undefined.
  for (const bad of [
    undefined, null, 'keystore', [], {},
    {walletMode: 'offline'}, {walletMode: ''}, {walletMode: null}, {walletMode: 1},
    {walletMode: undefined, stateDir: '/tmp/s'},
    {walletMode: undefined, writesEnabled: true},
    {walletMode: undefined, extra: 1},
  ]) {
    const err = thrown(() => purchaseToolsConfig(bad));
    assert.ok(err instanceof TypeError, String(bad));
    assert.equal(err.code, 'purchase_config_invalid');
    assert.equal(err.message, 'purchase_config_invalid');
  }

  // Function-valued members anywhere in config.
  for (const bad of [
    validActiveConfig({directoryOrigin: () => DIR_ORIGIN}),
    validActiveConfig({trustedNode: {chainIdentity: APPROVED_CHAIN, publicKey: () => trustedNode.publicKey}}),
    validActiveConfig({recipientAllowlist: [() => PAYEE_A]}),
    {walletMode: undefined, directoryOrigin: () => DIR_ORIGIN},
  ]) {
    const err = thrown(() => purchaseToolsConfig(bad));
    assert.ok(err instanceof TypeError);
    assert.equal(err.code, 'purchase_config_invalid');
  }

  // A value that holds itself, directly or further down, and one nested deeper than the call stack.
  const cyclicList = [PAYEE_A], cyclicPin = {chainIdentity: APPROVED_CHAIN, publicKey: {}};
  cyclicList.push({list: cyclicList});
  cyclicPin.publicKey.pin = cyclicPin;
  let deep = [() => PAYEE_A];
  for (let depth = 0; depth < 100_000; depth++) deep = [deep];
  for (const bad of [validActiveConfig({recipientAllowlist: cyclicList}), validActiveConfig({trustedNode: cyclicPin}), validActiveConfig({recipientAllowlist: deep})]) {
    const err = thrown(() => purchaseToolsConfig(bad));
    assert.ok(err instanceof TypeError);
    assert.equal(err.code, 'purchase_config_invalid');
  }

  // Getters on top-level config or allowlist refuse with zero getter calls.
  let reads = 0;
  for (const field of ['walletMode', 'writesEnabled', 'approvalOrigin', 'stateDir', 'trustedNode', 'directoryOrigin']) {
    const cfg = validActiveConfig();
    Object.defineProperty(cfg, field, {enumerable: true, configurable: true, get() { reads++; return 'secret-getter-value'; }});
    const err = thrown(() => purchaseToolsConfig(cfg));
    assert.ok(err instanceof TypeError, field);
    assert.equal(err.code, 'purchase_config_invalid', field);
    assertNoLeak(err, ['secret-getter-value']);
  }
  const getterList = [];
  Object.defineProperty(getterList, 0, {enumerable: true, get() { reads++; return PAYEE_A; }});
  assert.equal(thrown(() => purchaseToolsConfig(validActiveConfig({recipientAllowlist: getterList}))).code, 'purchase_config_invalid');
  // An address list is absent, null or a list. Anything else refuses, so the config never holds the caller's own object.
  for (const recipientAllowlist of [{0: PAYEE_A}, {}, {length: 1, 0: PAYEE_A}, PAYEE_A, '', 0, 7, true, false, new Set([PAYEE_A])]) {
    assert.equal(thrown(() => purchaseToolsConfig(validActiveConfig({recipientAllowlist}))).code, 'purchase_config_invalid', String(recipientAllowlist));
  }
  for (const recipientAllowlist of [null, undefined, []]) assert.deepEqual(purchaseToolsConfig(validActiveConfig({recipientAllowlist})).recipientAllowlist, recipientAllowlist);
  // Accessor inside trustedNode does not invoke getter during registration and leaves trustedNode absent.
  const getterPin = {chainIdentity: APPROVED_CHAIN};
  Object.defineProperty(getterPin, 'publicKey', {enumerable: true, get() { reads++; return trustedNode.publicKey; }});
  const snapBadPin = purchaseToolsConfig(validActiveConfig({trustedNode: getterPin}));
  assert.equal(snapBadPin.trustedNode, undefined);
  assert.equal(reads, 0);

  // Extra members (string or symbol).
  assert.equal(thrown(() => purchaseToolsConfig(validActiveConfig({extra: 1}))).code, 'purchase_config_invalid');
  assert.equal(thrown(() => purchaseToolsConfig(validActiveConfig({approvalPort: 0}))).code, 'purchase_config_invalid');
  assert.equal(thrown(() => purchaseToolsConfig(validActiveConfig({[Symbol('x')]: 1}))).code, 'purchase_config_invalid');

  // Missing or non-string required string fields, optional string fields, and non-bigint dailyCapOs.
  for (const field of ['stateDir', 'expectedChainIdentity']) {
    const missing = validActiveConfig();
    delete missing[field];
    for (const cfg of [missing, validActiveConfig({[field]: undefined}), validActiveConfig({[field]: 123})]) {
      const err = thrown(() => purchaseToolsConfig(cfg));
      assert.ok(err instanceof TypeError, field);
      assert.equal(err.code, 'purchase_config_invalid', field);
      assert.equal(err.message, 'purchase_config_invalid', field);
    }
  }
  for (const field of ['keystorePath', 'keystorePassphrase', 'keystorePassphraseFile', 'directoryOrigin', 'chainRpcUrl']) {
    for (const badVal of [123, true, {}]) {
      const err = thrown(() => purchaseToolsConfig(validActiveConfig({[field]: badVal})));
      assert.ok(err instanceof TypeError, field);
      assert.equal(err.code, 'purchase_config_invalid', field);
    }
  }
  assert.equal(thrown(() => purchaseToolsConfig({walletMode: undefined, directoryOrigin: 123})).code, 'purchase_config_invalid');
  assert.equal(Object.hasOwn(purchaseToolsConfig(validActiveConfig({dailyCapOs: undefined})), 'dailyCapOs'), false);
  assert.equal(purchaseToolsConfig(validActiveConfig({dailyCapOs: 0n})).dailyCapOs, 0n);
  for (const badCap of ['10', 10, null, true, {}, {fn: () => 1}, NaN]) {
    const err = thrown(() => purchaseToolsConfig(validActiveConfig({dailyCapOs: badCap})));
    assert.ok(err instanceof TypeError, String(badCap));
    assert.equal(err.code, 'purchase_config_invalid', String(badCap));
    assert.equal(err.message, 'purchase_config_invalid', String(badCap));
  }

  // Missing or non-boolean writesEnabled.
  const withoutWrites = validActiveConfig();
  delete withoutWrites.writesEnabled;
  for (const cfg of [withoutWrites, ...[undefined, 1, 'true', '1', null, {}].map(writesEnabled => validActiveConfig({writesEnabled}))]) {
    const err = thrown(() => purchaseToolsConfig(cfg));
    assert.ok(err instanceof TypeError);
    assert.equal(err.code, 'purchase_config_invalid');
  }

  // Mainnet refuses purchase_configuration_refused; other network refuses purchase_config_invalid.
  assert.equal(thrown(() => purchaseToolsConfig(validActiveConfig({network: 'mainnet'}))).code, 'purchase_configuration_refused');
  assert.equal(thrown(() => purchaseToolsConfig(validActiveConfig({network: 'devnet'}))).code, 'purchase_config_invalid');

  // Missing, foreign, slash-suffixed, path-carrying, HTTP or query approvalOrigin refuses purchase_composition_invalid naming approvalOrigin.
  const withoutOrigin = validActiveConfig();
  delete withoutOrigin.approvalOrigin;
  for (const badOrigin of [
    withoutOrigin,
    ...[undefined, '', 'https://other.invalid', `${BUYER_APPROVAL_ORIGIN}/`, `${BUYER_APPROVAL_ORIGIN}/approve`,
      'http://stdio.invalid', `${BUYER_APPROVAL_ORIGIN}?a=1`, `${BUYER_APPROVAL_ORIGIN}#x`, 42]
      .map(approvalOrigin => validActiveConfig({approvalOrigin})),
  ]) {
    const err = thrown(() => purchaseToolsConfig(badOrigin));
    assert.equal(err.code, 'purchase_composition_invalid');
    assert.deepEqual(err.details, {field: 'approvalOrigin'});
    assertNoLeak(err, ['https://other.invalid', '/approve', 'http://stdio.invalid']);
  }
});

test('standaloneSettings parses active settings, allowlist inputs, raw buyer variables, process-env isolation and parse-error passthrough', t => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-env-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  // No-mode branch, invalid modes, and DACS_BUYER_NETWORK enforcement.
  assert.deepEqual(standaloneSettings({}), {walletMode: undefined});
  assert.deepEqual(standaloneSettings({DACS_BUYER_WALLET_MODE: '', DACS_DIRECTORY_ORIGIN: DIR_ORIGIN}), {walletMode: undefined, directoryOrigin: DIR_ORIGIN});
  assert.deepEqual(standaloneSettings({DACS_BUYER_WALLET_MODE: '', DACS_DIRECTORY_ORIGIN: '${user_config.directory_origin}'}), {walletMode: undefined});
  assert.deepEqual(standaloneSettings({DACS_BUYER_NETWORK: 'demos-testnet'}), {walletMode: undefined});
  assert.deepEqual(standaloneSettings({DACS_BUYER_NETWORK: ''}), {walletMode: undefined});
  for (const mode of ['offline', ' keystore', 'full', null]) {
    const err = thrown(() => standaloneSettings({DACS_BUYER_WALLET_MODE: mode}));
    assert.equal(err.code, 'wallet_mode_invalid');
    assertNoLeak(err, [String(mode)]);
  }
  for (const net of ['mainnet', 'testnet', ' demos-testnet', 'DEMOS-TESTNET', 'other', null]) {
    for (const env of [{DACS_BUYER_NETWORK: net}, validEnv(dir, {DACS_BUYER_NETWORK: net})]) {
      const err = thrown(() => standaloneSettings(env));
      assert.equal(err.code, 'non_testnet_refused', String(net));
      assert.equal(err.message, 'non_testnet_refused', String(net));
    }
  }
  assert.equal(standaloneSettings(validEnv(dir, {DACS_BUYER_NETWORK: 'demos-testnet'})).network, 'testnet');
  assert.equal(standaloneSettings(validEnv(dir, {DACS_BUYER_NETWORK: ''})).network, 'testnet');

  // Active settings: writesEnabled, approvalOrigin, chainRpcUrl separate from DEMOS_RPC_URL, no approvalBind/Port/PublicUrl.
  for (const port of ['0', '43210']) {
    const cfg = standaloneSettings(validEnv(dir, {DEMOS_RPC_URL: 'https://legacy-rpc.invalid/', DEMOS_APPROVAL_PORT: port, DEMOS_APPROVAL_BIND: '127.0.0.1'}));
    assert.equal(cfg.walletMode, 'keystore');
    assert.equal(cfg.approvalOrigin, BUYER_APPROVAL_ORIGIN);
    assert.equal(cfg.chainRpcUrl, RPC_ORIGIN);
    assert.equal(cfg.writesEnabled, true);
    assert.equal(cfg.dailyCapOs, 100_000_000_000n);
    assert.deepEqual(cfg.trustedNode, trustedNode);
    for (const forbidden of ['approvalBind', 'approvalPort', 'approvalPublicUrl', 'keystorePassphraseFile']) {
      assert.equal(Object.hasOwn(cfg, forbidden), false, forbidden);
    }
  }
  for (const writes of [undefined, '', '0', 'false']) {
    assert.equal(standaloneSettings(validEnv(dir, {DEMOS_MCP_ENABLE_WRITES: writes})).writesEnabled, false, String(writes));
  }

  // Leg 1: unset, empty or unsubstituted DEMOS_DAILY_CAP_DEM omits dailyCapOs (never inherits legacy 10 DEM).
  for (const cap of [undefined, '', '  ', '${user_config.daily_cap_dem}']) {
    const cfg = standaloneSettings(validEnv(dir, {DEMOS_DAILY_CAP_DEM: cap}));
    assert.equal(Object.hasOwn(cfg, 'dailyCapOs'), false, String(cap));
  }
  assert.equal(standaloneSettings(validEnv(dir, {DEMOS_DAILY_CAP_DEM: '10'})).dailyCapOs, 10_000_000_000n);

  // Leg 2: DEMOS_ALLOW_MAINNET=1 on testnet and parsed mainnet both refuse purchase_configuration_refused;
  // un-opted mainnet propagates loadConfig's parse error unchanged.
  for (const extra of [{DEMOS_ALLOW_MAINNET: '1'}, {DEMOS_ALLOW_MAINNET: 'true'}, {DEMOS_NETWORK: 'mainnet', DEMOS_ALLOW_MAINNET: '1', DEMOS_RPC_URL: 'https://mainnet.invalid/'}]) {
    const err = thrown(() => standaloneSettings(validEnv(dir, extra)));
    assert.equal(err.code, 'purchase_configuration_refused');
    assert.equal(err.message, 'purchase_configuration_refused');
  }

  // Leg 3: process.env isolation, and the path of DEMOS_KEYSTORE_PASSPHRASE_FILE as loadConfig gives it.
  const otherDir = mkdtempSync(join(tmpdir(), 'settings-proc-'));
  t.after(() => rmSync(otherDir, {recursive: true, force: true}));
  const passFile = join(dir, 'pass.txt');
  writeFileSync(passFile, 'passphrase-in-file\n', {mode: 0o600});
  const savedProc = {};
  const procOverrides = {
    DEMOS_NETWORK: 'mainnet', DEMOS_STATE_DIR: otherDir, DEMOS_KEYSTORE: join(otherDir, 'other.ks'),
    DEMOS_KEYSTORE_PASSPHRASE: 'wrong-proc-pass', DEMOS_MCP_ENABLE_WRITES: '0',
    DEMOS_RECIPIENT_ALLOWLIST: PAYEE_B, DEMOS_DAILY_CAP_DEM: '1',
  };
  for (const [k, v] of Object.entries(procOverrides)) { savedProc[k] = process.env[k]; process.env[k] = v; }
  t.after(() => {
    for (const [k, v] of Object.entries(savedProc)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const passedEnv = validEnv(dir, {DEMOS_RECIPIENT_ALLOWLIST: PAYEE_A, DEMOS_KEYSTORE_PASSPHRASE_FILE: passFile});
  const parsedBase = loadConfig(passedEnv);
  const fromPassed = standaloneSettings(passedEnv);
  for (const key of ['network', 'stateDir', 'keystorePath', 'keystorePassphrase', 'writesEnabled']) {
    assert.equal(fromPassed[key], parsedBase[key], key);
  }
  assert.deepEqual(fromPassed.recipientAllowlist, parsedBase.recipientAllowlist);
  assert.deepEqual([fromPassed.keystorePassphraseFile, parsedBase.keystorePassphraseFile], [passFile, passFile]);

  // Recipient allowlist parsing table.
  for (const [raw, expected] of [
    [undefined, null], ['', null], ['   ', null], [',,,', []],
    [PAYEE_A, [PAYEE_A]], [PAYEE_A.toUpperCase(), [PAYEE_A]],
    [`${PAYEE_A},${PAYEE_B}`, [PAYEE_A, PAYEE_B]], [`${PAYEE_A} ${PAYEE_B}`, [PAYEE_A, PAYEE_B]],
  ]) {
    assert.deepEqual(standaloneSettings(validEnv(dir, {DEMOS_RECIPIENT_ALLOWLIST: raw})).recipientAllowlist, expected, String(raw));
  }

  // Padded, empty and unsubstituted forms for DACS_CHAIN_RPC_URL, DACS_TRUSTED_NODE_PUBLIC_KEY and DACS_DIRECTORY_ORIGIN.
  for (const absent of [undefined, '', '${user_config.chain_rpc_url}', 'https://${host}/']) {
    assert.equal(Object.hasOwn(standaloneSettings(validEnv(dir, {DACS_CHAIN_RPC_URL: absent})), 'chainRpcUrl'), false, String(absent));
  }
  assert.equal(standaloneSettings(validEnv(dir, {DACS_CHAIN_RPC_URL: ` ${RPC_ORIGIN} `})).chainRpcUrl, ` ${RPC_ORIGIN} `);
  for (const absent of [undefined, '', '${user_config.trusted_node_public_key}']) {
    assert.equal(Object.hasOwn(standaloneSettings(validEnv(dir, {DACS_TRUSTED_NODE_PUBLIC_KEY: absent})), 'trustedNode'), false, String(absent));
  }
  assert.equal(standaloneSettings(validEnv(dir, {DACS_TRUSTED_NODE_PUBLIC_KEY: ` ${trustedNode.publicKey} `})).trustedNode.publicKey, ` ${trustedNode.publicKey} `);
  for (const absent of [undefined, '', '  ', ' ${DIRECTORY} ']) {
    assert.equal(thrown(() => standaloneSettings(validEnv(dir, {DACS_DIRECTORY_ORIGIN: absent}))).message, 'directory_origin_required', String(absent));
  }
  assert.equal(thrown(() => standaloneSettings(validEnv(dir, {DACS_DIRECTORY_ORIGIN: ` ${DIR_ORIGIN} `}))).message, 'directory_origin_refused');

  // Explicit DACS_DIRECTORY_URL comparison: unset never compares default; same origin passes; different refuses purchase_configuration_refused.
  assert.equal(standaloneSettings(validEnv(dir, {DACS_DIRECTORY_URL: undefined})).directoryOrigin, DIR_ORIGIN);
  assert.equal(standaloneSettings(validEnv(dir, {DACS_DIRECTORY_URL: `${DIR_ORIGIN}/`})).directoryOrigin, DIR_ORIGIN);
  assert.equal(thrown(() => standaloneSettings(validEnv(dir, {DACS_DIRECTORY_URL: 'https://other-dir.invalid'}))).code, 'purchase_configuration_refused');

  // Parse errors of loadConfig propagate unchanged (never wrapped as purchase_configuration_refused).
  for (const badEnv of [
    validEnv(dir, {DEMOS_NETWORK: 'unknown'}),
    validEnv(dir, {DEMOS_NETWORK: 'mainnet', DEMOS_ALLOW_MAINNET: undefined}),
    validEnv(dir, {DEMOS_RECIPIENT_ALLOWLIST: 'not-an-address'}),
    validEnv(dir, {DEMOS_WALLET_MODE: 'full'}),
    validEnv(dir, {DEMOS_RPC_URL: 'ftp://bad.invalid'}),
  ]) {
    const expected = thrown(() => loadConfig(badEnv));
    const actual = thrown(() => standaloneSettings(badEnv));
    assert.equal(actual.message, expected.message);
    assert.notEqual(actual.code, 'purchase_configuration_refused');
  }
  // An invalid DEMOS_DAILY_CAP_DEM does not stop parsing; dailyCapOs is omitted so spending refuses purchase_limit_invalid.
  assert.equal(Object.hasOwn(standaloneSettings(validEnv(dir, {DEMOS_DAILY_CAP_DEM: 'not-a-number'})), 'dailyCapOs'), false);

  // Purchase-only and keystore fences.
  assert.equal(thrown(() => standaloneSettings(validEnv(dir, {DEMOS_WALLET_MODE: undefined}))).code, 'purchase_only_mode_required');
  assert.equal(thrown(() => standaloneSettings(validEnv(dir, {DEMOS_MNEMONIC_FILE: join(dir, 'm.txt')}))).code, 'mnemonic_file_refused');
});

test('checkTrustedNode accepts only a valid reviewed pin and refuses every invalid key without invoking getters or echoing values', async () => {
  const accepted = await checkTrustedNode({...trustedNode}, APPROVED_CHAIN);
  assert.ok(Object.isFrozen(accepted));
  assert.deepEqual(Object.keys(accepted).sort(), ['chainIdentity', 'publicKey']);
  assert.deepEqual(accepted, trustedNode);
  assert.equal(Object.hasOwn(accepted, 'keyObject'), false);

  let getterCalls = 0;
  const getterPublicKey = {chainIdentity: APPROVED_CHAIN};
  Object.defineProperty(getterPublicKey, 'publicKey', {enumerable: true, get() { getterCalls++; return trustedNode.publicKey; }});
  const getterChain = {publicKey: trustedNode.publicKey};
  Object.defineProperty(getterChain, 'chainIdentity', {enumerable: true, get() { getterCalls++; return APPROVED_CHAIN; }});

  const noncanonicalTrailing = `${trustedNode.publicKey.slice(0, 42)}B`;
  const badPins = [
    [undefined, APPROVED_CHAIN],
    [null, APPROVED_CHAIN],
    [{}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN}, APPROVED_CHAIN],
    [{publicKey: trustedNode.publicKey}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: ''}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: '${user_config.trusted_node_public_key}'}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: ` ${trustedNode.publicKey}`}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: `${trustedNode.publicKey} `}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: trustedNode.publicKey.slice(0, 42)}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: `${trustedNode.publicKey}A`}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: `${trustedNode.publicKey.slice(0, 42)}=`}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: noncanonicalTrailing}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: 'A'.repeat(43)}, APPROVED_CHAIN],
    [{chainIdentity: FOREIGN_CHAIN, publicKey: trustedNode.publicKey}, APPROVED_CHAIN],
    [{...trustedNode}, FOREIGN_CHAIN],
    [{chainIdentity: FOREIGN_CHAIN, publicKey: trustedNode.publicKey}, FOREIGN_CHAIN],
    [{...trustedNode, extra: 'x'}, APPROVED_CHAIN],
    [{...trustedNode, [Symbol('k')]: 'x'}, APPROVED_CHAIN],
    [{chainIdentity: APPROVED_CHAIN, publicKey: 12345}, APPROVED_CHAIN],
    [getterPublicKey, APPROVED_CHAIN],
    [getterChain, APPROVED_CHAIN],
  ];
  for (const [pin, chain] of badPins) {
    await assert.rejects(() => checkTrustedNode(pin, chain), error => {
      assert.equal(error.code, 'purchase_composition_invalid');
      assert.deepEqual(error.details, {field: 'trustedNode'});
      // The settings refuse a foreign chain themselves. A refusal of the client's own parser would be the cause.
      if (chain === FOREIGN_CHAIN) assert.equal('cause' in error, false);
      assertNoLeak(error, [trustedNode.publicKey, noncanonicalTrailing, 'A'.repeat(43), FOREIGN_CHAIN, '${user_config.trusted_node_public_key}']);
      return true;
    });
  }
  assert.equal(getterCalls, 0);
});

test('assertApprovedRpcEndpoint admits HTTPS and pinned testnet HTTP, assertPurchaseRpcEndpoint admits HTTPS only, and fresh SDK binding detects identity drift', async () => {
  // Canonical origins, local addresses, and non-origin or malformed controls.
  for (const [input, root] of [
    ['https://h', 'https://h/'],
    ['https://h/', 'https://h/'],
    ['https://h:8443/', 'https://h:8443/'],
    ['http://h/', 'http://h/'],
    ['http://localhost/', 'http://localhost/'],
    ['http://127.0.0.1/', 'http://127.0.0.1/'],
    ['http://[::1]/', 'http://[::1]/'],
  ]) {
    assert.equal(assertApprovedRpcEndpoint(input, {network: 'testnet', chainIdentity: APPROVED_CHAIN}), root, input);
  }
  for (const bad of ['https://h/rpc', 'https://h/?x=1', 'http://h/rpc', 'http://user:pw@node.invalid/', 'https://h/#f', ' https://h', '', undefined]) {
    const err = thrown(() => assertApprovedRpcEndpoint(bad, {network: 'testnet', chainIdentity: APPROVED_CHAIN}));
    assert.equal(err.code, 'rpc_endpoint_mismatch', String(bad));
    assertNoLeak(err, [String(bad), 'user:pw', '/rpc']);
  }
  // Plain HTTP refuses without the approved testnet chain identity or on mainnet.
  for (const opts of [{network: 'testnet'}, {network: 'testnet', chainIdentity: FOREIGN_CHAIN}, {network: 'mainnet', chainIdentity: APPROVED_CHAIN}, {}]) {
    const err = thrown(() => assertApprovedRpcEndpoint('http://h/', opts));
    assert.equal(err.code, 'rpc_endpoint_mismatch', JSON.stringify(opts));
    assertNoLeak(err, ['http://h/', FOREIGN_CHAIN]);
  }
  // Purchase check admits only the HTTPS origins; plain HTTP (including localhost) refuses purchase_https_required.
  for (const [input, root] of [['https://h', 'https://h/'], ['https://h/', 'https://h/'], ['https://h:8443/', 'https://h:8443/']]) {
    assert.equal(assertPurchaseRpcEndpoint(input, {network: 'testnet'}), root, input);
  }
  for (const plain of ['http://h/', 'http://h', 'http://localhost/', 'http://127.0.0.1/', 'http://[::1]/']) {
    const err = thrown(() => assertPurchaseRpcEndpoint(plain, {network: 'testnet'}));
    assert.equal(err.code, 'purchase_https_required', plain);
    assertNoLeak(err, [plain]);
  }
  for (const bad of ['https://h/rpc', 'https://h/?x=1', 'http://h/rpc', 'http://user:pw@node.invalid/', ' https://h', '', undefined]) {
    const err = thrown(() => assertPurchaseRpcEndpoint(bad, {network: 'testnet'}));
    assert.equal(err.code, 'rpc_endpoint_mismatch', String(bad));
    assertNoLeak(err, [String(bad), 'user:pw', '/rpc']);
  }

  // Pass each accepted reading origin to real SDK createNodeTransportOwner and fresh createDemosNetworkBinder.
  for (const input of ['https://h', 'https://h:8443/', 'http://h/']) {
    const endpoint = assertApprovedRpcEndpoint(input, {network: 'testnet', chainIdentity: APPROVED_CHAIN});
    let hash = APPROVED_CHAIN;
    const fetchImpl = async (url, init) => {
      assert.equal(String(url), endpoint);
      const {message, data} = JSON.parse(init.body).params[0];
      assert.equal(message, 'getBlockByNumber');
      assert.equal(data.blockNumber, 0);
      const body = {result: 200, require_reply: false, extra: '', response: {id: 0, number: 0, hash, status: 'confirmed', content: {}}};
      return Object.defineProperty(new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}}), 'url', {value: endpoint});
    };
    const owner = createNodeTransportOwner({endpoint, transportAuthority: 'dacs-stdio-buyer', fetchImpl, chainIdentity: APPROVED_CHAIN});
    try {
      const reader = {
        getContext: () => owner.getContext(),
        async getBlockByNumber(blockNumber) {
          const res = await owner.fetchImpl(endpoint, {
            method: 'POST', headers: {'content-type': 'application/json'},
            body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'nodeCall', params: [{message: 'getBlockByNumber', data: {blockNumber}}]}),
          });
          return {value: await res.json(), context: owner.getContext(), observedAt: 1_700_000_000_000, fromCache: false, redirected: false};
        },
      };
      const binder = createDemosNetworkBinder({
        expected: {
          network: TP1_APPROVED_IDENTITY_RECORD.network,
          pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
          chainIdentity: APPROVED_CHAIN,
          endpoint,
          transportAuthority: 'dacs-stdio-buyer',
        },
        reader,
        now: () => 1_700_000_000_000,
      });
      const first = await binder.bind();
      assert.equal(first.endpoint, endpoint);
      hash = FOREIGN_CHAIN;
      await assert.rejects(() => binder.bind(), {code: 'identity_mismatch'});
    } finally {
      await owner.close();
    }
  }
});

test('loadResolutionSettings reads only public settings, never touches passphrase sentinels, and refuses each missing required setting', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-res-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const ks = join(dir, 'buyer.keystore');
  writeFileSync(ks, JSON.stringify({version: 1, address: PAYEE_B}));
  writeFileSync(join(dir, 'limits.json'), JSON.stringify({version: 1, dailyCapOs: String(1_000n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z'}) + '\n');

  let secretReads = 0;
  function envWithSentinels(overrides = {}) {
    const base = validEnv(dir, overrides);
    delete base.DEMOS_KEYSTORE_PASSPHRASE;
    delete base.DEMOS_KEYSTORE_PASSPHRASE_FILE;
    Object.defineProperty(base, 'DEMOS_KEYSTORE_PASSPHRASE', {enumerable: true, get() { secretReads++; return 'SENTINEL_PASSPHRASE'; }});
    Object.defineProperty(base, 'DEMOS_KEYSTORE_PASSPHRASE_FILE', {enumerable: true, get() { secretReads++; return '/nonexistent/SENTINEL_FILE'; }});
    return base;
  }

  const resolved = await loadResolutionSettings(envWithSentinels());
  assert.equal(secretReads, 0);
  assert.ok(Object.isFrozen(resolved));
  assert.equal(resolved.walletMode, 'keystore');
  assert.equal(resolved.chainRpcUrl, `${RPC_ORIGIN}/`);
  assert.deepEqual(resolved.trustedNode, trustedNode);
  assert.equal(Object.hasOwn(resolved.trustedNode, 'keyObject'), false);
  assert.equal(resolved.approvalOrigin, BUYER_APPROVAL_ORIGIN);
  assert.equal(resolved.writesEnabled, true);
  assert.equal(resolved.dailyCapOs, 100_000_000_000n);
  assert.equal(Object.hasOwn(resolved, 'keystorePassphrase'), false);
  assert.equal(Object.hasOwn(resolved, 'keystorePassphraseFile'), false);
  assert.doesNotMatch(JSON.stringify(resolved, (_, v) => typeof v === 'bigint' ? v.toString() : v), /SENTINEL_/);

  // DEMOS_MCP_ENABLE_WRITES unset -> writesEnabled is false, and factory get() refuses purchase_configuration_refused.
  const disabled = await loadResolutionSettings(envWithSentinels({DEMOS_MCP_ENABLE_WRITES: undefined}));
  assert.equal(disabled.writesEnabled, false);
  const fDisabled = createPurchaseFactory(disabled, {
    fetchImpl: async () => assert.fail('no network'), clock: {now: () => 1_700_000_000_000},
    disconnect: new AbortController(), stopWithClient: page => page,
    stepFeeCeilings: () => ({sessionCeilingOs: '18000000000', passCeilingOs: '18000000000'}), exit: () => assert.fail('no exit'),
  });
  await assert.rejects(fDisabled.get(), {code: 'purchase_configuration_refused', details: {field: 'writesEnabled'}});

  // Missing DEMOS_DAILY_CAP_DEM omits dailyCapOs so factory get() refuses purchase_limit_invalid.
  const noCap = await loadResolutionSettings(envWithSentinels({DEMOS_DAILY_CAP_DEM: undefined}));
  assert.equal(Object.hasOwn(noCap, 'dailyCapOs'), false);
  const fNoCap = createPurchaseFactory(noCap, {
    fetchImpl: async () => assert.fail('no network'), clock: {now: () => 1_700_000_000_000},
    disconnect: new AbortController(), stopWithClient: page => page,
    stepFeeCeilings: () => ({sessionCeilingOs: '18000000000', passCeilingOs: '18000000000'}), exit: () => assert.fail('no exit'),
  });
  await assert.rejects(fNoCap.get(), {code: 'purchase_limit_invalid'});

  // Leaving out each required setting alone refuses before opening any purchase file.
  for (const [label, overrides, code] of [
    ['missing wallet mode', {DACS_BUYER_WALLET_MODE: undefined}, 'wallet_mode_required'],
    ['contradictory buyer network', {DACS_BUYER_NETWORK: 'mainnet'}, 'non_testnet_refused'],
    ['missing purchase-only', {DEMOS_WALLET_MODE: undefined}, 'purchase_only_mode_required'],
    ['missing directory origin', {DACS_DIRECTORY_ORIGIN: undefined}, 'directory_origin_required'],
    ['missing chain RPC (legacy DEMOS_RPC_URL alone does not satisfy)', {DACS_CHAIN_RPC_URL: undefined, DEMOS_RPC_URL: `${RPC_ORIGIN}/`}, 'rpc_endpoint_mismatch'],
    ['plain HTTP chain RPC', {DACS_CHAIN_RPC_URL: 'http://rpc.invalid/'}, 'purchase_https_required'],
    ['missing trusted node key', {DACS_TRUSTED_NODE_PUBLIC_KEY: undefined}, 'purchase_composition_invalid'],
    ['invalid trusted node key', {DACS_TRUSTED_NODE_PUBLIC_KEY: 'A'.repeat(43)}, 'purchase_composition_invalid'],
  ]) {
    await assert.rejects(() => loadResolutionSettings(envWithSentinels(overrides)), error => {
      assert.equal(error.code ?? error.message, code, label);
      return true;
    }, label);
  }
  assert.equal((await loadResolutionSettings(envWithSentinels({DACS_BUYER_NETWORK: 'demos-testnet'}))).network, 'testnet');
  assert.equal(secretReads, 0);
});

test('the path of the password file goes from the settings to the factory, and only the factory reads the file', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'settings-file-'))), passFile = join(dir, 'named.passphrase'), secret = 'TEST-password-in-a-file';
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, 'buyer.keystore'), JSON.stringify({version: 1, address: PAYEE_B}));
  writeFileSync(join(dir, 'limits.json'), JSON.stringify({version: 1, dailyCapOs: String(1_000n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z'}) + '\n');
  const env = extra => validEnv(dir, {DACS_CHAIN_RPC_URL: `${RPC_ORIGIN}/`, ...extra}), fileOnly = {DEMOS_KEYSTORE_PASSPHRASE: undefined, DEMOS_KEYSTORE_PASSPHRASE_FILE: passFile};
  const configOf = extra => purchaseConfigOf(standaloneSettings(env(extra)));

  // With the member the factory's config has exactly that path. Without it the config has no such member.
  assert.deepEqual([configOf(fileOnly).keystorePassphraseFile, Object.hasOwn(configOf(fileOnly), 'keystorePassphrase')], [passFile, false]);
  assert.equal(Object.hasOwn(configOf(), 'keystorePassphraseFile'), false);
  // Both set: both go on as they are, and the reader takes the setting.
  const both = configOf({DEMOS_KEYSTORE_PASSPHRASE_FILE: passFile});
  assert.deepEqual([both.keystorePassphrase, both.keystorePassphraseFile], ['secret-passphrase-value', passFile]);
  assert.equal(readPassphrase(both), 'secret-passphrase-value');

  // The default keystore has a default file beside it. The settings of a purchase name it, and the settings of the resolution do not.
  const byDefault = {DEMOS_KEYSTORE: undefined, DEMOS_KEYSTORE_PASSPHRASE: undefined, DEMOS_KEYSTORE_PASSPHRASE_FILE: undefined};
  assert.equal(configOf(byDefault).keystorePassphraseFile, join(dir, 'wallet.passphrase'));
  const resolution = await loadResolutionSettings(env(byDefault));
  assert.equal(resolution.keystorePath, join(dir, 'wallet.keystore.json'));
  assert.deepEqual(['keystorePassphrase', 'keystorePassphraseFile'].map(name => Object.hasOwn(resolution, name)), [false, false]);
  assert.ok(!inspect(resolution, {depth: Infinity}).includes('wallet.passphrase'));

  // A file that cannot be used refuses in the factory before the first node request. With a usable file at that path the same settings reach the node.
  const errors = [], get = async () => {
    let requests = 0;
    const factory = createPurchaseFactory(configOf(fileOnly), {
      fetchImpl: async () => { requests++; throw Error('no node here'); }, clock: {now: () => 1_700_000_000_000}, disconnect: new AbortController(), stopWithClient: page => page,
      stepFeeCeilings: () => ({sessionCeilingOs: '18000000000', passCeilingOs: '18000000000'}), exit: () => assert.fail('no exit'),
    });
    const error = await factory.get().then(() => assert.fail('no node, no factory'), refused => refused);
    await factory.close();
    errors.push(error);
    return [error.code, requests > 0];
  };
  assert.deepEqual(await get(), ['keystore_passphrase_unavailable', false], 'no file');
  for (const [name, text, mode] of [['an empty file', '', 0o600], ['a file that others can read', secret, 0o644], ['a file without the right to read it', secret, 0o000]]) {
    rmSync(passFile, {force: true});
    writeFileSync(passFile, text);
    chmodSync(passFile, mode);
    assert.deepEqual(await get(), ['keystore_passphrase_unavailable', false], name);
  }
  chmodSync(passFile, 0o600);
  assert.deepEqual(await get(), ['testnet_admission_refused', true]);
  // Neither the path nor the content is in an error, also when another setting is at fault.
  errors.push(thrown(() => standaloneSettings(env({...fileOnly, DACS_DIRECTORY_ORIGIN: undefined}))), thrown(() => purchaseToolsConfig(validActiveConfig({keystorePassphraseFile: passFile, extra: 1}))));
  const shown = inspect(errors, {depth: Infinity, showHidden: true});
  for (const hidden of [passFile, secret]) assert.ok(!shown.includes(hidden), hidden);
});

test('standaloneSettings refuses a missing keystore passphrase before opening anything, while loadResolutionSettings needs none', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'settings-pass-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const passFile = join(dir, 'wallet.passphrase');
  const fileSecret = 'unopened-file-secret-value';
  writeFileSync(passFile, `${fileSecret}\n`, {mode: 0o600});

  // Neither setting set.
  {
    const err = thrown(() => standaloneSettings(validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE: undefined, DEMOS_KEYSTORE_PASSPHRASE_FILE: undefined})));
    assert.equal(err.code, 'keystore_passphrase_required');
    assert.equal(err.message, 'keystore_passphrase_required');
  }

  // Empty, whitespace or unsubstituted value, without a file setting or with one that is empty or unsubstituted.
  for (const empty of ['', '   ', '${user_config.keystore_passphrase}']) for (const file of [undefined, '', '${user_config.keystore_passphrase_file}']) {
    const err = thrown(() => standaloneSettings(validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE: empty, DEMOS_KEYSTORE_PASSPHRASE_FILE: file})));
    assert.equal(err.code, 'keystore_passphrase_required', String(empty));
    assert.equal(err.message, 'keystore_passphrase_required', String(empty));
    assertNoLeak(err, [empty, file]);
  }

  // Only DEMOS_KEYSTORE_PASSPHRASE_FILE given: the settings pass with its path, without a password and without the content of the file.
  for (const missingDirect of [undefined, '', '  ']) {
    const fileOnly = standaloneSettings(validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE: missingDirect, DEMOS_KEYSTORE_PASSPHRASE_FILE: passFile}));
    assert.deepEqual([fileOnly.keystorePassphraseFile, Object.hasOwn(fileOnly, 'keystorePassphrase')], [passFile, false]);
    assert.ok(!inspect(fileOnly, {depth: Infinity}).includes(fileSecret));
  }

  // Complete settings pass and omit keystorePassphraseFile.
  const complete = standaloneSettings(validEnv(dir));
  assert.equal(complete.walletMode, 'keystore');
  assert.equal(complete.keystorePassphrase, 'secret-passphrase-value');
  assert.equal(Object.hasOwn(complete, 'keystorePassphraseFile'), false);

  // Resolution settings still need neither passphrase setting.
  const resEnv = validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE: undefined, DEMOS_KEYSTORE_PASSPHRASE_FILE: undefined});
  const resolved = await loadResolutionSettings(resEnv);
  assert.equal(Object.hasOwn(resolved, 'keystorePassphrase'), false);

  // Nothing was opened (no fs, no fetch, no sqlite) in any of these cases, and a file that is not there is no fault of the settings.
  const cases = [
    validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE: undefined, DEMOS_KEYSTORE_PASSPHRASE_FILE: undefined}),
    validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE: '', DEMOS_KEYSTORE_PASSPHRASE_FILE: undefined}),
    validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE: undefined, DEMOS_KEYSTORE_PASSPHRASE_FILE: passFile}),
    validEnv(dir, {DEMOS_KEYSTORE_PASSPHRASE: undefined, DEMOS_KEYSTORE_PASSPHRASE_FILE: join(dir, 'not-there')}),
  ];
  const parsed = await settingsChild(cases);
  assert.deepEqual(parsed.touched, []);
  assert.equal(parsed.sqliteLoaded, false);
  assert.deepEqual(parsed.results.map(r => [r.threw, r.code]), [
    [true, 'keystore_passphrase_required'],
    [true, 'keystore_passphrase_required'],
    [false, undefined],
    [false, undefined],
  ]);
  assert.deepEqual(parsed.results.slice(2).map(r => r.keystorePassphraseFile), [passFile, join(dir, 'not-there')]);
});
