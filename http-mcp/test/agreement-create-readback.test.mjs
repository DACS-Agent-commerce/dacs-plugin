// Reads a saved, signed Agreement CREATE back through the delivery store.
// The older records in the fixture were signed by @kynesyslabs/demosdk 4.0.23 itself, with keys
// made for it and thrown away. That library signs no block height. The newer records are signed
// here by the wallet library this server ships. Only the node's answers are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '@kynesyslabs/dacs-client';
import { walletLane } from '../src/portal/agreement-create-lane.mjs';
import { signedStageMatchesRetained } from '../src/portal/signed-stage-proof.mjs';
import { transaction } from '../src/store/database.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { deliveryWorld, hashOf } from './helpers/create-delivery-world.mjs';
import { anchorRequest } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/portal/assets/embedded-wallet/index.html');
const { Demos } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const HEIGHT = 41;
const older = JSON.parse(readFileSync(new URL('./fixtures/create-signed-without-height.json', import.meta.url), 'utf8'));
const sorted = value => JSON.parse(canonicalize(value));
const FORKS = [false, true];

// The request in the key order the store returns it in, which is the order the wallet was given.
function requestFor(wallet, members = {}) {
  const artifact = { artifactType: 'Agreement', jobId: 'job-purchase', terms: { amount: '2.5', currency: 'DEM' } };
  const request = { ...anchorRequest(wallet, 'testnet', { artifact }), kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE };
  Object.assign(request.transaction.content, members);
  return sorted(request);
}

function olderRecord(postFork) {
  const signed = structuredClone(older[postFork ? 'afterFork' : 'beforeFork']);
  assert.equal(Object.hasOwn(signed.content, 'reference_block'), false);
  assert.equal(hashOf(JSON.stringify(signed.content)), signed.hash);
  return { request: requestFor(signed.content.from), signed };
}

async function shippedRecord(postFork, members) {
  class Wallet extends Demos {
    async connect(url) { this.rpc_url = url; }
    async nodeCall(name) {
      if (name === 'getAddressNonce') return 0;
      if (name === 'getLastBlockNumber') return HEIGHT;
      if (name === 'getNetworkParameters') return { networkFee: 2, rpcFee: 3 };
      assert.equal(name, 'getNetworkInfo');
      return { chainId: 7, forks: { osDenomination: { activated: postFork }, signatureDomain: { activated: false } } };
    }
  }
  const demos = new Wallet();
  await demos.connect('http://127.0.0.1/');
  await demos.connectWallet(demos.newMnemonic(), { algorithm: 'ed25519' });
  const request = requestFor(demos.getAddress(), members);
  const signed = await demos.sign(structuredClone(request.transaction), { nonce: request.transaction.content.nonce });
  assert.equal(signed.content.reference_block, HEIGHT);
  return { request, signed };
}

// The same record under a key this test holds, so that a changed content can be signed correctly.
// `change` edits the signed content and the saved request's content, or returns a new signed content.
function signedAgain(record, change = () => {}) {
  const signer = createEphemeralWallet(), from = record.signed.content.from.slice(2);
  const { request, signed } = JSON.parse(JSON.stringify(record).replaceAll(from, signer.address.slice(2)));
  signed.content = change(signed.content, request.transaction.content) ?? signed.content;
  signed.hash = hashOf(JSON.stringify(signed.content));
  signed.signature.data = signer.signHex(signed.hash);
  return { request, signed };
}

function changed(record, change) {
  const copy = structuredClone(record);
  change(copy.signed.content);
  return copy;
}

function stageFor({ request, signed }) {
  const { from, nonce, transaction_fee: fee } = signed.content, { logicalAddress, contentHash, envelopeHash } = request;
  const os = value => typeof value === 'string' ? BigInt(value) : BigInt(value) * 1_000_000_000n;
  const debit = { storageFeeOs: '1000000000', gasOs: '1000000000', networkFeeOs: String(os(fee.network_fee)), rpcFeeOs: String(os(fee.rpc_fee)),
    additionalFeeOs: '0', totalOs: String(2_000_000_000n + os(fee.network_fee) + os(fee.rpc_fee)) };
  const lane = walletLane({ network: request.network, chainIdentity: request.transaction.content.chainIdentity, address: from });
  const bound = { stage: 'broadcast-started', lane, hash: signed.hash, nonce };
  return { ...bound, record: { ...bound, signedTransaction: signed, approved: { logicalAddress, contentHash, envelopeHash, nonce, debit } } };
}

const proof = ({ request, signed }, options = { savedRecord: true }) => signedStageMatchesRetained({
  stage: stageFor({ request, signed }), retained: sorted(request), wallet: signed.content.from, hash: signed.hash, ...options });
const readBack = (w, { signed }) => w.delivery.hasReadbackHash({ operationId: 'purchase', wallet: signed.content.from, hash: signed.hash });

// Saves the record the way a purchase does: the request at the handoff, the claim, then the wallet's stage.
async function saved(t, record, path) {
  const w = deliveryWorld({ path, wallet: { address: record.signed.content.from } });
  t.after(() => w.close());
  await w.send(record.request);
  const start = w.start();
  w.delivery.bindStart({ operationId: 'purchase', start });
  const { delivery } = transaction(w.db, () => w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay() {} }));
  assert.equal(delivery.state, 'claimed');
  w.delivery.appendEvent({ deliveryId: delivery.id, kind: 'browser-stage', body: stageFor(record) });
  return w;
}

async function accepted(t, record, label) {
  const w = await saved(t, record);
  for (const read of ['first', 'later']) assert.equal(await readBack(w, record), true, `${label}, ${read} readback`);
}

async function refused(t, record, label) {
  assert.equal(await proof(record), false, label);
  assert.equal(await readBack(await saved(t, record), record), false, `${label}, from the store`);
}

test('a saved CREATE signed by the older wallet library, which signs no block height, reads back', async t => {
  for (const postFork of FORKS) await accepted(t, olderRecord(postFork), `older record, after the fork: ${postFork}`);
});

test('a saved CREATE signed by the shipped wallet library reads back, with and without a height in the saved request', async t => {
  for (const postFork of FORKS) {
    for (const members of [{}, { reference_block: HEIGHT }]) {
      await accepted(t, await shippedRecord(postFork, members), `after the fork: ${postFork}, saved request ${JSON.stringify(members)}`);
    }
  }
});

test('a block height changed, removed or added after signing is refused', async t => {
  for (const postFork of FORKS) {
    const record = await shippedRecord(postFork);
    await refused(t, changed(record, content => { content.reference_block += 1; }), 'height changed');

    const removed = changed(record, content => { delete content.reference_block; });
    assert.notEqual(hashOf(JSON.stringify(removed.signed.content)), removed.signed.hash);
    await refused(t, removed, 'height removed');
    // The same content passes once it is signed that way, so it is the hash that refuses the removal.
    await accepted(t, signedAgain(removed), 'signed without a height');
    removed.signed.hash = hashOf(JSON.stringify(removed.signed.content));
    await refused(t, removed, 'height removed and the hash replaced');

    await refused(t, changed(olderRecord(postFork), content => { content.reference_block = HEIGHT; }), 'height added to an older record');
  }
});

test("a signed height that differs from the saved request's, or is missing while the request names one, is refused although it is signed correctly", async t => {
  for (const postFork of FORKS) {
    const record = await shippedRecord(postFork, { reference_block: HEIGHT });
    await accepted(t, signedAgain(record), 'equal heights');
    await refused(t, signedAgain(record, content => { content.reference_block = HEIGHT + 1; }), 'different height');
    await refused(t, signedAgain(record, content => { delete content.reference_block; }), 'no signed height');
    await refused(t, signedAgain(olderRecord(postFork), (_, request) => { request.reference_block = HEIGHT; }), 'older record, request names a height');
  }
});

test('any other unknown member is refused, next to a height and in a record without one', async t => {
  for (const postFork of FORKS) {
    for (const record of [await shippedRecord(postFork), olderRecord(postFork)]) {
      await refused(t, changed(record, content => { content.note = 1; }), 'member added after signing');
      await refused(t, signedAgain(record, content => { content.note = 1; }), 'member signed');
      // The saved request has it too, in the same place, so the text to hash is the signed one.
      await refused(t, signedAgain(record, (content, request) => {
        request.note = 1;
        return { ...sorted(request), ...content };
      }), 'member signed and in the saved request');
    }
  }
});

test('a signed height that is not a safe whole number of zero or more is refused, also when the saved request names the same value', async t => {
  for (const postFork of FORKS) {
    const record = await shippedRecord(postFork);
    await accepted(t, signedAgain(record, content => { content.reference_block = 0; }), 'height zero');
    for (const value of ['41', 0.5, -1, null, true]) {
      await refused(t, signedAgain(record, content => { content.reference_block = value; }), `height ${JSON.stringify(value)}`);
      await refused(t, signedAgain(record, (content, request) => {
        request.reference_block = content.reference_block = value;
        return { ...sorted(request), ...content };
      }), `height ${JSON.stringify(value)} in both`);
    }
    // The store cannot hold this number, so only the check itself is asked.
    const tooHigh = signedAgain(record, content => { content.reference_block = Number.MAX_SAFE_INTEGER + 1; });
    assert.equal(await proof(tooHigh), false, 'height above the safe range');
  }
});

test('both records read back after the store is closed and opened again, and a height changed in the stored row is refused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'create-readback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, record] of [['older', olderRecord(true)], ['shipped', await shippedRecord(true)]]) {
    const path = join(dir, `${name}.db`);
    (await saved(t, record, path)).close();
    const w = deliveryWorld({ path, seed: false, wallet: { address: record.signed.content.from } });
    t.after(() => w.close());
    assert.equal(await readBack(w, record), true, name);
    const row = w.db.prepare(`UPDATE agreement_create_events
      SET body = json_set(body, '$.record.signedTransaction.content.reference_block', ?) WHERE kind = 'browser-stage'`);
    assert.equal(row.run(HEIGHT + 1).changes, 1);
    assert.equal(await readBack(w, record), false, `${name}, stored height changed`);
  }
});

test('without the option for our own saved record, a signed CREATE without a block height is refused', async () => {
  for (const postFork of FORKS) {
    const record = olderRecord(postFork);
    assert.equal(await proof(record), true);
    for (const options of [{}, { savedRecord: undefined }, { savedRecord: false }, { savedRecord: 1 }, { savedRecord: 'true' }]) {
      assert.equal(await proof(record, options), false, JSON.stringify(options));
    }
    const shipped = await shippedRecord(postFork);
    assert.equal(await proof(shipped, {}), true, 'a record with a height needs no option');
  }
});
