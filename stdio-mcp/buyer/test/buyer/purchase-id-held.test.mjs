// dacs_buy with a purchase ID alone and with a Listing while purchases are switched off.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Purchases are switched off in this file.
await import('../helpers/held-switch.mjs');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');
const { trustedNode } = await import('../helpers/enrollment-proof-fixture.mjs');
const { filesOf, GATES, watchPurchaseFiles, withFaults } = await import('../helpers/entry-gates.mjs');

const ORDER = Object.keys(GATES), NOW = 1_700_000_000_000;

test('the held activation refuses both forms of dacs_buy alike, after the Node version and before every setting of a purchase', async t => {
  assert.equal(STDIO_PURCHASE_ACTIVATION, 'held');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-id-held-'))), stateDir = join(dir, 'state'), keystorePath = join(dir, 'buyer.keystore');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(keystorePath, JSON.stringify({ version: 1, address: '0x' + 'b'.repeat(64) }), { mode: 0o600 });
  writeFileSync(join(stateDir, 'limits.json'), JSON.stringify({ version: 1, dailyCapOs: String(1_000n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z' }) + '\n');
  // Records that nothing can read: an order that looks at them gets another answer.
  for (const suffix of ['.purchases.json', '.purchases.sqlite']) writeFileSync(keystorePath + suffix, 'x', { mode: 0o600 });
  const env = { DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100',
    DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: 'TEST-held-password', DEMOS_RPC_URL: 'https://rpc.invalid/', DACS_DIRECTORY_ORIGIN: 'https://directory.invalid' };
  const options = { clock: () => NOW, terminal: { acquire: () => assert.fail('no page is asked for') }, runtimeDeps: { fetchImpl: () => assert.fail('nothing is asked for'), now: () => NOW,
    purchaseConfig: { trustedNode, approvalOrigin: 'https://buyer.invalid' } } };
  const forms = [{ listingId: 'report', version: 1, seller: 'did:demos:agent:' + 'c'.repeat(64) }, { purchaseId: 'pur_' + 'a'.repeat(16) }];
  const seen = watchPurchaseFiles(t, keystorePath), before = filesOf(dir);

  const rows = [['activation', []], ['activation', ORDER.slice(2)], ['runtime', ['runtime']], ['runtime', ORDER]];
  for (const [name, faults] of rows) await t.test(`${name}: ${faults.join(', ') || 'nothing else is wrong'}`, () => withFaults(faults, { env, stateDir, options }, async call => {
    seen.take();
    const [listed, numbered] = [await call('dacs_buy', forms[0]), await call('dacs_buy', forms[1])];
    assert.deepEqual([listed.isError, listed.structuredContent.code], [true, GATES[name].code]);
    assert.deepEqual(numbered, listed);
    assert.deepEqual(seen.take(), { opened: [], databases: [] });
    rmSync(join(stateDir, 'STOP'), { force: true });
    assert.deepEqual(filesOf(dir), before);
  }));
});
