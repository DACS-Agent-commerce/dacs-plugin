// Tests live installed PAID_WRITE_FEE_CEILING_OS validation and retry on createPurchaseFactory.
// Runs in its own process so sdk-export-hook.mjs wraps @kynesyslabs/dacs-client before runtime.mjs loads it.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import '../helpers/sdk-export-hook.mjs';
import { DEC16_TESTNET } from '../../src/admission.mjs';
import { BLOCK_ONE_HASH } from '../helpers/block-one.mjs';
import { trustedNode } from '../helpers/enrollment-proof-fixture.mjs';

const { PAID_WRITE_FEE_CEILING_OS: INSTALLED, setPaidWriteFeeCeiling } = await import('../fixtures/sdk-export-client.mjs');
const { createPurchaseFactory, createPurchaseRuntime } = await import('../../src/runtime.mjs');

const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
const BUYER_ADDRESS = '0x' + 'b'.repeat(64);
const rpcUrl = 'https://rpc.invalid/';

function blockReply(number) {
  if (number === 0) return { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false };
  if (number === '0') return { result: 200, require_reply: false, extra: '', response: { number: 0, hash: DEC16_TESTNET.chainIdentity } };
  const hashes = [DEC16_TESTNET.chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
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

test('the factory checks the installed fee ceiling before service construction and retries cleanly when restored', async t => {
  t.after(() => setPaidWriteFeeCeiling(INSTALLED));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-fee-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, 'buyer.keystore');
  writeFileSync(key, JSON.stringify({ version: 1, address: BUYER_ADDRESS }));
  writeFileSync(join(dir, 'limits.json'), JSON.stringify({ version: 1, dailyCapOs: String(1_000n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z' }) + '\n');
  const fetchImpl = async (url, init) => {
    const { message, data } = JSON.parse(init.body).params[0];
    const body = message === 'getBlockByNumber' ? blockReply(data.blockNumber) : { result: 200, response: 2, require_reply: false, extra: '' };
    const response = new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    return Object.defineProperty(response, 'url', { value: String(url) });
  };
  const { purchaseConfig } = await createPurchaseRuntime({
    DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: key,
    DEMOS_RPC_URL: rpcUrl, DACS_DIRECTORY_ORIGIN: 'https://directory.invalid', DEMOS_KEYSTORE_PASSPHRASE: 'TEST-runtime-password',
  }, { fetchImpl, now: () => 1_700_000_000_000, purchaseConfig: { trustedNode, approvalOrigin: 'https://buyer.invalid' } });

  const factory = createPurchaseFactory(purchaseConfig, {
    fetchImpl, directoryFetchImpl: fetchImpl, chainFetchImpl: fetchImpl,
    clock: { now: () => 1_700_000_000_000 },
    stepFeeCeilings: () => ({ sessionCeilingOs: '18000000000', passCeilingOs: '18000000000' }),
    disconnect: { signal: new AbortController().signal }, stopWithClient: page => page,
    exit: () => assert.fail('unexpected exit'),
  });
  t.after(() => factory.close());

  for (const bad of [undefined, '', '0', ' 18000000000', '17999999999', '18000000001', '50000000000']) {
    setPaidWriteFeeCeiling(bad);
    const p1 = factory.get(), p2 = factory.get();
    assert.equal(p1, p2, `concurrent get() shares refusal for ${String(bad)}`);
    await assert.rejects(p1, { code: 'purchase_composition_invalid', details: { field: 'feeCeilingOs' } }, String(bad));
    assert.equal(factory.built(), false);
  }
  // With the exact installed fee ceiling the same factory builds.
  setPaidWriteFeeCeiling(INSTALLED);
  await factory.get();
  assert.equal(factory.built(), true);
});
