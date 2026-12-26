// Non-numeric or negative DEMOS_DAILY_CAP_DEM values allow the buyer server to start
// so status and read tools work, while every purchase call refuses purchase_limit_invalid.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');

const { createPurchaseFactory, createPurchaseRuntime } = await import('../../src/runtime.mjs');
const { standaloneSettings } = await import('../../src/purchase-settings.mjs');
const { createBuyerServerFromEnv, stopWithClient } = await import('../../src/server.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { connectTools } = await import('../helpers/tool-client.mjs');
const { trustedNode } = await import('../helpers/enrollment-proof-fixture.mjs');

const BAD_VALUES = ['abc', '-1', '1,5'];
const UNSAVED = { purchaseId: 'pur_' + 'a'.repeat(16) };
const COORDS = { listingId: 'fixture-item', version: 1, seller: 'did:demos:agent:' + 'a'.repeat(64) };

function makeEnv(t, cap) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bad-cap-buyer-')));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'wallet.keystore');
  writeFileSync(key, JSON.stringify({ version: 1, address: '0x' + '11'.repeat(32) }), { mode: 0o600 });
  return {
    DACS_BUYER_WALLET_MODE: 'keystore',
    DEMOS_NETWORK: 'testnet',
    DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1',
    DEMOS_DAILY_CAP_DEM: cap,
    DEMOS_STATE_DIR: dir,
    DEMOS_KEYSTORE: key,
    DEMOS_KEYSTORE_PASSPHRASE: 'TEST-passphrase-value',
    DEMOS_RPC_URL: 'https://rpc.example.invalid/',
    DACS_DIRECTORY_ORIGIN: 'https://directory.example.invalid',
  };
}

for (const bad of BAD_VALUES) {
  test(`DEMOS_DAILY_CAP_DEM="${bad}" starts the buyer server, keeps status readable, and refuses spends with purchase_limit_invalid`, async t => {
    const env = makeEnv(t, bad);
    const runtimeDeps = {
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
      purchaseConfig: { trustedNode, approvalOrigin: 'https://buyer.example.invalid' },
    };
    const runtime = await createPurchaseRuntime(env, runtimeDeps);
    assert.equal(Object.hasOwn(runtime.purchaseConfig, 'dailyCapOs'), false);
    const settings = standaloneSettings(env);
    assert.equal(Object.hasOwn(settings, 'dailyCapOs'), false);

    const factory = createPurchaseFactory(runtime.purchaseConfig, {
      ...runtimeDeps, stepFeeCeilings, disconnect: new AbortController(), stopWithClient, exit() {},
    });
    t.after(() => factory.close());
    await assert.rejects(factory.get(), { code: 'purchase_limit_invalid' });

    const server = await createBuyerServerFromEnv(env, { runtimeDeps });
    const call = await connectTools(t, server);
    const status = await call('dacs_purchase_status', UNSAVED);
    assert.deepEqual([status.isError, status.structuredContent.code], [true, 'purchase_not_found']);

    for (const args of [COORDS, { ...COORDS, new_purchase: true }, UNSAVED]) {
      const res = await call('dacs_buy', args);
      assert.deepEqual([res.isError, res.structuredContent.code], [true, 'purchase_limit_invalid'], JSON.stringify(args));
    }
  });
}
