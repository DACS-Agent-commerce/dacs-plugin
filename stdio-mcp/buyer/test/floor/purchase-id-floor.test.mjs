// What both forms of dacs_buy and the status answer on Node 20, which the read-only tools support, when nothing else about a purchase is right either.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {STDIO_PURCHASE_ACTIVATION} from '../../src/activation.mjs';
import {OUTWARD_REFUSALS} from '../../src/seller-output.mjs';
import {createBuyerServerFromEnv} from '../../src/server.mjs';
import {trustedNode} from '../helpers/enrollment-proof-fixture.mjs';
import {connectTools, expectResult} from '../helpers/tool-client.mjs';

// On any other major version the whole file fails.
assert.match(process.version, /^v20\.\d+\.\d+$/, 'purchase-id-floor.test.mjs needs Node 20');

test('on Node 20 the version is the first refusal of a purchase ID, a Listing order and a status, before the activation and every setting', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-id-floor-'))), stateDir = join(dir, 'state'), purchaseId = 'pur_' + 'a'.repeat(16);
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(stateDir, {mode: 0o700});
  writeFileSync(join(stateDir, 'STOP'), '');
  const env = {DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '', DEMOS_STATE_DIR: stateDir,
    DEMOS_KEYSTORE: join(dir, 'buyer.keystore'), DEMOS_KEYSTORE_PASSPHRASE: 'TEST-floor-password', DEMOS_RPC_URL: 'https://rpc.invalid/', DACS_DIRECTORY_ORIGIN: 'https://directory.invalid'};
  const now = () => 1_800_000_000_000, asked = [], purchaseConfig = {trustedNode, approvalOrigin: 'https://buyer.invalid', chainRpcUrl: 'http://h/', recipientAllowlist: ['not-an-address']};
  const call = await connectTools(t, await createBuyerServerFromEnv(env, {clock: now, runtimeDeps: {now, purchaseConfig, async fetchImpl(url) { asked.push(String(url)); throw new TypeError('fetch failed'); }}}));

  assert.equal(STDIO_PURCHASE_ACTIVATION, 'held');
  const refused = {code: 'runtime_unsupported', message: OUTWARD_REFUSALS.runtime_unsupported};
  assert.ok(refused.message.includes(process.version), refused.message);
  const listing = {listingId: 'report', version: 1, seller: 'did:demos:agent:' + 'c'.repeat(64)};
  for (const [name, args] of [['dacs_buy', {purchaseId}], ['dacs_buy', listing], ['dacs_purchase_status', {purchaseId}]]) expectResult(await call(name, args), refused, true);
  assert.deepEqual([asked, readdirSync(dir).sort(), readdirSync(stateDir)], [[], ['state'], ['STOP']]);
});
