// The testnet-tp1 embedded wallet setting: it is admitted only with SDK purchases on, over an https root chain node
// URL and the network of the SDK's approved record. Each refusal row has a control that corrects only the refused
// value, which then passes the TP-1 check and stops at the next on-mode check (a missing evidence recorder).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as recorderNamespace from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { ConfigError, loadConfig } from '../src/config.mjs';

const ENABLED = Object.freeze({
  DACS_PUBLIC_ORIGIN: 'https://plugin.example', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: '/nonexistent-not-opened',
  DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: 'https://node.example', DACS_CHAIN_NETWORK: 'demos-testnet',
  DACS_TP1_TRANSPORT_AUTHORITY: 'tp1-node', DACS_EMBEDDED_WALLET_WRITES: 'testnet-tp1',
});
// An evidence recorder subpath without createPurchaseEvidenceRecorder: the on-mode check after the TP-1 check refuses it.
const NO_RECORDER = Object.freeze({});
const TP1_URL_REFUSAL = /DACS_EMBEDDED_WALLET_WRITES=testnet-tp1 requires DACS_CHAIN_RPC_URL to be an https, non-loopback root/;
const TP1_NETWORK_REFUSAL = /DACS_EMBEDDED_WALLET_WRITES=testnet-tp1 requires DACS_CHAIN_NETWORK=demos-testnet/;

const refusal = (env, namespace = NO_RECORDER) => {
  try {
    loadConfig(env, { recorderNamespace: namespace });
  } catch (error) {
    return error;
  }
  assert.fail('loadConfig accepted the settings');
};

test('testnet-tp1 is refused unless purchases are on, the chain URL and network satisfy the pinned testnet endpoint rule', async (t) => {
  await t.test('purchases off refuses with the setting message', () => {
    const error = refusal({ ...ENABLED, DACS_SDK_PURCHASES: 'off' });
    assert.ok(error instanceof ConfigError);
    assert.equal(error.message, 'DACS_EMBEDDED_WALLET_WRITES=testnet-tp1 requires DACS_SDK_PURCHASES=on');
  });

  const rows = [
    ['a missing chain URL', { DACS_CHAIN_RPC_URL: undefined }, TP1_URL_REFUSAL],
    ['a loopback chain URL', { DACS_CHAIN_RPC_URL: 'https://localhost:8443' }, TP1_URL_REFUSAL],
    ['a chain URL with a path', { DACS_CHAIN_RPC_URL: 'https://node.example/rpc' }, TP1_URL_REFUSAL],
    ['a chain URL with a query', { DACS_CHAIN_RPC_URL: 'https://node.example/?node=1' }, TP1_URL_REFUSAL],
    ['another network', { DACS_CHAIN_NETWORK: 'demos-mainnet' }, TP1_NETWORK_REFUSAL],
    ['no network', { DACS_CHAIN_NETWORK: undefined }, TP1_NETWORK_REFUSAL],
  ];
  for (const [name, change, message] of rows) {
    await t.test(`${name} is refused tp1_local_binding_invalid, and correcting it reaches the recorder check`, () => {
      const error = refusal({ ...ENABLED, ...change });
      assert.ok(error instanceof ConfigError);
      assert.equal(error.code, 'tp1_local_binding_invalid');
      assert.match(error.message, message);
      assert.equal(refusal(ENABLED).code, 'sdk_part_missing');
    });
  }

  await t.test('an http public root is refused as before, and the same host as an https root passes the endpoint check', () => {
    const error = refusal({ ...ENABLED, DACS_CHAIN_RPC_URL: 'http://node.example' });
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, /DACS_CHAIN_RPC_URL must use https/);
    assert.equal(refusal({ ...ENABLED, DACS_CHAIN_RPC_URL: 'https://node.example' }).code, 'sdk_part_missing');
  });

  await t.test('the GitHub fixture lookup is refused with testnet-tp1', () => {
    const error = refusal({ ...ENABLED, DACS_EMBEDDED_WALLET_GITHUB_API_ORIGIN: 'https://github.example' }, recorderNamespace);
    assert.match(error.message, /applies only to the simulated-loopback profile/);
  });

  await t.test('another setting value is refused with the full value list', () => {
    assert.match(refusal({ ...ENABLED, DACS_EMBEDDED_WALLET_WRITES: 'testnet' }).message, /must be off, simulated-loopback, testnet-held or testnet-tp1/);
  });

  await t.test('the accepted settings give the fields the profile and authority routes read', () => {
    const config = loadConfig(ENABLED, { recorderNamespace });
    assert.equal(config.embeddedWallet.writes, 'testnet-tp1');
    assert.equal(config.sdkPurchases, 'on');
    assert.equal(config.chain.rpcUrl, 'https://node.example');
    assert.equal(config.chain.network, 'demos-testnet');
    assert.equal(config.publicOrigin, 'https://plugin.example');
    assert.equal(config.tp1TransportAuthority, 'tp1-node');
  });
});
