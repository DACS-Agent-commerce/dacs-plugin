/**
 * The real DemosChain.openWallet runs the caller's recheck after the node connection and before
 * the SDK loads the key. Only the SDK's connect and connectWallet are replaced, by recording doubles.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Demos } from '@kynesyslabs/demosdk/websdk';
import { DemosChain } from '../../src/chain.js';
import { loadConfig } from '../../src/config.js';
import { encryptMnemonic, writeKeystore } from '../../src/keystore.js';
import { SecretGuard } from '../../src/secrets.js';
import { createLegacyWalletOpener } from '../../src/wallet-policy.js';
import { MNEMONIC, PASSPHRASE } from '../helpers.js';

const KEY_LOAD_REACHED = 'the SDK key load was reached';
const RECHECK_REFUSED = 'recheck refused';

/** Replaces the SDK's connect and connectWallet; `connect` resolves when `releaseConnect` is called. */
function sdkDoubles(t: TestContext) {
  const order: string[] = [];
  let releaseConnect: () => void = () => {};
  t.mock.method(Demos.prototype, 'connect', async () => {
    order.push('connect');
    await new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    return true;
  });
  t.mock.method(Demos.prototype, 'connectWallet', async () => {
    order.push('connectWallet');
    throw new Error(KEY_LOAD_REACHED);
  });
  return { order, releaseConnect: () => releaseConnect() };
}

function newChain() {
  return new DemosChain('http://127.0.0.1:1', new SecretGuard());
}

test('the real openWallet runs the recheck after connecting and before the key loads', async (t) => {
  const sdk = sdkDoubles(t);
  const opening = newChain().openWallet(MNEMONIC, () => sdk.order.push('recheck'));
  sdk.releaseConnect();
  await assert.rejects(opening, new RegExp(KEY_LOAD_REACHED));
  assert.deepEqual(sdk.order, ['connect', 'recheck', 'connectWallet']);
});

test('a recheck that throws stops the real openWallet before connectWallet runs', async (t) => {
  const sdk = sdkDoubles(t);
  const opening = newChain().openWallet(MNEMONIC, () => {
    throw new Error(RECHECK_REFUSED);
  });
  sdk.releaseConnect();
  await assert.rejects(opening, new RegExp(RECHECK_REFUSED));
  assert.deepEqual(sdk.order, ['connect']);
});

/** An opener with writes on. Its wallet is the mnemonic file, or with `keystore` the keystore path, as fixed at start-up. */
function openerWithWrites({ keystore = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'open-wallet-recheck-'));
  writeFileSync(join(dir, 'mnemonic'), MNEMONIC, { mode: 0o600 });
  const keystorePath = join(dir, 'wallet.keystore.json');
  if (keystore) writeKeystore(keystorePath, encryptMnemonic(MNEMONIC, PASSPHRASE, { N: 2 ** 14 }));
  const source = keystore ? { DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE } : { DEMOS_MNEMONIC_FILE: join(dir, 'mnemonic') };
  const config = loadConfig({ DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, ...source });
  config.rpcIsKnownTestnet = true;
  const open = createLegacyWalletOpener(config, new SecretGuard(), newChain());
  return { dir, keystorePath, open };
}

/** The file each marker is, and whether its wallet is a keystore: only a keystore can be purchase-only. */
const MARKERS: Record<string, { keystore: boolean; file: (paths: { dir: string; keystorePath: string }) => string }> = {
  STOP: { keystore: false, file: ({ dir }) => join(dir, 'STOP') },
  KILL: { keystore: false, file: ({ dir }) => join(dir, 'KILL') },
  'purchase-only': { keystore: true, file: ({ keystorePath }) => `${keystorePath}.purchase-only` },
};

for (const [name, { keystore, file }] of Object.entries(MARKERS)) {
  test(`a ${name} marker added while the node connection is pending means the key load is never reached`, async (t) => {
    const sdk = sdkDoubles(t);
    const { dir, keystorePath, open } = openerWithWrites({ keystore });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const opening = open();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(sdk.order, ['connect'], 'control: the connection is pending');
    writeFileSync(file({ dir, keystorePath }), '');
    sdk.releaseConnect();
    await assert.rejects(opening, (e: Error) => e.message !== KEY_LOAD_REACHED && /Writes are stopped|purchase-only wallet/.test(e.message));
    assert.deepEqual(sdk.order, ['connect']);
  });
}

for (const [name, keystore] of [['mnemonic file', false], ['keystore', true]] as const) {
  test(`without a marker the real opener of a ${name} goes on to the key load after the connection`, async (t) => {
    const sdk = sdkDoubles(t);
    const { dir, open } = openerWithWrites({ keystore });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const opening = open();
    await new Promise<void>((resolve) => setImmediate(resolve));
    sdk.releaseConnect();
    await assert.rejects(opening, new RegExp(KEY_LOAD_REACHED));
    assert.deepEqual(sdk.order, ['connect', 'connectWallet']);
  });
}
