import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPurchaseRuntime} from '../../src/runtime.mjs';
import {createKeystoreWalletActions} from '../../src/wallet.mjs';

test('Node 20 refuses Start, Pay and resume before state, key or wallet access', async t => {
  assert.equal(process.versions.node.split('.')[0], '20');
  const refusal = {code: 'runtime_unsupported', message: /20\.19\./};
  let accesses = 0;
  const unexpected = () => { accesses++; throw Error('unexpected access'); };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-floor-'))), stateDir = join(dir, 'state'), keystorePath = join(dir, 'wallet');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(stateDir);
  /** Every file with its bytes and the time of its last change. */
  const files = () => readdirSync(dir, {recursive: true}).sort().map(name => { const path = join(dir, name), found = statSync(path); return [name, found.mtimeMs, found.isFile() ? readFileSync(path, 'hex') : null]; });
  // The start of the server is the only way to a purchase or to a saved one. It reads the wallet mode, and no other setting.
  const start = () => createPurchaseRuntime(new Proxy({}, {get(_, name) { return name === 'DACS_BUYER_WALLET_MODE' ? 'keystore' : unexpected(); }}), {fetchImpl: unexpected, now: unexpected});
  const settings = {DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_KEYSTORE: keystorePath, DEMOS_STATE_DIR: stateDir, DEMOS_NETWORK: 'testnet', DACS_DIRECTORY_ORIGIN: 'https://directory.example', DEMOS_RPC_URL: 'https://rpc.example/'};
  const startOverFiles = () => createPurchaseRuntime(settings, {fetchImpl: unexpected, now: unexpected});

  await assert.rejects(createKeystoreWalletActions({stateDir, config: {get keystorePath() { return unexpected(); }}}), refusal);
  // Without any purchase.
  const fresh = files();
  await assert.rejects(start(), refusal);
  await assert.rejects(startOverFiles(), refusal);
  assert.deepEqual(files(), fresh);
  // With the files of a wallet that has a saved purchase.
  const saved = name => new URL('../buyer/fixtures/unsettled-purchase/' + name, import.meta.url);
  for (const path of [keystorePath, keystorePath + '.purchases.sqlite']) writeFileSync(path, '{}', {mode: 0o600});
  copyFileSync(saved('wallet.purchases.json'), keystorePath + '.purchases.json');
  copyFileSync(saved('spend-ledger.json'), join(stateDir, 'spend-ledger.json'));
  const before = files();
  assert.equal(before.length, fresh.length + 4);
  await assert.rejects(startOverFiles(), refusal);
  assert.deepEqual(files(), before);
  assert.equal(accesses, 0);
});
