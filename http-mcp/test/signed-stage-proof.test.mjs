import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { signedStageMatchesRetained } from '../src/portal/signed-stage-proof.mjs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { verifyDemosTransactionSignature } from '../src/wallet/demos-transaction-signature.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { anchorRequest, digest, memoryAnchorJournal, startAnchorFixture } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { installLoopbackOnlyGuard } from './helpers/embedded-wallet-flow-fixtures.mjs';
import { startHarness } from './helpers/harness.mjs';

installLoopbackOnlyGuard();
globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/portal/assets/embedded-wallet/index.html');
const { Demos, Identities, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const stored = value => JSON.parse(canonicalize(value));
const otherWallet = createEphemeralWallet();
const debitKeys = ['additionalFeeOs', 'gasOs', 'networkFeeOs', 'rpcFeeOs', 'storageFeeOs', 'totalOs'];

function stageFor(record) {
  const { stage, hash, nonce, lane } = record;
  return stored({ stage, hash, nonce, lane, record });
}

async function walletStage(t, options) {
  const chain = await startAnchorFixture({ networkFee: 2, rpcFee: 3, ...options });
  const harness = await startHarness({ chain, env: { DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback' } });
  t.after(() => harness.close());
  const network = harness.config.chain.network;
  const journal = memoryAnchorJournal();
  const session = createSdkWalletSession({
    DemosCtor: Demos, IdentitiesCtor: Identities, validateMnemonic, anchorJournal: journal,
    transactionTransport: { profile: 'simulated-loopback', network, rpcUrl: `${harness.origin}/portal/api/wallet-rpc` },
    approve: async () => true,
  });
  t.after(() => session.lock());
  const { address: wallet } = await session.create();
  const retained = stored(anchorRequest(wallet, network));
  const result = await session.request({ method: 'sendTransaction', params: [structuredClone(retained)] });
  assert.equal(result.success, true, result.error?.message);
  const [[, record]] = journal.snapshot();
  assert.equal(record.stage, 'broadcast-accepted');
  assert.equal(Object.getPrototypeOf(record.approved.debit), Object.prototype);
  assert.deepEqual(Object.keys(record.approved.debit).sort(), debitKeys);
  return { stage: stageFor(record), retained, wallet, hash: record.hash };
}

// Write the signer's insertion order independently of the stored key order.
function fixture(postFork, { signer = createEphemeralWallet(), artifact, storageDem = 1, totalOs, withSender = false } = {}) {
  const wallet = signer.address;
  const request = anchorRequest(wallet, 'testnet', { artifact });
  if (withSender) request.transaction.content.from_ed25519_address = wallet;
  const retained = stored(request);
  const { chainIdentity, data, network, nonce, timestamp, to, type } = retained.transaction.content;
  const debit = {
    storageFeeOs: `${storageDem}000000000`, gasOs: '1000000000',
    networkFeeOs: postFork ? '4000000000' : '2000000000', rpcFeeOs: postFork ? '5000000000' : '3000000000',
    additionalFeeOs: '0', totalOs: totalOs ?? (postFork ? '11000000000' : '7000000000'),
  };
  const transaction_fee = postFork
    ? { network_fee: '4000000000', rpc_fee: '5000000000', additional_fee: '0', rpc_address: null }
    : { network_fee: 2, rpc_fee: 3, additional_fee: 0, rpc_address: null };
  const content = {
    amount: postFork ? '0' : 0, chainIdentity, data: structuredClone(data), from: wallet,
    ...(withSender ? { from_ed25519_address: wallet } : {}),
    network, nonce, timestamp, to, transaction_fee, type,
    ...(!withSender ? { from_ed25519_address: wallet } : {}),
    gcr_edits: [
      { type: 'balance', operation: 'remove', isRollback: false, account: wallet, txhash: '',
        amount: postFork ? debit.storageFeeOs : storageDem },
      { type: 'storageProgram', target: to, isRollback: false, txhash: '',
        context: { operation: 'CREATE_STORAGE_PROGRAM', sender: wallet,
          data: { variables: structuredClone(data[1]), metadata: structuredClone(data[1].metadata) } } },
      { type: 'balance', account: wallet, operation: 'remove', amount: postFork ? '1000000000' : 1, txhash: '', isRollback: false },
      { type: 'nonce', operation: 'add', account: wallet, amount: 1, txhash: '', isRollback: false },
    ],
    reference_block: 41,
  };
  const { logicalAddress, contentHash, envelopeHash } = retained;
  return { signer, retained, content, approved: { logicalAddress, contentHash, envelopeHash, nonce, debit } };
}

function signedInput({ signer, retained, content, approved }, { chainId, text = JSON.stringify(content) } = {}) {
  const wallet = signer.address;
  const hash = digest(text);
  const domain = chainId !== undefined;
  const signature = { type: 'ed25519', data: signer.signHex(domain ? `demos-tx:v1:${chainId}:${hash}` : hash) };
  const signedTransaction = { content, signature, hash, status: '', blockNumber: null };
  const stage = stageFor({ lane: wallet, stage: 'broadcast-started', nonce: content.nonce, hash, signedTransaction, approved });
  assert.equal(sha256Hex(text), stage.hash);
  assert.equal(verifyDemosTransactionSignature({
    networkInfo: domain ? { chainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } } : { forks: { osDenomination: { activated: true } } },
    publicKey: wallet, hash, signature: stage.record.signedTransaction.signature.data,
  }), 'valid');
  return { stage, retained: stored(retained), wallet, hash, chainId };
}

// A CREATE signed by the bundled SDK itself, so the place of the block height
// in the signed text is the SDK's own. Only the node's answers are stand-ins.
// The wallet session refuses a request that names a height, the SDK signs it.
async function sdkStage(postFork, { namesHeight }) {
  class Wallet extends Demos {
    async connect(url) { this.rpc_url = url; }
    async nodeCall(name) {
      if (name === 'getAddressNonce') return 0;
      if (name === 'getLastBlockNumber') return 41;
      if (name === 'getNetworkParameters') return { networkFee: 2, rpcFee: 3 };
      assert.equal(name, 'getNetworkInfo');
      return { chainId: 7, forks: { osDenomination: { activated: postFork }, signatureDomain: { activated: false } } };
    }
  }
  const demos = new Wallet();
  await demos.connect('http://127.0.0.1/');
  await demos.connectWallet(demos.newMnemonic(), { algorithm: 'ed25519' });
  const wallet = demos.getAddress(), request = anchorRequest(wallet, 'testnet');
  if (namesHeight) request.transaction.content.reference_block = 41;
  const retained = stored(request), { nonce } = retained.transaction.content;
  const signedTransaction = await demos.sign(structuredClone(retained.transaction), { nonce });
  const os = value => BigInt(value) * (postFork ? 1n : 1_000_000_000n);
  const { network_fee, rpc_fee } = signedTransaction.content.transaction_fee;
  const debit = { storageFeeOs: '1000000000', gasOs: '1000000000', networkFeeOs: String(os(network_fee)), rpcFeeOs: String(os(rpc_fee)),
    additionalFeeOs: '0', totalOs: String(2_000_000_000n + os(network_fee) + os(rpc_fee)) };
  const { logicalAddress, contentHash, envelopeHash } = retained;
  const { hash } = signedTransaction;
  assert.equal(sha256Hex(JSON.stringify(signedTransaction.content)), hash);
  const stage = stageFor({ lane: wallet, stage: 'broadcast-started', nonce, hash, signedTransaction,
    approved: { logicalAddress, contentHash, envelopeHash, nonce, debit } });
  return { input: { stage, retained, wallet, hash }, keys: Object.keys(signedTransaction.content) };
}

async function refused(input, label) {
  assert.equal(await signedStageMatchesRetained(input), false, label);
}

// Keeping the signature isolates the persisted field check. Signing again
// also exercises the binding between that field and the retained sources.
async function changedContent(original, label, change) {
  const before = signedInput(original);
  assert.equal(await signedStageMatchesRetained(before), true, `${label} before change`);
  const content = structuredClone(original.content);
  change(content);
  before.stage.record.signedTransaction.content = content;
  await refused({ ...before, stage: stored(before.stage) }, `${label} with unchanged signature`);
  await refused(signedInput({ ...original, content }), `${label} signed again`);
}

test("signed-stage proof accepts a matching signed CREATE before the denomination fork with nonzero node fees", async () => {
  assert.equal(await signedStageMatchesRetained(signedInput(fixture(false))), true);
});

test("signed-stage proof accepts a matching signed CREATE after the denomination fork with nonzero node fees", async () => {
  assert.equal(await signedStageMatchesRetained(signedInput(fixture(true))), true);
});

test("signed-stage proof accepts what the shipped wallet session signs, before and after the denomination fork", async t => {
  for (const postFork of [false, true]) {
    const input = await walletStage(t, { postFork });
    assert.equal(await signedStageMatchesRetained(input), true);
    delete input.stage.record.approved.debit;
    await refused(input, 'wallet record without the approved debit');
  }
});

test("signed-stage proof refuses each derived edit that differs", async () => {
  for (const postFork of [false, true]) {
    const original = fixture(postFork);
    const changes = {
      'storage charge': edits => { edits[0].amount = postFork ? '1000000001' : 2; },
      'storage payer': edits => { edits[0].account = otherWallet.address; },
      'storage target': edits => { edits[1].target += 'x'; },
      'storage sender': edits => { edits[1].context.sender = otherWallet.address; },
      'CREATE variables': edits => { edits[1].context.data.variables.data.jobId += 'x'; },
      'CREATE metadata': edits => { edits[1].context.data.metadata.contentHash = digest('other'); },
      'storage operation': edits => { edits[1].context.operation = 'WRITE_STORAGE'; },
      'extra edit field': edits => { edits[1].extra = true; },
      'extra context field': edits => { edits[1].context.extra = true; },
      'extra storage data field': edits => { edits[1].context.data.extra = true; },
      'gas charge': edits => { edits[2].amount = postFork ? '1000000001' : 2; },
      'gas payer': edits => { edits[2].account = otherWallet.address; },
      'nonce increment': edits => { edits[3].amount = 2; },
      'nonce as text': edits => { edits[3].amount = '1'; },
      'nonce operation': edits => { edits[3].operation = 'remove'; },
      'swapped edits': edits => { [edits[0], edits[1]] = [edits[1], edits[0]]; },
      'three edits': edits => edits.pop(),
      'five edits': edits => edits.push(structuredClone(edits[0])),
    };
    for (const [label, change] of Object.entries(changes)) {
      await changedContent(original, label, c => change(c.gcr_edits));
    }
    for (const index of [0, 1, 2, 3]) {
      await changedContent(original, `rollback ${index}`, c => { c.gcr_edits[index].isRollback = true; });
      await changedContent(original, `edit hash ${index}`, c => { c.gcr_edits[index].txhash = digest('transaction'); });
    }
    await changedContent(original, 'edits as object', c => { c.gcr_edits = { ...c.gcr_edits }; });
  }
});

test("signed-stage proof refuses each debit part that is raised by one, removed or not canonical", async () => {
  for (const postFork of [false, true]) {
    const original = fixture(postFork);
    const input = signedInput(original);
    const { debit } = original.approved;
    async function changedDebit(label, change) {
      const stage = structuredClone(input.stage);
      change(stage.record, stage.record.approved.debit);
      await refused({ ...input, stage: stored(stage) }, label);
    }
    for (const key of debitKeys) {
      const raised = String(BigInt(debit[key]) + 1n);
      await changedDebit(key === 'totalOs' ? 'wrong sum' : `raised ${key}`, (_, parts) => { parts[key] = raised; });
      await changedDebit(`missing ${key}`, (_, parts) => { delete parts[key]; });
      for (const value of ['01', '+1', '1.0', ' 1', 5, '']) {
        await changedDebit(`${key} as ${JSON.stringify(value)}`, (_, parts) => { parts[key] = value; });
      }
    }
    await changedDebit('missing debit', record => { delete record.approved.debit; });
    await changedDebit('missing approval', record => { delete record.approved; });
    await changedDebit('extra debit part', (_, parts) => { parts.more = '0'; });
    await changedDebit('array debit', record => { record.approved.debit = Object.values(debit); });
    await changedDebit('numeric zero in place of the approved string', (_, parts) => { parts.additionalFeeOs = 0; });
    await changedDebit('balanced but wrong gas charge', (_, parts) => {
      parts.gasOs = '1000000001';
      parts.totalOs = String(BigInt(parts.totalOs) + 1n);
    });
    for (const key of ['network_fee', 'rpc_fee', 'additional_fee']) {
      await changedContent(original, `raised ${key}`, ({ transaction_fee: fees }) => {
        fees[key] = postFork ? String(BigInt(fees[key]) + 1n) : fees[key] + 1;
      });
    }
    await changedContent(original, 'RPC address', c => { c.transaction_fee.rpc_address = otherWallet.address; });
    await changedContent(original, 'missing fee', c => { delete c.transaction_fee.network_fee; });
    await changedContent(original, 'extra fee', c => { c.transaction_fee.extra = 0; });
    if (postFork) {
      await changedContent(original, 'leading zero in signed fee', c => { c.transaction_fee.network_fee = '04000000000'; });
    }

    const raised = postFork ? 1n : 1_000_000_000n;
    debit.additionalFeeOs = String(raised);
    debit.totalOs = String(BigInt(debit.totalOs) + raised);
    original.content.transaction_fee.additional_fee = postFork ? '1' : 1;
    await refused(signedInput(original), 'approved and signed nonzero additional fee');
  }
});

function sizedArtifact(bytes) {
  const artifact = { artifactType: 'Agreement', jobId: 'storage', note: 'é' };
  artifact.note += 'x'.repeat(bytes - Buffer.byteLength(canonicalize(artifact)));
  assert.equal(Buffer.byteLength(canonicalize(artifact)), bytes);
  return artifact;
}

test("signed-stage proof derives the storage fee from the retained data bytes", async () => {
  // A small object covers the normal first chunk. No object encodes to zero bytes.
  for (const [bytes, storageDem, totalOs, wrongDem, wrongTotal] of [
    [128, 1, '11000000000', 2, '12000000000'],
    [10240, 1, '11000000000', 2, '12000000000'],
    [10241, 2, '12000000000', 1, '11000000000'],
    [24576, 3, '13000000000', 2, '12000000000'],
  ]) {
    const original = fixture(true, { artifact: sizedArtifact(bytes), storageDem, totalOs });
    assert.equal(await signedStageMatchesRetained(signedInput(original)), true, `${bytes} bytes`);
    const wrongFee = `${wrongDem}000000000`;
    await changedContent(original, `${bytes} bytes charged differently`, c => { c.gcr_edits[0].amount = wrongFee; });
    const { debit } = original.approved;
    debit.storageFeeOs = wrongFee;
    await refused(signedInput(original), `${bytes} bytes with wrong approved charge alone`);
    debit.totalOs = wrongTotal;
    await refused(signedInput(original), `${bytes} bytes with balanced but wrong approval`);
    original.content.gcr_edits[0].amount = wrongFee;
    await refused(signedInput(original), `${bytes} bytes with matching wrong approval and charge`);
  }
});

test("signed-stage proof refuses each mismatched signed field", async () => {
  const valid = signedInput(fixture(true));
  const otherHash = digest('other text');
  const envelopeChanges = {
    'stage hash': input => { input.stage.hash = otherHash; },
    'requested hash': input => { input.hash = otherHash; },
    'signed hash': (_, tx) => { tx.hash = otherHash; },
    'signature by another key': (_, tx) => { tx.signature.data = otherWallet.signHex(tx.hash); },
    'signature type': (_, tx) => { tx.signature.type = 'other'; },
    'short signature': (_, tx) => { tx.signature.data = tx.signature.data.slice(2, -2); },
    'extra signature field': (_, tx) => { tx.signature.extra = true; },
    'status': (_, tx) => { tx.status = 'included'; },
    'block number': (_, tx) => { tx.blockNumber = 1; },
    'extra envelope field': (_, tx) => { tx.extra = true; },
  };
  for (const [label, change] of Object.entries(envelopeChanges)) {
    const input = structuredClone(valid);
    change(input, input.stage.record.signedTransaction);
    await refused(input, label);
  }
  await refused(signedInput(fixture(true), { text: 'other text' }), 'valid signature over the hash of other text');

  for (const postFork of [false, true]) {
    const original = fixture(postFork);
    const changes = {
      type: c => { c.type = 'other'; },
      from: c => { c.from = otherWallet.address; },
      from_ed25519_address: c => { c.from_ed25519_address = otherWallet.address; },
      to: c => { c.to += 'x'; },
      nonce: c => { c.nonce++; },
      timestamp: c => { c.timestamp++; },
      network: c => { c.network += 'x'; },
      chainIdentity: c => { c.chainIdentity = otherHash; },
      data: c => { c.data[1].data.terms.amount = '2.6'; },
      'extra content field': c => { c.extra = true; },
      amount: c => { c.amount = postFork ? '1' : 1; },
      'wrong zero denomination': c => { c.amount = postFork ? 0 : '0'; },
      'wrong fee denomination': c => { c.transaction_fee.network_fee = postFork ? 4 : '2000000000'; },
      'wrong storage denomination': c => { c.gcr_edits[0].amount = postFork ? 1 : '1000000000'; },
      'wrong gas denomination': c => { c.gcr_edits[2].amount = postFork ? 1 : '1000000000'; },
    };
    for (const [label, change] of Object.entries(changes)) await changedContent(original, label, change);
    for (const key of ['to', 'nonce', 'timestamp', 'network', 'chainIdentity', 'from']) {
      const input = signedInput(original);
      changes[key](input.retained.transaction.content);
      await refused(input, `retained ${key}`);
    }
    for (const key of ['contentHash', 'envelopeHash', 'logicalAddress', 'nonce']) {
      const input = signedInput(original);
      input.stage.record.approved[key] = key === 'nonce' ? 2 : otherHash;
      await refused(input, `approved ${key}`);
    }
    // Guard against retained edits even though they also change the signer's insertion order.
    const input = signedInput(original);
    input.retained.transaction.content.gcr_edits = [];
    await refused({ ...input, retained: stored(input.retained) }, 'retained edits');
    const moved = original.content.to + 'x';
    original.retained.transaction.content.to = moved;
    original.content.to = moved;
    original.content.gcr_edits[1].target = moved;
    await refused(signedInput(original), 'moved target differs from the CREATE address');
  }
});

test("signed-stage proof checks the signature over the bare hash and over the signature-domain text", async t => {
  const original = fixture(true);
  const bare = signedInput(original);
  assert.equal(await signedStageMatchesRetained(bare), true);
  assert.equal(await signedStageMatchesRetained({ ...bare, chainId: 7 }), true);
  const domain = signedInput(original, { chainId: 7 });
  assert.equal(await signedStageMatchesRetained(domain), true);
  for (const chainId of [undefined, 8, -1, 7.5, '7', null, NaN]) {
    await refused({ ...domain, chainId }, `domain with ${JSON.stringify(chainId)} (${typeof chainId})`);
  }
  const real = await walletStage(t, { domain: { active: true, chainId: 7 } });
  assert.equal(await signedStageMatchesRetained({ ...real, chainId: 7 }), true);
  await refused(real, 'wallet domain without chain id');
});

test("signed-stage proof requires the block height the wallet signs and refuses any other form of it", async t => {
  const others = [undefined, -1, 0.5, '41', null, true, [41]], tooHigh = Number.MAX_SAFE_INTEGER + 1;
  for (const postFork of [false, true]) {
    const session = await walletStage(t, { postFork });
    assert.ok(Number.isSafeInteger(session.stage.record.signedTransaction.content.reference_block));
    assert.equal(await signedStageMatchesRetained(session), true, 'shipped wallet session');

    for (const namesHeight of [false, true]) {
      const { input, keys } = await sdkStage(postFork, { namesHeight });
      const { content } = input.stage.record.signedTransaction;
      assert.equal(content.reference_block, 41);
      assert.equal(keys.at(-1) === 'reference_block', !namesHeight, 'the SDK appends a new height and keeps a named one in place');
      assert.equal(await signedStageMatchesRetained(input), true, `SDK signature, retained request names the height: ${namesHeight}`);
      for (const value of [42, tooHigh, ...others]) {
        const altered = structuredClone(input);
        altered.stage.record.signedTransaction.content.reference_block = value;
        if (value === undefined) delete altered.stage.record.signedTransaction.content.reference_block;
        await refused(altered, `height ${JSON.stringify(value)} after signing`);
        if (value === undefined) continue;
        const retained = structuredClone(input.retained);
        retained.transaction.content.reference_block = value;
        await refused({ ...input, retained }, `retained height ${JSON.stringify(value)}`);
      }
    }

    const original = fixture(postFork);
    for (const value of others) {
      await changedContent(original, `signed height ${JSON.stringify(value)}`, content => {
        if (value === undefined) delete content.reference_block; else content.reference_block = value;
      });
    }
    // The canonical store cannot hold this height, so the signed record is built directly.
    const high = structuredClone(signedInput(original)), { signedTransaction } = high.stage.record;
    signedTransaction.content = { ...original.content, reference_block: tooHigh };
    high.hash = high.stage.hash = high.stage.record.hash = signedTransaction.hash = digest(JSON.stringify(signedTransaction.content));
    signedTransaction.signature.data = original.signer.signHex(high.hash);
    await refused(high, 'signed height above the safe range');

    const zero = structuredClone(original.content);
    zero.reference_block = 0;
    assert.equal(await signedStageMatchesRetained(signedInput({ ...original, content: zero })), true);
  }
});

test("signed-stage proof resolves false and never rejects on missing or malformed input", async () => {
  const valid = signedInput(fixture(true));
  await refused(undefined, 'missing arguments');
  await refused(null, 'null arguments');
  for (const [key, values] of Object.entries({
    stage: [undefined, null, 'stage', []],
    retained: [undefined, 'request', {}],
    wallet: [undefined, 5, '0x12', '0x' + 'g'.repeat(64), otherWallet.address],
    hash: [undefined, valid.hash.slice(1), valid.hash + '0', valid.hash.toUpperCase()],
  })) {
    for (const [index, value] of values.entries()) await refused({ ...valid, [key]: value }, `${key} case ${index}`);
  }
  const changes = {
    'missing record': input => { delete input.stage.record; },
    'missing transaction': (_, record) => { delete record.signedTransaction; },
    'string transaction': (_, record) => { record.signedTransaction = 'invalid'; },
    'non-object content': (_, record) => { record.signedTransaction.content = 0; },
    'malformed signature': (_, record) => { record.signedTransaction.signature = []; },
    'missing retained transaction': input => { delete input.retained.transaction; },
    'non-array data': (_, __, r) => { r.data = {}; },
    'non-object operation': (_, __, r) => { r.data[1] = 'create'; },
    'missing retained sender': (_, __, r) => { delete r.from; },
    'missing bound fields': (input, record) => { delete input.retained.contentHash; delete record.approved.contentHash; },
    'unencodable payload': (_, record, r) => {
      const { content } = record.signedTransaction;
      for (const op of [r.data[1], content.data[1], content.gcr_edits[1].context.data.variables]) {
        op.data.jobId = '\ud800';
      }
    },
    'unreadable debit': (_, record) => {
      Object.defineProperty(record.approved, 'debit', { get() { throw new Error('unreadable'); } });
    },
  };
  for (const [label, change] of Object.entries(changes)) {
    const input = structuredClone(valid);
    change(input, input.stage.record, input.retained.transaction.content);
    await refused(input, label);
  }
  for (const [field, value] of [['nonce', 0], ['nonce', 1.5], ['timestamp', 2.5]]) {
    const original = fixture(true);
    original.retained.transaction.content[field] = value;
    original.content[field] = value;
    if (field === 'nonce') original.approved.nonce = value;
    await refused(signedInput(original), `signed invalid ${field} ${value}`);
  }
});

test("signed-stage proof hashes the text in the signer's key order, not the stored order", async () => {
  for (const postFork of [false, true]) {
    const original = fixture(postFork);
    const sorted = signedInput(original, { text: JSON.stringify(stored(original.content)) });
    await refused(sorted, 'signature over stored order');
    const edits = original.content.gcr_edits;
    for (const [index, order] of [
      [0, Object.keys(edits[2])],
      [1, ['type', 'isRollback', 'target', 'txhash', 'context']],
      [2, Object.keys(edits[3])],
      [3, Object.keys(edits[0])],
    ]) {
      const content = structuredClone(original.content);
      content.gcr_edits[index] = Object.fromEntries(order.map(key => [key, edits[index][key]]));
      assert.deepEqual(stored(content), stored(original.content));
      await refused(signedInput({ ...original, content }), `wrong order for edit ${index}`);
    }
    const { from_ed25519_address, ...remaining } = original.content;
    await refused(signedInput({ ...original, content: { ...remaining, from_ed25519_address } }), 'sender after edits');

    const positioned = fixture(postFork, { withSender: true });
    assert.equal(await signedStageMatchesRetained(signedInput(positioned)), true);
    const { from_ed25519_address: sender, gcr_edits, ...fields } = positioned.content;
    await refused(signedInput({ ...positioned, content: { ...fields, from_ed25519_address: sender, gcr_edits } }),
      'existing sender appended');
  }
});

test("signed-stage proof takes no baseline from the approved record except the four bound members and the debit", async () => {
  for (const postFork of [false, true]) {
    const original = fixture(postFork);
    const other = fixture(postFork, { signer: otherWallet });
    const conflicts = {
      exactCreate: JSON.stringify(other.content.data[1]),
      data: JSON.stringify(other.content.data),
      storageFeeOs: '5000000000',
      transaction: other.retained.transaction,
      extra: other.content,
    };
    for (const key of [...Object.keys(conflicts), 'all']) {
      const input = signedInput(original);
      Object.assign(input.stage.record.approved, key === 'all' ? conflicts : { [key]: conflicts[key] });
      assert.equal(await signedStageMatchesRetained({ ...input, stage: stored(input.stage) }), true, key);
    }
    const input = signedInput(original);
    input.retained.transaction.content.data[1].data.jobId += 'x';
    await refused(input, 'only retained CREATE payload changed');
  }
});

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const member of Object.values(value)) deepFreeze(member);
    Object.freeze(value);
  }
  return value;
}

test("signed-stage proof judges a persisted stage without journal or network access", async () => {
  const first = fixture(true);
  const second = fixture(true, { signer: first.signer,
    artifact: { artifactType: 'Agreement', jobId: 'other-job', terms: { amount: '3' } } });
  const matching = deepFreeze(signedInput(first));
  const mixed = signedInput(second);
  mixed.stage.record.approved = matching.stage.record.approved;
  const interrupted = deepFreeze({ ...mixed, stage: stored(mixed.stage), retained: matching.retained });
  const fetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => { calls++; assert.fail('unexpected network call'); };
  try {
    for (let read = 0; read < 2; read++) {
      await refused(interrupted, 'different transaction saved before a refused projection');
      assert.equal(await signedStageMatchesRetained(matching), true);
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = fetch;
  }

  const source = await readFile(new URL('../src/portal/signed-stage-proof.mjs', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)].map(match => match[1]);
  assert.deepEqual(imports.sort(), [
    '../wallet/demos-signature.mjs', '../wallet/demos-transaction-signature.mjs', '@kynesyslabs/dacs',
  ]);
});
