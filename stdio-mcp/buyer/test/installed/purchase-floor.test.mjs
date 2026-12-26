import {test} from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPurchaseFactory} from '../../src/runtime.mjs';
import {createKeystoreWalletActions} from '../../src/wallet.mjs';

test('Node 20 refuses Start, Pay and resume before state, key or wallet access', async t => {
  assert.equal(process.versions.node.split('.')[0], '20');
  const refusal = {code: 'runtime_unsupported', message: new RegExp(process.versions.node.replaceAll('.', '\\.'))};
  let accesses = 0;
  const unexpected = () => { accesses++; throw Error('unexpected access'); };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-floor-'))), stateDir = join(dir, 'state'), keystorePath = join(dir, 'wallet');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(stateDir);
  /** Every file with its bytes and the time of its last change. */
  const files = () => readdirSync(dir, {recursive: true}).sort().map(name => { const path = join(dir, name), found = statSync(path); return [name, found.mtimeMs, found.isFile() ? readFileSync(path, 'hex') : null]; });
  // The purchase factory refuses Node 20 before reading any config member, seam or file.
  const start = () => createPurchaseFactory(new Proxy({}, {get() { return unexpected(); }}), {fetchImpl: unexpected, clock: {now: unexpected}}).get();
  const config = {walletMode: 'keystore', keystorePath, stateDir, network: 'testnet', directoryOrigin: 'https://directory.example', chainRpcUrl: 'https://rpc.example/'};
  const startOverFiles = () => createPurchaseFactory(config, {fetchImpl: unexpected, clock: {now: unexpected}}).get();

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
