// Regression coverage: the buyer refused a purchase before the SDK opened testnet DEM Listings, and still does.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// Purchases are switched off in this file.
await import('../helpers/held-switch.mjs');
const {DEC16_TESTNET} = await import('../../src/admission.mjs');
const {BLOCK_ONE_HASH} = await import('../helpers/block-one.mjs');
const {STDIO_PURCHASE_ACTIVATION} = await import('../../src/activation.mjs');
const {createPurchaseRuntime} = await import('../../src/runtime.mjs');
const {createKeystoreWalletActions, FUNDED_HOLD} = await import('../../src/wallet-seam.mjs');
const {setup} = await import('./fixtures/listing.mjs');

/** Opens the buyer on an approved testnet node. `requests` holds the blocks it asked for. */
async function openBuyer(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'held-entry-')), key = join(dir, 'buyer.keystore'), rpcUrl = 'https://rpc.invalid/', requests = [];
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(key, '');
  const fetchImpl = async (url, {body}) => {
    const {blockNumber} = JSON.parse(body).params[0].data;
    requests.push(blockNumber);
    const answer = blockNumber === 0 ? {result: 400, response: 'error', extra: 'Block number not provided', require_reply: false}
      : {result: 200, response: {id: 2, number: 1, hash: BLOCK_ONE_HASH, status: 'confirmed', content: {previousHash: DEC16_TESTNET.chainIdentity}}};
    const response = new Response(JSON.stringify(answer));
    return {url, status: 200, redirected: false, headers: response.headers, body: response.body};
  };
  const runtime = await createPurchaseRuntime({DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: key, DEMOS_RPC_URL: rpcUrl, DACS_DIRECTORY_ORIGIN: 'https://directory.invalid'},
  {fetchImpl, now: () => 1_700_000_000_000});
  assert.equal(runtime.actions, undefined);
  assert.deepEqual(requests, []);
  await runtime.admission.admit();
  const actions = await createKeystoreWalletActions({stateDir: runtime.config.stateDir, config: runtime.config,
    admitTestnet: () => runtime.admission.admit(), bindTestnet: () => runtime.admission.bind(), fences: runtime.admission.fences});
  // Everything the buyer saves, its journal with the approvals and its day's budget included, is a file in this folder.
  const saved = () => fs.readdirSync(dir).sort().map(name => [name, fs.readFileSync(join(dir, name), 'utf8')]);
  return {actions, key, requests, saved};
}

/** Lists the files that `work` opens or reads, by path. */
async function filesTouched(t, work) {
  const paths = [], mocks = ['readFileSync', 'openSync'].map(name => {
    const original = fs[name];
    return t.mock.method(fs, name, (path, ...rest) => { paths.push(String(path)); return original(path, ...rest); });
  });
  syncBuiltinESMExports();
  try { await work(); } finally {
    for (const {mock} of mocks) mock.restore();
    syncBuiltinESMExports();
  }
  return paths;
}

test('stdio buyer: a correct, verified testnet DEM Listing is still refused, and nothing is signed, sent or reserved', async t => {
  const listing = await setup().get();
  assert.deepEqual([listing.verified, listing.purchasable, listing.price.currency], [true, true, 'DEM']);
  assert.ok(listing.checks.every(({decision}) => decision === 'pass'));

  const {actions, key, requests, saved} = await openBuyer(t);
  const before = saved(), remaining = actions.remainingOs(), asked = requests.length;
  assert.ok(asked > 0 && remaining > 0n);
  // The recorder sees a key read when there is one.
  assert.ok((await filesTouched(t, async () => assert.throws(actions.buyerClaim))).includes(key));

  const touched = await filesTouched(t, async () => {
    for (const action of ['start', 'purchase']) await assert.rejects(actions[action](listing, 'approved'), {message: FUNDED_HOLD}, action);
  });
  assert.equal(FUNDED_HOLD, 'funded_purchase_unavailable');
  assert.deepEqual(touched, []);
  assert.deepEqual(actions.calls, []);
  assert.deepEqual(saved(), before);
  assert.equal(actions.remainingOs(), remaining);
  assert.equal(requests.length, asked);
  assert.equal(STDIO_PURCHASE_ACTIVATION, 'held');
});
