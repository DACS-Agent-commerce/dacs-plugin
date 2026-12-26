import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDemosNetworkBinder} from '@kynesyslabs/dacs-client';
import {createNodeTransportOwner} from '@kynesyslabs/dacs-client/node-wallet';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {loadConfig} from '../../../dist/config.js';
import {BUYER_APPROVAL_ORIGIN, purchaseToolsConfig, standaloneSettings} from '../../src/purchase-settings.mjs';
import {assertApprovedRpcEndpoint, assertPurchaseRpcEndpoint} from '../../src/rpc-binding.mjs';
import {createPayeeAllowlist, purchaseConfigOf} from '../../src/runtime.mjs';
import {assertDailyLimit} from '../../src/daily-limit.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const json = path => JSON.parse(readFileSync(join(root, path), 'utf8'));
const active = {
  DEMOS_WALLET_MODE: 'purchase-only', DACS_BUYER_WALLET_MODE: 'keystore',
  DACS_DIRECTORY_ORIGIN: 'https://directory.invalid',
};
const settings = async env => {
  const {pluginPurchaseSettings} = await import('../../../dist/purchase-entry.js');
  return pluginPurchaseSettings(loadConfig(env));
};
const checked = async env => purchaseToolsConfig({...await settings(env), approvalOrigin: BUYER_APPROVAL_ORIGIN});

test('A wallet-mode setting nobody touched starts the plugin, and one that cannot be read stops it.', t => {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-mode-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const off = {DEMOS_WALLET_MODE: 'off', DACS_BUYER_WALLET_MODE: 'off'};
  for (const env of [{}, off]) {
    const config = loadConfig(env);
    assert.equal(config.purchaseOnly, false);
    assert.equal(config.buyerWalletMode, undefined);
  }
  function refuses(env, message) {
    const result = spawnSync(process.execPath, [join(root, 'dist/index.js')], {
      env: {HOME: dir, DEMOS_STATE_DIR: dir, ...env}, input: '', encoding: 'utf8', timeout: 90_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    const nativeNotice = 'bigint: Failed to load bindings, pure JS will be used (try npm run rebuild?)\n';
    assert.equal(result.stderr.replace(nativeNotice, '').trim(), 'demos-mcp: ' + message);
    assert.deepEqual(readdirSync(dir), []);
  }
  for (const [name, message] of [
    ['DEMOS_WALLET_MODE', 'The wallet mode setting (DEMOS_WALLET_MODE) must be off or purchase-only. Correct it in the plugin settings and restart.'],
    ['DACS_BUYER_WALLET_MODE', 'The buyer wallet setting (DACS_BUYER_WALLET_MODE) must be off or keystore. Correct it in the plugin settings and restart.'],
  ]) {
    for (const text of ['', '${user_config.mode}', 'unknown', ' off', 'keystore ']) {
      const env = {...off, [name]: text};
      assert.throws(() => loadConfig(env), {code: 'wallet_mode_invalid', message});
      refuses(env, message);
    }
    if (name === 'DACS_BUYER_WALLET_MODE') refuses({...active, [name]: 'plaintext'}, message);
  }
  for (const DEMOS_KEYSTORE of [undefined, join(dir, 'store')]) {
    refuses({...active, DEMOS_KEYSTORE, DEMOS_MNEMONIC_FILE: join(dir, 'phrase')},
      'Unset DEMOS_MNEMONIC_FILE when both wallet modes are on (mnemonic_file_refused).');
  }
  for (const origin of [undefined, '', '   ', '${user_config.directory_origin}']) {
    refuses({...active, DACS_DIRECTORY_ORIGIN: origin}, 'directory_origin_required');
  }
  refuses({...active, DEMOS_NETWORK: 'mainnet'}, 'DEMOS_NETWORK=mainnet requires DEMOS_ALLOW_MAINNET=1 (explicit opt-in for real value)');
  for (const network of ['testnet', 'mainnet']) {
    refuses({...active, DEMOS_NETWORK: network, DEMOS_RPC_URL: 'https://legacy.invalid', DEMOS_ALLOW_MAINNET: '1'}, 'purchase_configuration_refused');
  }
});

test('Buyer keystore mode requires the phrase file setting to be unset', async () => {
  const env = {...active, DEMOS_KEYSTORE: 'store', DEMOS_MNEMONIC_FILE: 'private-phrase-file'};
  await assert.rejects(settings(env), {
    code: 'mnemonic_file_refused', message: 'Unset DEMOS_MNEMONIC_FILE when both wallet modes are on (mnemonic_file_refused).',
  });
  assert.equal(await settings({...env, DEMOS_WALLET_MODE: 'off'}), undefined);
  assert.equal(await settings({...env, DACS_BUYER_WALLET_MODE: 'off'}), undefined);
});

async function checkBinding(endpoint) {
  const {network, pinVersion, chainIdentity} = TP1_APPROVED_IDENTITY_RECORD;
  const transportAuthority = 'dacs-stdio-buyer';
  const now = () => 1_700_000_000_000;
  let reads = 0;
  const owner = createNodeTransportOwner({
    endpoint, transportAuthority, chainIdentity,
    async fetchImpl(url) {
      assert.equal(String(url), endpoint);
      reads++;
      const response = {id: 0, number: 0, hash: chainIdentity, status: 'confirmed', content: {}};
      const body = Response.json({result: 200, require_reply: false, extra: '', response});
      return Object.defineProperty(body, 'url', {value: endpoint});
    },
  });
  try {
    const reader = {
      getContext: () => owner.getContext(),
      async getBlockByNumber(blockNumber) {
        assert.equal(blockNumber, 0);
        const request = {message: 'getBlockByNumber', data: {blockNumber}};
        const result = await owner.fetchImpl(endpoint, {
          method: 'POST', headers: {'content-type': 'application/json'},
          body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'nodeCall', params: [request]}),
        });
        return {value: await result.json(), context: owner.getContext(), observedAt: now(), fromCache: false, redirected: false};
      },
    };
    const binder = createDemosNetworkBinder({expected: {network, pinVersion, chainIdentity, endpoint, transportAuthority}, reader, now});
    assert.equal((await binder.bind()).endpoint, endpoint);
    assert.equal(reads, 1);
  } finally {
    await owner.close();
  }
}

test('The plugin passes the configured chain origin to the buyer.', async () => {
  const {userConfig} = json('.claude-plugin/plugin.json');
  const {env} = json('.mcp.json').mcpServers.demos;
  const options = {};
  for (const [key, name, value] of [
    ['wallet_mode', 'DEMOS_WALLET_MODE', 'purchase-only'],
    ['buyer_wallet_mode', 'DACS_BUYER_WALLET_MODE', 'keystore'],
    ['directory_origin', 'DACS_DIRECTORY_ORIGIN', active.DACS_DIRECTORY_ORIGIN],
    ['chain_rpc_url', 'DACS_CHAIN_RPC_URL', 'https://h'],
    ['trusted_node_public_key', 'DACS_TRUSTED_NODE_PUBLIC_KEY', ' padded key '],
  ]) {
    assert.equal(userConfig[key].default, key.endsWith('mode') ? 'off' : '');
    assert.equal(env[name], '${user_config.' + key + '}');
    options[name] = env[name].replace('${user_config.' + key + '}', value);
  }
  const chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  const actual = await checked({...options, DEMOS_RPC_URL: 'https://legacy.invalid'});
  assert.equal(actual.directoryOrigin, active.DACS_DIRECTORY_ORIGIN);
  assert.equal(actual.chainRpcUrl, 'https://h');
  assert.equal(actual.expectedChainIdentity, chainIdentity);
  assert.deepEqual(actual.trustedNode, {chainIdentity, publicKey: ' padded key '});
  const read = (url, identity = chainIdentity) => assertApprovedRpcEndpoint(url, {network: 'testnet', chainIdentity: identity});
  const buy = url => assertPurchaseRpcEndpoint(url, {network: 'testnet'});
  for (const url of ['https://h', 'https://h/', 'https://h:8443/', 'http://h/']) {
    const {chainRpcUrl} = await settings({...options, DACS_CHAIN_RPC_URL: url});
    assert.equal(read(chainRpcUrl), new URL(url).href);
    await checkBinding(read(chainRpcUrl));
    if (url.startsWith('https:')) assert.equal(buy(chainRpcUrl), new URL(url).href);
    else assert.throws(() => buy(chainRpcUrl), {code: 'purchase_https_required'});
  }
  for (const key of [undefined, '', '${user_config.key}']) {
    assert.equal(Object.hasOwn(await settings({...options, DACS_TRUSTED_NODE_PUBLIC_KEY: key}), 'trustedNode'), false);
  }
  for (const url of [undefined, '', 'https://${host}/', ' https://h ', 'https://h/rpc', 'https://h/?x=1', 'https://h/#f', 'http://h/rpc', Object.assign(new URL('http://h/'), {username: 'user', password: 'pw'}).href]) {
    const config = loadConfig({...options, DACS_CHAIN_RPC_URL: url});
    assert.equal(config.chainRpcUrl, url && !url.includes('${') ? url : undefined);
    for (const check of [read, buy]) assert.throws(() => check(config.chainRpcUrl), {code: 'rpc_endpoint_mismatch'});
  }
  assert.throws(() => assertApprovedRpcEndpoint('http://h/', {network: 'testnet'}), {code: 'rpc_endpoint_mismatch'});
  for (const id of [null, 'mainnet', 'unknown']) assert.throws(() => read('http://h/', id), {code: 'rpc_endpoint_mismatch'});
});

test('Only both modes select the buyer and only an explicit daily limit travels with its password settings', async () => {
  for (const wallet of [undefined, 'off', 'purchase-only']) for (const buyer of [undefined, 'off', 'keystore']) {
    if (wallet === 'purchase-only' && buyer === 'keystore') continue;
    assert.equal(await settings({DEMOS_WALLET_MODE: wallet, DACS_BUYER_WALLET_MODE: buyer}), undefined);
  }
  const {pluginPurchaseSettings} = await import('../../../dist/purchase-entry.js');
  const config = loadConfig(active);
  for (const keystorePassphraseFile of ['', null, false]) {
    await assert.rejects(pluginPurchaseSettings({...config, keystorePassphraseFile}), {code: 'purchase_config_invalid'});
  }
  for (const writesEnabled of [undefined, 'yes']) {
    await assert.rejects(pluginPurchaseSettings({...config, writesEnabled}), {code: 'purchase_config_invalid'});
  }
  for (const cap of [undefined, '', '  ', '${user_config.daily_cap_dem}']) {
    const env = {...active, DEMOS_DAILY_CAP_DEM: cap};
    assert.equal(loadConfig(env).dailyCapOs, 10_000_000_000n);
    const config = purchaseConfigOf(await checked(env));
    assert.equal(Object.hasOwn(config, 'dailyCapOs'), false);
    assert.throws(() => assertDailyLimit(config), {code: 'purchase_limit_invalid'});
  }
  for (const values of [{}, {DEMOS_KEYSTORE: 'store', DEMOS_KEYSTORE_PASSPHRASE: 'fixture'},
    {DEMOS_KEYSTORE: 'store', DEMOS_KEYSTORE_PASSPHRASE_FILE: 'file', DEMOS_MCP_ENABLE_WRITES: '1'}]) {
    const env = {...active, ...values, DEMOS_DAILY_CAP_DEM: '2.5'};
    const parsed = loadConfig(env);
    const config = purchaseConfigOf(await checked(env));
    assert.equal(config.walletMode, 'keystore');
    assert.equal(config.dailyCapOs, 2_500_000_000n);
    assert.equal(config.writesEnabled, values.DEMOS_MCP_ENABLE_WRITES === '1');
    assert.equal(config.approvalOrigin, BUYER_APPROVAL_ORIGIN);
    for (const key of ['network', 'stateDir', 'keystorePath', 'keystorePassphrase', 'keystorePassphraseFile']) {
      assert.equal(config[key], parsed[key]);
      assert.equal(Object.hasOwn(config, key), parsed[key] !== undefined);
    }
  }
});

test('A seller whose address is not on the allowed list gets no purchase.', async () => {
  const payee = '0x' + 'ab'.repeat(32), other = '0x' + 'cd'.repeat(32);
  for (const [text, allowed] of [[undefined, true], ['', true], ['   ', true], [',,,', false], [other, false],
    [payee, true], [payee.toUpperCase(), true], [other + ',' + payee, true], [payee + ' ' + other, true]]) {
    const env = {...active, DEMOS_RECIPIENT_ALLOWLIST: text};
    const config = purchaseConfigOf(await checked(env));
    assert.deepEqual(config.recipientAllowlist, standaloneSettings(env).recipientAllowlist);
    const check = createPayeeAllowlist(config.recipientAllowlist);
    if (allowed) assert.equal(check(payee.toUpperCase()), undefined);
    else assert.throws(() => check(payee), {code: 'purchase_payee_not_allowed'});
  }
  const invalid = {...active, DEMOS_RECIPIENT_ALLOWLIST: 'malformed'};
  assert.throws(() => standaloneSettings(invalid), /invalid Demos address/);
  await assert.rejects(settings(invalid), /invalid Demos address/);
});
