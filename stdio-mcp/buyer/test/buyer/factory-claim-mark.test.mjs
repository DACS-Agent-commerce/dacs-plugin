// Starts the real purchase factory over a scripted node. The keystore holds only its address, so nothing here can sign.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');
const { forget, observed } = await import('../helpers/factory-observer.mjs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { SpendLedger } = await import('../../dist/spend.js');
const { purchaseFolderRefusal } = await import('../../src/claim-mark.mjs');
const { createPurchaseFactory, createPurchaseRuntime } = await import('../../src/runtime.mjs');
const { createKeystoreWalletActions } = await import('../../src/wallet-seam.mjs');
const { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
const { trustedNode } = await import('../helpers/enrollment-proof-fixture.mjs');
const { BLOCK_ONE_HASH } = await import('../helpers/block-one.mjs');

const RPC_URL = 'https://rpc.example.invalid/', ADDRESS = '0x' + 'b'.repeat(64), DEM = 1_000_000_000n, { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD;

function home(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-claim-mark-'))), stateDir = join(dir, 'state'), keystorePath = join(dir, 'keys', 'buyer.keystore');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(stateDir, { mode: 0o700 });
  mkdirSync(dirname(keystorePath), { mode: 0o700 });
  writeFileSync(keystorePath, JSON.stringify({ version: 1, address: ADDRESS }), { mode: 0o600 });
  new SpendLedger(stateDir, 10_000n * DEM, () => new Date()).setUserLimit(1_000n * DEM);
  return { stateDir, keystorePath, mark: join(stateDir, 'purchase-claim-' + createHash('sha256').update(ADDRESS).digest('hex') + '.json') };
}

/** Answers the reads of an opening. Every other request, a confirmation or a send among them, is noted and fails. */
function scriptedNode() {
  const refused = [], reply = (url, response, result = 200) => Object.defineProperty(Response.json({ result, response, require_reply: false, extra: '' }), 'url', { value: String(url) });
  async function fetchImpl(input, init) {
    const url = new URL(input?.url ?? input), { method, params: [{ message, data }] } = JSON.parse(init.body);
    if (method === 'nodeCall' && message === 'getBlockByNumber' && data.blockNumber === 0 && Object.keys(init.headers ?? {})[0] === 'content-type') return reply(url, 'error', 400);
    if (method === 'nodeCall' && message === 'getBlockByNumber' && Number(data.blockNumber) === 0) return reply(url, { number: 0, status: 'confirmed', hash: chainIdentity });
    if (method === 'nodeCall' && message === 'getBlockByNumber' && data.blockNumber === 1) return reply(url, { id: 2, number: 1, hash: BLOCK_ONE_HASH, status: 'confirmed', content: { previousHash: chainIdentity } });
    refused.push(`${method} ${message}`);
    throw new TypeError('fetch failed');
  }
  return { fetchImpl, refused };
}

test('the claim mark must be outside the real keystore folder even through a link in the path', t => {
  const { stateDir, keystorePath } = home(t), keys = dirname(keystorePath), link = join(stateDir, 'alias');
  symlinkSync(keys, link, 'dir');
  mkdirSync(join(keys, '..old'));
  for (const dir of [keys, join(keys, '..old'), join(link, '..old'), join(keys, 'missing')]) {
    assert.equal(purchaseFolderRefusal({ stateDir: dir, keystorePath })?.code, 'funded_purchase_unavailable');
  }
  const sibling = keys + '-state';
  mkdirSync(sibling);
  assert.equal(purchaseFolderRefusal({ stateDir: sibling, keystorePath }), null);
});

async function openFactory(t, { stateDir, keystorePath }) {
  const node = scriptedNode(), env = { DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1',
    DEMOS_DAILY_CAP_DEM: '1000', DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: 'TEST-factory-passphrase', DEMOS_RPC_URL: RPC_URL,
    DACS_DIRECTORY_ORIGIN: 'https://directory.example.invalid' };
  const { purchaseConfig } = await createPurchaseRuntime(env, { fetchImpl: node.fetchImpl, now: Date.now, purchaseConfig: { trustedNode, approvalOrigin: 'https://buyer.example.invalid' } });
  const factory = createPurchaseFactory(purchaseConfig, { fetchImpl: node.fetchImpl, directoryFetchImpl: () => assert.fail('directory'), chainFetchImpl: node.fetchImpl, stepFeeCeilings,
    terminal: { acquire: () => assert.fail('terminal') }, disconnect: new AbortController(), stopWithClient: page => page, exit: () => assert.fail('unexpected exit') });
  t.after(() => factory.close());
  return { factory, node };
}

test('the real purchase factory opens its reconciliation over the journal that checks the claim mark', async t => {
  t.after(forget);
  const files = home(t), { factory, node } = await openFactory(t, files);
  const { reconciliation } = await factory.get();
  assert.equal(factory.built(), true);
  assert.equal(typeof reconciliation.run, 'function');
  const wallet = await observed.calls.createKeystoreWalletActions[0].made, [adapter] = observed.calls.createBuyerAdapter[0].args;
  assert.equal(typeof wallet.journal.claimMark?.check, 'function');
  assert.equal(adapter.journal, wallet.journal);
  assert.equal(adapter.lane, wallet.lane);
  await factory.close();
  assert.deepEqual(node.refused, []);

  writeFileSync(files.mark, '{', { mode: 0o600 });
  const next = await openFactory(t, files);
  await assert.rejects(next.factory.get(), { code: 'purchase_files_older' });
  assert.equal(next.factory.built(), false);
});

test('the evidence, the lane, the budget check and the caller get the one journal that was bound', async t => {
  const { stateDir, keystorePath } = home(t), purchaseId = '00000000-0000-4000-8000-000000000001';
  let bound, stores, views = 0, locks = 0, binds = 0;
  const wallet = await createKeystoreWalletActions({ stateDir, admitTestnet: () => assert.fail('admission'),
    config: { network: 'testnet', writesEnabled: true, stateDir, keystorePath, dailyCapOs: 30n * DEM },
    bindJournal(journal) {
      binds++;
      return bound = Object.freeze({ ...journal, liveView: () => { views++; return journal.liveView(); }, withLock: (...args) => { locks++; return journal.withLock(...args); } });
    },
    settlementEvidence(given) { stores = given; return { isVerifiedEvidence: () => false, currentHistorySeq: () => 0 }; } });
  assert.equal(binds, 1);
  assert.equal(stores.journal, bound);
  assert.equal(wallet.journal, bound);
  views = 0;
  assert.throws(() => wallet.lane.coverage({ purchaseId, stage: 'anchor' }));
  assert.ok(views > 0, 'the lane reads the bound journal');
  await assert.rejects(wallet.checkBudget({ price: { amount: '1' }, payee: ADDRESS }, '300000000', DEM, purchaseId));
  assert.equal(locks, 1, 'the budget check takes the lock of the bound journal');
  await assert.rejects(createKeystoreWalletActions({ stateDir, bindJournal: null }), { code: 'wallet_settlement_evidence_invalid' });
});
