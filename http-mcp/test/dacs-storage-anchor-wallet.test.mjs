// Source-aware offline compatibility evidence. Real packaged demosdk 4.0.35
// signing through the unchanged real plugin relay to a test-owned SDK-wire
// fixture. Approval callbacks here are test adapters; browser proof is separate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { contentHash, canonicalize, demosSignedTransactionProofHash, demosWriteEvidenceToAnchorReceipt, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { TP1_IDENTITY_RECORD } from '../public/portal/tp1-identity-record.mjs';
import { AGREEMENT_CREATE_JOURNAL_MAX_BYTES as maximum, AGREEMENT_CREATE_FINISH_HEADROOM_BYTES as headroom,
  AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES as wrapper } from '../public/portal/agreement-create-limits.mjs';
import * as shipped from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { describeRequest } from '../public/portal/embedded-wallet/approval.mjs';
import { startHarness } from './helpers/harness.mjs';
import { installLoopbackOnlyGuard, externalAttempts } from './helpers/embedded-wallet-flow-fixtures.mjs';
import { nodeTook } from './helpers/node-broadcast-answer.mjs';
import { localEffect } from './helpers/wallet-check.mjs';
import { startAnchorFixture, anchorRequest, memoryAnchorJournal, digest, FIXTURE_IDENTITY } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';
// Exact installed pin's pure projection helper; the package root does not
// export it and the substrate barrel eagerly loads its optional demosdk peer.
import { demosTransactionContentMatches } from '../node_modules/@kynesyslabs/dacs/dist/substrate/demosWriteEvidence.js';

installLoopbackOnlyGuard();
globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/portal/assets/embedded-wallet/index.html');
const { Demos, Identities, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');
const clone = (v) => structuredClone(v);
const op = (r) => r.transaction.content.data[1];
const send = (wallet, request) => wallet.session.request({ method: 'sendTransaction', params: [request] });

async function setup(t, { sdk = shipped, journal = memoryAnchorJournal(), decide = () => true, DemosCtor = Demos, fixture = {} } = {}) {
  const chain = await startAnchorFixture(fixture);
  const h = await startHarness({ chain, env: { DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback' } });
  t.after(() => h.close());
  const network = h.config.chain.network;
  const transport = { profile: 'simulated-loopback', network, rpcUrl: `${h.origin}/portal/api/wallet-rpc` };
  const approvals = [];
  const session = sdk.createSdkWalletSession({ DemosCtor, IdentitiesCtor: Identities, validateMnemonic, anchorJournal: journal, transactionTransport: transport,
    approve: async (r) => { approvals.push(clone(r)); return decide(r, { chain, session }); } });
  const account = await session.create();
  t.after(() => session.lock());
  return { chain, h, network, transport, approvals, session, account, journal, request: (args) => anchorRequest(account.address, network, args) };
}

function failed(result, code) {
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.error.code, code, result.error.message);
}

function recordingJournal() {
  const journal = memoryAnchorJournal(), puts = [];
  return { ...journal, puts, put(lane, record) {
    const write = { lane, record: clone(record) };
    puts.push(write);
    journal.put(lane, record);
    write.retained = journal.get(lane);
  } };
}

test('the issued and the sent record of an anchor both keep the approved debit as six exact decimal strings, after the fork and before it', async t => {
  for (const postFork of [true, false]) await t.test(postFork ? 'post-fork' : 'pre-fork', async s => {
    const journal = recordingJournal();
    const w = await setup(s, { journal, fixture: { postFork, networkFee: 2, rpcFee: 3 } });
    const result = await send(w, w.request());
    assert.equal(result.success, true, result.error?.message);
    assert.equal(w.approvals.length, 1);
    const shown = w.approvals[0].content.debit;
    const os = dem => String(BigInt(dem) * 1_000_000_000n);
    assert.deepEqual(journal.puts.map(({ record }) => record.stage), ['broadcast-started', 'broadcast-accepted']);
    for (const { lane, record, retained } of journal.puts) {
      assert.equal(record.lane, lane);
      assert.deepEqual(retained, record);
      assert.deepEqual(record.approved.debit, {
        storageFeeOs: '1000000000', gasOs: '1000000000', networkFeeOs: '2000000000',
        rpcFeeOs: '3000000000', additionalFeeOs: '0', totalOs: '7000000000',
      });
      assert.deepEqual(record.approved.debit, {
        storageFeeOs: os(shown.storageFeeDem), gasOs: os(shown.sdkGasDem), networkFeeOs: os(shown.networkFeeDem),
        rpcFeeOs: os(shown.rpcFeeDem), additionalFeeOs: os(shown.additionalFeeDem), totalOs: shown.totalOs,
      });
    }
  });
});

// Exercise both bounds in agreement-create-limits. Short integers leave room
// for escaped publication metadata. Wide integers maximize receipt growth.
const widest = Number.MAX_SAFE_INTEGER;
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value));
function fillLimit(object, key, character, remaining) {
  object[key] += character.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
}

function limitRequest(buyer, wide) {
  const seller = createEphemeralWallet();
  const { network, chainIdentity, pinVersion } = TP1_IDENTITY_RECORD;
  const jobId = '1'.repeat(26);
  const nonce = wide ? widest : 1;
  const parties = [{ role: 'buyer', primaryClaim: buyer.claim }, { role: 'seller', primaryClaim: seller.claim }];
  const key = wide ? 'schemaUrl' : '';
  const artifact = {
    payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId, parties,
    terms: { price: { currency: 'DEM' }, rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.address, phaseIndex: 2, railId: 'demos-native:DEM' }] },
    [key]: wide ? 'https://schema.invalid/é/' : '',
    signatures: parties.map(({ primaryClaim }) => ({ party: primaryClaim, algorithm: 'ed25519', value: 'x'.repeat(86) })),
  };
  fillLimit(artifact, key, wide ? '\\' : '"', 24 * 1024 - encodedBytes(artifact));
  const options = { artifact, nonce, artifactKind: 'Agreement', logicalAddress: 'dacs3:agreement:' + jobId };
  const message = 'dacs-payee-bound-agreement:v1:' + anchorRequest(buyer.address, network, options).contentHash;
  for (const [i, wallet] of [buyer, seller].entries()) artifact.signatures[i].value = wallet.signBytes(message).toString('base64url');
  assert.equal(encodedBytes(artifact), 24 * 1024);
  const request = anchorRequest(buyer.address, network, options);
  request.kind = shipped.DEVNET_AGREEMENT_STORAGE_KIND;
  request.profile = shipped.DEVNET_AGREEMENT_TRANSPORT_PROFILE;
  const content = request.transaction.content;
  Object.assign(content, { chainIdentity, timestamp: nonce });
  const bindingVersion = 'dacs-demos-network-binding/v1', endpoint = 'https://a/', transportAuthority = 'a';
  const bindingId = digest(JSON.stringify([bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority]));
  const binding = { source: 'devnet-agreement-transport/v1', bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority, bindingId };
  op(request).metadata.networkBinding = binding;
  if (wide) content.from_ed25519_address = buyer.address;
  else {
    binding.settlementPublication = { policy: shipped.DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence',
      phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-' };
    fillLimit(binding.settlementPublication, 'authority', '"', 64 * 1024 - encodedBytes(request));
    assert.equal(encodedBytes(request), 64 * 1024);
  }
  return request;
}

async function sendLimitRequest(wide, anchorJournal) {
  const buyer = createEphemeralWallet(), request = limitRequest(buyer, wide);
  const transportBinding = op(request).metadata.networkBinding;
  const { settlementPublication, network, bindingId, bindingVersion, chainIdentity } = transportBinding;
  const fee = String(BigInt(widest) * 1_000_000_000n);
  class SigningNode {
    connectWallet() {}
    getAddress() { return buyer.address; }
    connect(url) { this.rpc_url = url; }
    getNetworkInfo() { return { chainId: widest, forks: { osDenomination: { activated: true, activationHeight: 0 }, signatureDomain: { activated: true, activationHeight: 0 } } }; }
    nodeCall(method) {
      if (method === 'getAddressNonce') return request.transaction.content.nonce - 1;
      if (method === 'getNetworkParameters') return { networkFee: widest, rpcFee: widest };
      return this.getNetworkInfo();
    }
    signMessage(text) { return { type: 'ed25519', data: buyer.signHex(text) }; }
    async sign(tx) {
      await this.getNetworkInfo();
      const c = tx.content, variables = c.data[1], sender = c.from;
      const edit = (type, operation, amount) => ({ type, operation, amount, account: sender, isRollback: false, txhash: '' });
      c.reference_block = widest;
      c.from_ed25519_address = sender;
      c.amount = '0';
      c.transaction_fee = { network_fee: fee, rpc_fee: fee, additional_fee: '0', rpc_address: null };
      c.gcr_edits = [edit('balance', 'remove', '3000000000'), { type: 'storageProgram', target: c.to, isRollback: false, txhash: '',
        context: { operation: variables.operation, sender, data: { variables, metadata: variables.metadata } } },
      edit('balance', 'remove', '1000000000'), edit('nonce', 'add', 1)];
      tx.hash = digest(JSON.stringify(c));
      tx.signature = this.signMessage(`demos-tx:v1:${widest}:${tx.hash}`);
      return tx;
    }
    confirm(transaction) { return { result: 200, response: { data: { transaction, valid: true } } }; }
    broadcast(validity) { return nodeTook(validity.response.data.transaction); }
  }
  const origin = globalThis.location.origin;
  const savedFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ binding: { network, bindingId, bindingVersion, chainIdentity } });
    const wallet = shipped.createSdkWalletSession({ DemosCtor: SigningNode, validateMnemonic: () => true, approve: () => true, anchorJournal,
      transactionTransport: { network, profile: request.profile, transportBinding, ...(settlementPublication ? { settlementPublication } : {}),
        rpcUrl: origin + '/portal/api/devnet-native-wallet-rpc', bindingUrl: origin + '/portal/api/devnet-native-wallet-binding' } });
    await wallet.importMnemonic('fixture');
    const effect = localEffect(request.jobId, 'agreementCreate', () => wallet.getPublicAccount()?.address === buyer.address);
    const result = await wallet.request({ method: 'sendTransaction', params: [request], effect });
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.equal(result.data.status, 'broadcast_accepted');
  } finally { globalThis.fetch = savedFetch; }
}

function finishAtLimit(accepted) {
  const { signedTransaction, hash, nonce, approved } = accepted;
  const { chainIdentity, from, to, data } = signedTransaction.content;
  const { programName, data: artifact, metadata } = data[1];
  const { logicalAddress, contentHash, owner: writer } = approved;
  const evidence = {
    evidenceVersion: '1', operation: 'create', chainIdentity, writer: from, logicalName: logicalAddress, nativeAddress: to,
    nonce, transactionRef: hash, signedTransaction: canonicalize(signedTransaction), signedTransactionHash: demosSignedTransactionProofHash(signedTransaction),
    blockNumber: widest, blockTimestamp: widest - widest % 1000, blockHash: 'b'.repeat(64), finalityProof: '{}', finalityProofHash: digest('{}'),
    nativeRead: { owner: from, programName, valueHash: digest(canonicalize(artifact)), metadataHash: digest(canonicalize(metadata)), observedAt: widest },
  };
  const anchorReceipt = demosWriteEvidenceToAnchorReceipt({ logicalAddress, contentHash, writer, evidence });
  return { ...accepted, anchorReceipt, observation: 'native-read-visible' };
}

test("the refreshed wallet's largest supported issued records are kept exactly by the bounded journal and fit both journal limits", async t => {
  assert.equal(wrapper, 245);
  assert.equal(maximum, 539641);
  assert.equal(headroom, 1754);
  const dir = mkdtempSync(join(tmpdir(), 'anchor-journal-'));
  const maxValueBytes = maximum + headroom;
  const journal = openDurableWalletJournal({ path: join(dir, 'wallet.sqlite'), mode: 'create', maxValueBytes });
  t.after(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const keyFor = lane => 'sr2/wallet/' + lane;
  for (const wide of [false, true]) {
    const writes = [];
    await sendLimitRequest(wide, {
      withWalletLock: (lane, run) => journal.withWalletLock(keyFor(lane), run),
      get: lane => journal.get(keyFor(lane)),
      async put(lane, issued) {
        const key = keyFor(lane);
        const text = JSON.stringify(issued);
        await journal.put(key, issued);
        writes.push({ lane, text, retained: await journal.get(key) });
      },
    });
    for (const { lane, text, retained } of writes) {
      assert.equal(JSON.stringify(retained), text);
      assert.equal(lane, retained.lane);
      // Both shapes pay 3 DEM for storage, 1 for gas and two maximum safe integer fees.
      assert.deepEqual(retained.approved.debit, {
        storageFeeOs: '3000000000', gasOs: '1000000000',
        networkFeeOs: '9007199254740991000000000', rpcFeeOs: '9007199254740991000000000',
        additionalFeeOs: '0', totalOs: '18014398509481986000000000',
      });
      const bodyBytes = encodedBytes({ token: 'x'.repeat(43), op: 'put', lane, record: retained });
      assert.equal(bodyBytes, Buffer.byteLength(text) + wrapper);
      assert.ok(bodyBytes <= maximum);
      assert.ok(bodyBytes + headroom <= maxValueBytes);
    }
    const records = writes.map(write => write.retained);
    assert.deepEqual(records.map(record => record.stage), ['broadcast-started', 'broadcast-accepted']);
    const [started, accepted] = records;
    assert.deepEqual(Object.values(started.approved.debit).map(value => value.length), [10, 10, 25, 25, 1, 26]);
    assert.equal(Object.keys(accepted.approved.debit).length, 6);
    assert.deepEqual(accepted, { ...started, stage: 'broadcast-accepted' });
    const finished = finishAtLimit(accepted);
    assert.equal(encodedBytes(started), wide ? 227261 : 539395);
    assert.equal(encodedBytes(accepted), encodedBytes(started) + 1);
    assert.equal(encodedBytes(accepted) + wrapper, wide ? 227507 : maximum);
    assert.equal(encodedBytes(finished), wide ? 229015 : 541134);
    assert.equal(encodedBytes(finished) - encodedBytes(started), wide ? headroom : 1739);
    assert.ok(encodedBytes(finished) <= maxValueBytes);
  }
});

test('explicit anchor kind: actual SDK signing, independent owner, exact bytes and complete debit; pre/post fork controls', async (t) => {
  assert.equal(JSON.parse(readFileSync(new URL('../public/portal/embedded-wallet/runtime-manifest.json', import.meta.url))).sdk.version, '4.0.35');
  assert.equal(shipped.DACS_STORAGE_ANCHOR_CHAIN_IDENTITY, FIXTURE_IDENTITY);
  for (const postFork of [true, false]) await t.test(postFork ? 'post-fork OS strings' : 'pre-fork whole DEM', async (s) => {
    const w = await setup(s, { fixture: { postFork } });
    const r = w.request();
    assert.equal(r.contentHash, digest('{"artifactType":"Agreement","jobId":"offline-sr2-job","terms":{"amount":"2.5","currency":"DEM"}}'));
    assert.equal(r.envelopeHash, digest('{"artifactType":"Agreement","jobId":"offline-sr2-job","signatures":[{"opaque":"scope-carrier"}],"terms":{"amount":"2.5","currency":"DEM"}}'));
    assert.equal(contentHash(op(r).data), r.contentHash);
    assert.equal(digest(canonicalize(op(r).data)), r.envelopeHash);
    assert.equal(logicalToStorageProgramName(r.logicalAddress), op(r).programName);
    const out = await send(w, r);
    assert.equal(out.success, true, JSON.stringify(out));
    assert.equal(out.data.evidenceMode, 'simulated-fixture');
    assert.deepEqual(w.chain.record.broadcastAttempts, [out.data.hash]);
    assert.equal(w.approvals.length, 1);
    const a = w.approvals[0].content;
    assert.equal(a.kind, shipped.DACS_STORAGE_ANCHOR_KIND);
    for (const k of ['owner', 'jobId', 'logicalAddress', 'artifactKind', 'contentHash', 'envelopeHash']) assert.equal(a[k], r[k]);
    assert.equal(a.storageAddress, op(r).storageAddress);
    assert.equal(a.programName, op(r).programName);
    assert.equal(a.exactStorageBytes, canonicalize(op(r).data));
    assert.equal(a.exactCreate, JSON.stringify(JSON.parse(canonicalize(op(r)))));
    assert.equal(a.storageBytes, Buffer.byteLength(a.exactStorageBytes));
    assert.deepEqual([a.debit.storageFeeDem, a.debit.sdkGasDem, a.debit.networkFeeDem, a.debit.rpcFeeDem, a.debit.additionalFeeDem, a.debit.totalDem, a.debit.totalOs, a.debit.transactionFeeOs, a.debit.storageFeeOs], ['1', '1', '2', '3', '0', '7', '7000000000', '6000000000', '1000000000']);
    const rendered = describeRequest(w.approvals[0]);
    for (const exact of [r.logicalAddress, r.owner, r.contentHash, r.envelopeHash, a.exactStorageBytes.replaceAll('"', '\\"'), '7000000000']) assert.ok(rendered.content.includes(exact));
    const signed = w.chain.record.accepted[0];
    assert.equal(signed.content.network, w.network);
    assert.equal(signed.content.chainIdentity, FIXTURE_IDENTITY);
    assert.equal(signed.content.gcr_edits.length, 4);
    assert.equal(w.journal.snapshot()[0][1].stage, 'broadcast-accepted');
    assert.equal(w.session.getWriteProfile().transactionKinds.includes(shipped.DACS_STORAGE_ANCHOR_KIND), true);
    failed(await send(w, r), 'stale_plan');
    assert.equal(w.approvals.length, 1, 'consumed nonce cannot ask for another approval');
  });
  assert.deepEqual(externalAttempts, []);
});

test('kind and profile are explicit; generic SR-2 does not relax Listing, default/held profiles never call RPC', async (t) => {
  const w = await setup(t);
  failed(await send(w, w.request().transaction), 'invalid_params');
  assert.deepEqual(w.chain.record.calls, []);
  for (const transport of [undefined, { profile: 'testnet-held', network: 'held-testnet' }, { profile: 'public', network: 'unavailable', rpcUrl: 'http://127.0.0.1:9' }]) {
    const session = shipped.createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, transactionTransport: transport, anchorJournal: memoryAnchorJournal(), approve: async () => true });
    await session.create();
    failed(await session.request({ method: 'sendTransaction', params: [w.request()] }), transport?.profile === 'testnet-held' ? 'held_for_review' : transport ? 'unsupported' : 'not_configured');
    session.lock();
  }
  const noJournal = shipped.createSdkWalletSession({ DemosCtor: Demos, transactionTransport: w.transport });
  await noJournal.create();
  failed(await noJournal.request({ method: 'sendTransaction', params: [w.request()] }), 'not_configured');
  assert.equal(noJournal.getWriteProfile().transactionKinds.includes(shipped.DACS_STORAGE_ANCHOR_KIND), false);
  noJournal.lock();
  for (const rpcUrl of ['https://rpc.example.invalid/portal/api/wallet-rpc', `${w.h.origin}/`, 'http://localhost:9/portal/api/wallet-rpc']) {
    const session = shipped.createSdkWalletSession({ DemosCtor: Demos, transactionTransport: { ...w.transport, rpcUrl }, anchorJournal: memoryAnchorJournal() });
    const account = await session.create();
    failed(await session.request({ method: 'sendTransaction', params: [anchorRequest(account.address, w.network)] }), 'unsupported');
    session.lock();
  }
  assert.deepEqual(w.chain.record.calls, []);
});

test('changed name/hash/envelope/scope/owner/native/nonce/network/CREATE boundaries reject before approval or RPC', async (t) => {
  const w = await setup(t);
  const cases = [
    ['program name', (r) => { op(r).programName = 'dacs1-other'; }],
    ['metadata hash', (r) => { op(r).metadata.contentHash = 'f'.repeat(64); }],
    ['declared scope hash', (r) => { r.contentHash = op(r).metadata.contentHash = 'f'.repeat(64); }],
    ['declared envelope hash', (r) => { r.envelopeHash = op(r).metadata.envelopeHash = 'f'.repeat(64); }],
    ['changed signed scope', (r) => { op(r).data.terms.amount = '3'; }],
    ['changed signature envelope', (r) => { op(r).data.signatures[0].opaque = 'other'; }],
    ['logical address', (r) => { op(r).metadata.logicalAddress = 'dacs3:agreement:other-job'; }],
    ['extra metadata', (r) => { op(r).metadata.extra = 'unapproved'; }],
    ['native address', (r) => { r.transaction.content.to = op(r).storageAddress = `stor-${'f'.repeat(40)}`; }],
    ['nonce-derived coordinate', (r) => { r.transaction.content.nonce = 2; }],
    ['zero nonce', (r) => { r.transaction.content.nonce = 0; }],
    ['unsafe nonce', (r) => { r.transaction.content.nonce = Number.MAX_SAFE_INTEGER + 1; }],
    ['job identity', (r) => { r.jobId = 'different-job'; }],
    ['kind identity', (r) => { r.artifactKind = 'DeliveryEvidence'; }],
    ['network label', (r) => { r.network = 'other'; }],
    ['signed network', (r) => { r.transaction.content.network = 'other'; }],
    ['signed chain', (r) => { r.transaction.content.chainIdentity = 'e'.repeat(64); }],
    ['CREATE operation', (r) => { op(r).operation = 'UPDATE_STORAGE_PROGRAM'; }],
    ['salt', (r) => { op(r).salt = 'changed'; }],
    ['additional fee', (r) => { r.transaction.content.transaction_fee.additional_fee = 1; }],
    ['hidden content charge', (r) => { r.transaction.content.custom_charges = [{ amount: 1 }]; }],
    ['owner claim', (r) => { r.owner = `did:demos:agent:${'f'.repeat(64)}`; }, 'wrong_wallet'],
    ['sender', (r) => { r.transaction.content.from = `0x${'f'.repeat(64)}`; }, 'wrong_wallet'],
  ];
  for (const [name, change, code = 'invalid_params'] of cases) await t.test(name, async () => {
    const request = w.request(); change(request);
    failed(await send(w, request), code);
    assert.equal(w.approvals.length, 0);
    assert.equal(w.chain.record.calls.length, 0);
  });
  assert.equal((await send(w, w.request())).success, true, 'otherwise-valid accepting control');
});

test('exact storage fee chunk boundary and 24 KiB relay-safe/name bounds', async (t) => {
  for (const bytes of [10240, 10241, 24576]) await t.test(`${bytes} artifact bytes`, async (s) => {
    const w = await setup(s);
    const artifact = { artifactType: 'Agreement', body: '', jobId: 'offline-sr2-job' };
    artifact.body = 'a'.repeat(bytes - Buffer.byteLength(canonicalize(artifact)));
    const out = await send(w, w.request({ artifact }));
    assert.equal(out.success, true, JSON.stringify(out));
    assert.equal(w.approvals[0].content.storageBytes, bytes);
    assert.equal(w.approvals[0].content.debit.storageFeeDem, String(Math.ceil(bytes / 10240)));
  });
  const w = await setup(t);
  const overflow = { artifactType: 'Agreement', body: '', jobId: 'offline-sr2-job' };
  overflow.body = 'a'.repeat(24577 - Buffer.byteLength(canonicalize(overflow)));
  failed(await send(w, w.request({ artifact: overflow })), 'invalid_params');
  failed(await send(w, w.request({ logicalAddress: `dacs3:${'a'.repeat(250)}` })), 'invalid_params');
  assert.equal(w.approvals.length, 0);
});

test('an unavailable signing fork answer refuses before SDK signing, confirmation or broadcast', async (t) => {
  let signCalls = 0;
  class MissingFork extends Demos {
    async getNetworkInfo() { return null; }
    async sign(...args) { signCalls++; return super.sign(...args); }
  }
  const w = await setup(t, { DemosCtor: MissingFork });
  const result = await send(w, w.request());
  failed(result, 'payload_mismatch');
  assert.equal(result.data, null);
  assert.equal(signCalls, 0);
  assert.deepEqual([w.chain.record.confirms.length, w.chain.record.broadcastAttempts.length, w.chain.record.accepted.length], [0, 0, 0]);
});

test('browser CF-1 snapshot agrees with the pinned SDK; non-JSON or mutable members are refused', async (t) => {
  const w = await setup(t);
  const cases = [
    ['nonfinite', (r) => { op(r).data.extra = Infinity; }],
    ['undefined', (r) => { op(r).data.extra = undefined; }],
    ['bigint', (r) => { op(r).data.extra = 1n; }],
    ['lone surrogate', (r) => { op(r).data.extra = '\uD800'; }],
    ['accessor', (r) => { Object.defineProperty(op(r).data, 'extra', { enumerable: true, get() { throw new Error('must not evaluate getter'); } }); }],
    ['hidden member', (r) => { Object.defineProperty(op(r).data, 'extra', { value: 'hidden', enumerable: false }); }],
    ['symbol', (r) => { op(r).data[Symbol('extra')] = 'hidden'; }],
    ['sparse array', (r) => { op(r).data.extra = Array(2); }],
    ['array extra', (r) => { op(r).data.extra = [1]; op(r).data.extra.hidden = true; }],
    ['nonplain object', (r) => { op(r).data.extra = new Date(); }],
    ['cycle', (r) => { op(r).data.extra = op(r).data; }],
    ['excessive nesting', (r) => { let current = op(r).data; for (let i = 0; i < 70; i++) { current.extra = {}; current = current.extra; } }],
  ];
  for (const [name, change] of cases) await t.test(name, async () => {
    const r = w.request(); change(r); failed(await send(w, r), 'invalid_params');
    assert.equal(w.approvals.length, 0); assert.equal(w.chain.record.calls.length, 0);
  });
  const artifact = { '10': 'ten', '2': 'two', artifactType: 'Agreement', jobId: 'offline-sr2-job', text: 'ASCII exact bytes', signatures: [{ raw: 'unsigned carrier' }], nested: { signatures: 'retained signed data' } };
  const r = w.request({ artifact });
  assert.equal(r.contentHash, contentHash(artifact));
  assert.equal(r.envelopeHash, digest(canonicalize(artifact)));
  const out = await send(w, r);
  assert.equal(out.success, true, JSON.stringify(out));
  const a = w.approvals[0].content;
  assert.equal(a.exactStorageBytes, JSON.stringify(w.chain.record.accepted[0].content.data[1].data), 'the approval shows the actual JSON storage bytes, including numeric-key ordering');
  assert.equal(JSON.parse(a.exactStorageBytes).text, 'ASCII exact bytes');
  assert.equal(a.storageBytes, Buffer.byteLength(a.exactStorageBytes));
  // demosdk 4.0.35 websdk/demosclass.js:920 and encryption/Hashing.js:24-38 hash UTF-8.
  await t.test('non-ASCII CREATE requires the exact UTF-8 digest before confirm/send', async (s) => {
    let captured;
    class Capture extends Demos { async sign(...args) { captured = await super.sign(...args); return captured; } }
    const x = await setup(s, { DemosCtor: Capture, journal: recordingJournal() });
    const value = { artifactType: 'Agreement', jobId: 'offline-sr2-job', text: 'Cafe\u0301 \u{1f680}' };
    const request = x.request({ artifact: value });
    assert.equal(request.contentHash, contentHash(value));
    assert.equal(request.envelopeHash, digest(canonicalize(value)));
    const result = await send(x, request);
    assert.equal(result.success, true, JSON.stringify(result));
    const expectedUtf8Hash = digest(JSON.stringify(captured.content));
    assert.equal(captured.hash, expectedUtf8Hash);
    assert.equal(result.data.hash, expectedUtf8Hash);
    assert.equal(captured.content.data[1].data.text, 'Caf\u00e9 \u{1f680}');
    assert.equal(x.approvals[0].content.exactStorageBytes, JSON.stringify(captured.content.data[1].data));
    assert.equal(x.chain.record.confirms.length, 1);
    assert.deepEqual(x.chain.record.broadcastAttempts, [expectedUtf8Hash]);

    // A correctly signed hash over different bytes must still be held locally.
    class WrongEncoding extends Demos {
      async sign(...args) {
        const signed = await super.sign(...args);
        signed.hash = digest(JSON.stringify(signed.content).normalize('NFD'));
        assert.notEqual(signed.hash, digest(JSON.stringify(signed.content)));
        signed.signature = await this.signMessage(signed.hash, { algorithm: 'ed25519', raw: true });
        return signed;
      }
    }
    const altered = await setup(s, { DemosCtor: WrongEncoding });
    failed(await send(altered, altered.request({ artifact: value })), 'payload_mismatch');
    assert.equal(altered.chain.record.confirms.length, 0);
    assert.equal(altered.chain.record.broadcastAttempts.length, 0);
  });
});

test('approval must explicitly accept; locking, changed nonce/network/fees and input mutation are controlled', async (t) => {
  for (const [name, decide, code] of [
    ['decline', () => false, 'user_rejected'],
    ['lock', (_r, { session }) => { session.lock(); return true; }, 'locked'],
    ['nonce drift', (_r, { chain, session }) => { chain.setNonce(session.getPublicAccount().address, 1); return true; }, 'stale_plan'],
    ['network drift', (_r, { chain }) => { chain.faults.chainIdentity = 'e'.repeat(64); return true; }, 'payload_mismatch'],
    ['denomination drift', (_r, { chain }) => { chain.faults.postFork = false; return true; }, 'payload_mismatch'],
    ['fee drift', (_r, { chain }) => { chain.faults.networkFee = 12; return true; }, 'payload_mismatch'],
  ]) await t.test(name, async (s) => {
    const w = await setup(s, { decide, journal: recordingJournal() });
    failed(await send(w, w.request()), code);
    assert.deepEqual(w.journal.puts, []);
    assert.equal(w.chain.record.broadcastAttempts.length, 0);
    assert.equal(w.chain.record.confirms.length, 0);
  });
  let original;
  const w = await setup(t, { decide: () => { op(original).data.terms.amount = '99'; original.transaction.content.network = 'other'; return true; } });
  original = w.request();
  assert.equal((await send(w, original)).success, true);
  assert.equal(w.chain.record.accepted[0].content.data[1].data.terms.amount, '2.5', 'signs the captured exact bytes');
});

test('CREATE outside the testnet pin: a height that does not fix the unit is refused before the key is used', async t => {
  for (const [height, activationHeight, allowed] of [[1, 0, true], [0, 0, true], [5, 5, true], [4, 5, false],
    [1, undefined, false], [1, null, false], [1, '0', false], [1, -1, false], [1, 1.5, false], [null, 0, false], ['1', 0, false]]) {
    let keyUses = 0;
    const w = await setup(t, { DemosCtor: class extends Demos {
      async sign(...args) {
        const primitive = this.crypto.sign;
        this.crypto.sign = (...input) => { keyUses++; return primitive.apply(this.crypto, input); };
        try { return await super.sign(...args); } finally { this.crypto.sign = primitive; }
      }
    } });
    Object.assign(w.chain.faults, { height, activationHeight });
    const result = await send(w, w.request());
    if (allowed) assert.equal(result.success, true, JSON.stringify(result.error)); else failed(result, 'payload_mismatch');
    assert.deepEqual([keyUses, w.chain.record.confirms.length, w.chain.record.broadcastAttempts.length], Array(3).fill(Number(allowed)));
  }
});

test('CREATE outside the testnet pin: a signed height below the activation height is refused though the SDK read no height', async t => {
  for (const [activationHeight, allowed] of [[5, false], [4, true]]) {
    const w = await setup(t, { DemosCtor: class extends Demos { async _signingReferenceBlock() { return 4; } } });
    w.chain.faults.activationHeight = activationHeight;
    const result = await send(w, w.request());
    if (allowed) assert.equal(result.success, true, JSON.stringify(result.error)); else failed(result, 'payload_mismatch');
    assert.deepEqual([w.chain.record.confirms.length, w.chain.record.broadcastAttempts.length], Array(2).fill(Number(allowed)));
  }
});

// Capture what actually left the signer. The provider can map more than one
// failure to payload_mismatch, including an invalid signature.
function observedSigner(change, resign, attempts) {
  return class extends Demos {
    async sign(...args) {
      const attempt = {};
      attempts.push(attempt);
      const signed = await super.sign(...args);
      attempt.original = JSON.stringify(signed.content);
      change(signed);
      if (resign) {
        signed.hash = digest(JSON.stringify(signed.content));
        signed.signature = await this.signMessage(signed.hash, { algorithm: 'ed25519', raw: true });
      }
      attempt.returned = clone(signed);
      return signed;
    }
  };
}

function checkSigned(attempts, address, changed, valid) {
  assert.equal(attempts.length, 1);
  const [{ original, returned }] = attempts;
  assert.ok(returned);
  const bytes = JSON.stringify(returned.content);
  assert.equal(bytes !== original, changed);
  assert.equal(returned.hash, digest(bytes));
  const key = createPublicKey({ format: 'jwk', key: { crv: 'Ed25519', kty: 'OKP', x: Buffer.from(address.slice(2), 'hex').toString('base64url') } });
  assert.equal(verify(null, Buffer.from(returned.hash), key, Buffer.from(returned.signature.data.replace(/^0x/, ''), 'hex')), valid);
}

test('re-signing the unchanged CREATE digest with the same signer reaches the loopback relay once', async t => {
  const attempts = [];
  const w = await setup(t, { DemosCtor: observedSigner(() => {}, true, attempts) });
  const result = await send(w, w.request());
  checkSigned(attempts, w.account.address, false, true);
  assert.equal(result.success, true);
  assert.equal(w.chain.record.confirms.length, 1);
  assert.equal(w.chain.record.broadcastAttempts.length, 1);
});

test('actual signer alterations cannot issue a payload with hidden debit, storage edit, signature, fees or network changes', async (t) => {
  const cases = [
    ['extra debit', (s) => s.content.gcr_edits.push(clone(s.content.gcr_edits[0]))],
    ['rollback', (s) => { s.content.gcr_edits[0].isRollback = true; }],
    ['storage edit', (s) => { s.content.gcr_edits[1].context.data.variables.metadata.contentHash = 'f'.repeat(64); }],
    ['hidden fee', (s) => { s.content.transaction_fee.additional_fee = '1000000000'; }],
    ['network', (s) => { s.content.network = 'other'; }],
    ['nonce', (s) => { s.content.nonce = 2; }],
    ['bad signature', (s) => { s.signature.data = `0x${'0'.repeat(128)}`; }, false],
  ];
  for (const [name, change, resign = true] of cases) await t.test(name, async (s) => {
    const attempts = [];
    const Altered = observedSigner(change, resign, attempts);
    const w = await setup(s, { DemosCtor: Altered, journal: recordingJournal() });
    failed(await send(w, w.request()), 'payload_mismatch');
    assert.deepEqual(w.journal.puts, []);
    checkSigned(attempts, w.account.address, resign, resign);
    assert.equal(w.approvals.length, 1);
    assert.equal(w.chain.record.confirms.length, 0);
    assert.equal(w.chain.record.broadcastAttempts.length, 0);
  });
});

test('confirmation retains every approved field, projection and debit; changed responses never broadcast', async (t) => {
  const cases = [
    ['envelope', (d) => { d.transaction.content.data[1].data.signatures[0].opaque = 'different'; }],
    ['scope', (d) => { d.transaction.content.data[1].metadata.contentHash = 'f'.repeat(64); }],
    ['owner', (d) => { d.transaction.content.from = `0x${'f'.repeat(64)}`; }],
    ['nonce', (d) => { d.transaction.content.nonce = 2; }],
    ['network', (d) => { d.transaction.content.network = 'other'; }],
    ['chain', (d) => { d.transaction.content.chainIdentity = 'f'.repeat(64); }],
    ['native', (d) => { d.transaction.content.to = `stor-${'f'.repeat(40)}`; }],
    ['program name', (d) => { d.transaction.content.data[1].programName = 'different'; }],
    ['hash', (d) => { d.transaction.hash = 'f'.repeat(64); }],
    ['signature', (d) => { d.transaction.signature.data = `0x${'0'.repeat(128)}`; }],
    ['fee', (d) => { d.transaction.content.transaction_fee.network_fee = '99000000000'; }],
    ['fee extra', (d) => { d.transaction.content.transaction_fee.extra = 'hidden'; }],
    ['RPC fee recipient', (d) => { d.transaction.content.transaction_fee.rpc_address = `0x${'f'.repeat(64)}`; }],
    ['hidden transaction field', (d) => { d.transaction.extra_charges = [{ amount: 1 }]; }],
    ['hidden confirmation field', (d) => { d.extra_charges = [{ amount: 1 }]; }],
    ['custom charge', (d) => { d.custom_charges = [{ amount: '1000000000' }]; }],
    ['gas view', (d) => { d.gas_operation = { fees: { network_fee: '2000000000', rpc_fee: '3000000000', additional_fee: '1000000000' } }; }],
    ['extra edit', (d) => { d.transaction.content.gcr_edits.push(clone(d.transaction.content.gcr_edits[0])); }],
    ['edit amount', (d) => { d.transaction.content.gcr_edits[0].amount = '99000000000'; }],
    ['edit target', (d) => { d.transaction.content.gcr_edits[1].target = `stor-${'f'.repeat(40)}`; }],
    ['edit txhash', (d) => { d.transaction.content.gcr_edits[3].txhash = 'f'.repeat(64); }],
    ['edit rollback', (d) => { d.transaction.content.gcr_edits[1].isRollback = true; }],
    ['edit hidden property', (d) => { d.transaction.content.gcr_edits[2].hidden = 'charge'; }],
  ];
  for (const [name, change] of cases) await t.test(name, async (s) => {
    const w = await setup(s, { journal: recordingJournal() });
    w.chain.faults.confirmation = (response) => change(response.data);
    failed(await send(w, w.request()), 'confirm_rejected');
    assert.deepEqual(w.journal.puts, []);
    assert.equal(w.approvals.length, 1);
    assert.equal(w.chain.record.confirms.length, 1);
    assert.equal(w.chain.record.broadcastAttempts.length, 0);
    w.chain.faults.confirmation = null;
    assert.equal((await send(w, w.request())).success, true, 'otherwise-valid accepting control');
  });
});

test('documented signed-to-executed integer/txhash projection retains the pinned SDK proof contract', async (t) => {
  const w = await setup(t);
  w.chain.faults.confirmation = (response) => {
    const tx = response.data.transaction;
    tx.content.amount = 0;
    tx.content.nonce = String(tx.content.nonce);
    tx.content.timestamp = String(tx.content.timestamp);
    for (const k of ['network_fee', 'rpc_fee', 'additional_fee']) tx.content.transaction_fee[k] = Number(tx.content.transaction_fee[k]);
    for (const edit of tx.content.gcr_edits) {
      if (Object.hasOwn(edit, 'amount')) edit.amount = String(edit.amount);
      edit.txhash = tx.hash;
    }
    response.data.gas_operation = { fees: { network_fee: 2000000000, rpc_fee: 3000000000, additional_fee: 0 } };
  };
  const out = await send(w, w.request());
  assert.equal(out.success, true, JSON.stringify(out));
  const signed = w.chain.record.confirms[0];
  const projected = w.chain.record.accepted[0];
  assert.equal(demosTransactionContentMatches(signed.content, projected.content, signed.hash), true);
  assert.equal(w.chain.record.broadcastAttempts.length, 1);
});

test('unmarked/incorrect fixture identity and unsupported fee boundaries are never approved', async (t) => {
  for (const [key, value, code] of [['marker', false, 'upstream_unavailable'], ['simulated', false, 'upstream_unavailable'], ['chainIdentity', 'e'.repeat(64), 'upstream_unavailable'],
    ['networkFee', 0.5, 'unsupported'], ['rpcFee', -1, 'unsupported'], ['networkFee', Number.MAX_SAFE_INTEGER + 1, 'unsupported']]) await t.test(`${key} ${value}`, async (s) => {
    const w = await setup(s); w.chain.faults[key] = value;
    failed(await send(w, w.request()), code);
    assert.equal(w.approvals.length, 0);
    assert.equal(w.chain.record.broadcastAttempts.length, 0);
  });
});

test('unknown broadcast is sent once through retry-safe relay; shared/restored journal fences all later payloads', async (t) => {
  const w = await setup(t);
  w.chain.faults.dropAfterApply = true;
  const r = w.request();
  const out = await send(w, r);
  failed(out, 'outcome_unknown');
  assert.equal(w.chain.record.accepted.length, 1);
  assert.deepEqual(w.chain.record.broadcastAttempts, [out.data.hash], '503 upstream is converted to 500; actual SDK never retries');
  const saved = JSON.parse(JSON.stringify(w.journal.snapshot()));
  assert.equal(saved[0][1].stage, 'broadcast-started');
  failed(await send(w, r), 'outcome_unknown');
  failed(await send(w, w.request({ nonce: 2, logicalAddress: 'dacs3:agreement:another' })), 'outcome_unknown');
  const native = { content: { type: 'native' } };
  failed(await send(w, native), 'outcome_unknown');
  const mnemonic = w.session.exportMnemonicForUser();
  w.session.lock();
  const restored = shipped.createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, transactionTransport: w.transport, anchorJournal: memoryAnchorJournal(saved), approve: async () => { throw new Error('must not prompt'); } });
  await restored.importMnemonic(mnemonic);
  failed(await restored.request({ method: 'sendTransaction', params: [r] }), 'outcome_unknown');
  restored.lock();
  assert.equal(w.approvals.length, 1);
  assert.equal(w.chain.record.broadcastAttempts.length, 1);
});

test('shared atomic lane serializes separate sessions; persistence failures never broadcast', async (t) => {
  const w = await setup(t);
  const second = shipped.createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, transactionTransport: w.transport, anchorJournal: w.journal, approve: async () => true });
  await second.importMnemonic(w.session.exportMnemonicForUser());
  const request = w.request();
  const outcomes = await Promise.all([send(w, request), second.request({ method: 'sendTransaction', params: [request] })]);
  assert.equal(outcomes.filter((v) => v.success).length, 1);
  failed(outcomes.find((v) => !v.success), 'stale_plan');
  assert.equal(w.chain.record.broadcastAttempts.length, 1);
  second.lock();
  for (const journal of [{ ...memoryAnchorJournal(), put: async () => { throw new Error('disk failure'); } }, { ...memoryAnchorJournal(), put: async () => {} }]) await t.test('journal failed or did not retain', async (s) => {
    const x = await setup(s, { journal });
    assert.equal((await send(x, x.request())).success, false);
    assert.equal(x.chain.record.broadcastAttempts.length, 0);
  });
});

test('repeatable guard witnesses retain controls and catch envelope-hash and node-charge guard removal', async (t) => {
  const shippedUrl = new URL('../public/portal/embedded-wallet/sdk-provider.mjs', import.meta.url);
  const source = readFileSync(shippedUrl, 'utf8');
  const dir = mkdtempSync(join(tmpdir(), 'anchor-witness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The changed copy is a file of its own. Its relative imports name the shipped neighbours.
  const loadChanged = async (code, text) => {
    const file = join(dir, `sdk-provider-${code}.mjs`);
    writeFileSync(file, text.replace(/((?:from |import\())'(\.[^']+)'/g, (_, head, path) => `${head}'${new URL(path, shippedUrl)}'`));
    return import(pathToFileURL(file).href);
  };
  const cases = [
    { before: 'await sha256HexOfText(envelope) !== r.envelopeHash', after: 'false',
      change: (w, r) => { r.envelopeHash = op(r).metadata.envelopeHash = 'f'.repeat(64); }, code: 'invalid_params' },
    { before: '&& data.custom_charges == null\n', after: '&& true\n',
      change: (w) => { w.chain.faults.confirmation = (response) => { response.data.custom_charges = [{ amount: '1000000000' }]; }; }, code: 'confirm_rejected' },
  ];
  for (const witness of cases) await t.test(witness.code, async (s) => {
    assert.ok(source.includes(witness.before));
    const mutant = await loadChanged(witness.code, source.replace(witness.before, witness.after));
    for (const sdk of [shipped, mutant]) {
      const control = await setup(s, { sdk });
      assert.equal((await send(control, control.request())).success, true, 'accepting control retained');
      const negative = await setup(s, { sdk });
      const r = negative.request(); witness.change(negative, r);
      const out = await send(negative, r);
      if (sdk === shipped) { failed(out, witness.code); assert.equal(negative.chain.record.broadcastAttempts.length, 0); }
      else { assert.equal(out.success, true, 'wrong implementation accepts the independently prepared negative'); assert.equal(negative.chain.record.broadcastAttempts.length, 1); }
    }
  });
});

test('an issued anchor that cannot be retained exactly never broadcasts', async t => {
  const journal = memoryAnchorJournal();
  const wallet = await setup(t, { journal: { ...journal, get(lane) {
    const saved = journal.get(lane);
    return saved && { ...saved, approved: { ...saved.approved, debit: null } };
  } } });
  failed(await send(wallet, wallet.request()), 'journal_error');
  assert.equal(wallet.chain.record.broadcastAttempts.length, 0);
  assert.equal(journal.snapshot()[0][1].stage, 'broadcast-started');
});

function durableAnchor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'anchor-reopen-'));
  const path = join(dir, 'journal.db');
  let journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  return { journal, reopen() {
    const expectedJournalId = journal.journalId;
    journal.close();
    journal = openDurableWalletJournal({ path, mode: 'open', expectedJournalId });
    return journal;
  } };
}

test('a lost anchor answer or accepted write leaves a durable fence after reopening', async t => {
  for (const loseAnswer of [true, false]) {
    const disk = durableAnchor(t);
    const wallet = await setup(t, { journal: { ...disk.journal, async put(lane, value) {
      if (value.stage === 'broadcast-accepted') throw new Error('accepted write failed');
      await disk.journal.put(lane, value);
    } } });
    wallet.chain.faults.dropAfterApply = loseAnswer;
    const request = wallet.request();
    failed(await send(wallet, request), 'outcome_unknown');
    const mnemonic = wallet.session.exportMnemonicForUser();
    wallet.session.lock();
    const journal = disk.reopen();
    const restored = shipped.createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, transactionTransport: wallet.transport,
      anchorJournal: journal, approve: () => assert.fail('an issued anchor cannot be approved again') });
    t.after(() => restored.lock());
    await restored.importMnemonic(mnemonic);
    failed(await send({ session: restored }, request), 'outcome_unknown');
    assert.equal(wallet.chain.record.broadcastAttempts.length, 1);
  }
});

test('both anchor stages keep the approved debit across a journal restart', async t => {
  const disk = durableAnchor(t), stages = [];
  const wallet = await setup(t, { journal: { ...disk.journal, async put(lane, value) {
    await disk.journal.put(lane, value);
    stages.push(await disk.journal.get(lane));
  } } });
  assert.equal((await send(wallet, wallet.request())).success, true);
  assert.deepEqual(stages.map(r => r.stage), ['broadcast-started', 'broadcast-accepted']);
  const retained = await disk.reopen().get(stages[0].lane);
  assert.deepEqual(retained, stages[1]);
  assert.deepEqual(retained.approved.debit, stages[0].approved.debit);
  assert.equal(retained.approved.debit.totalOs, wallet.approvals[0].content.debit.totalOs);
  assert.equal(wallet.chain.record.broadcastAttempts.length, 1);
});
