import { localEffect } from './wallet-check.mjs';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createSdkWalletSession, DEVNET_SETTLEMENT_POLICY } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { canonicalize, contentHash, sha256Hex, createFixedPriceAgreementSigningPlan, demosSignedTransactionProofHash, demosWriteEvidenceToAnchorReceipt,
  fixedPriceAgreementSignedBytes } from '@kynesyslabs/dacs';
import { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '@kynesyslabs/dacs-client';
import { TP1_APPROVED_IDENTITY_RECORD as identity } from '@kynesyslabs/dacs/wire';
import * as recorderNamespace from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createAgreementCreateEvidenceRouter } from '../../src/portal/agreement-create-evidence.mjs';
import { canonicalWithPreserved, walletLane } from '../../src/portal/agreement-create-lane.mjs';
import { CREATE_JOURNAL_HEADER } from '../../src/portal/agreement-create-delivery.mjs';
import { fixtureIdentityBundle } from '../fixtures/listings.mjs';
import { startHarness } from './harness.mjs';
import { switchedOn, routedFetch, saveRow, tp1Node } from './switch-on-world.mjs';
import { BUYER, HOUR, testClock } from './relay-world.mjs';
import { deliveryWorld, UNREACHABLE_SELLER } from './create-delivery-world.mjs';
import { TEST_FEE_LIMIT } from './fee-limits.mjs';
import { testCreateAdmission } from './create-grant.mjs';

/** Boots the process on a scripted node, with `clock` as its time, and can restart it with purchases off. */
export async function evidenceApp(t, namespace = recorderNamespace, off = {}, clock = testClock()) {
  const node = tp1Node();
  let active = true;
  const onFetch = routedFetch(node);
  const h = await startHarness({ fetchImpl: (...args) => (!active && off.fetchImpl ? off.fetchImpl : onFetch)(...args), env: { DACS_INTENT_APPROVAL: 'on' },
    configure: config => active ? switchedOn()(config) : { ...config, ...off.config },
    appOptions: { recorderNamespace: namespace, now: clock.now } });
  t.after(() => h.close());
  const { switchOn, clientJournal: journal } = h.app.services;
  const ports = switchOn.createSwitchOnEvidencePorts({ journal });
  return { h, clock, ports, async restart(on = true) { active = on; await h.restart(); } };
}

/** Seeds a claimed delivery through the on descriptor. Returns HTTP methods and independent store reads. */
export async function claimEvidence({ h, clock, ports }, { nonce = 1, address = BUYER, request, record, issue, network = identity.network,
  jobId = request?.jobId ?? String(nonce).padStart(26, '0'),
  chainIdentity = identity.chainIdentity.replace(/^0x/, '') } = {}) {
  const { db, services: { ops } } = h.app;
  const { delivery, starts } = ports, accountId = 'buyer';
  const at = new Date(clock.now()).toISOString(), expiresAt = new Date(clock.now() + HOUR).toISOString();
  db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, at);
  db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, ?, 'ed25519', ?, ?)").run(address, accountId, at, 'linked-' + address);
  const terms = { approvalExpiresAt: expiresAt, buyer: { accountId, wallet: address }, network, protocol: { jobId } };
  const { operation, handoffToken: token } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: jobId,
    request: { jobId }, status: 'agreement_pending', terms, termsHash: contentHash(terms), expiresAt, state: { protocol: { stage: 'agreement-signing' } } });
  const { id } = operation;
  db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(expiresAt, jobId, id);
  const plan = { contentHash: sha256Hex(jobId), envelopeHash: sha256Hex(id), logicalAddress: `dacs3:agreement:${jobId}` };
  const value = request ?? { ...plan, kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, artifactKind: 'Agreement',
    owner: `did:demos:agent:${address.slice(2)}`, jobId, network, transaction: { content: { nonce, chainIdentity } } };
  saveRow(h, { operationId: id, accountId, wallet: address });
  const wallet = delivery.walletFactoryFor(id)();
  if (issue) record = await issue({ id, jobId });
  else assert.equal((await wallet.request({ method: 'sendTransaction', params: [value] }, TEST_FEE_LIMIT)).error.code, 'outcome_unknown');
  const start = starts.issue(operation, address);
  assert.ok(delivery.bindStart({ operationId: id, start }));
  const { mintRelay } = testCreateAdmission({ db, relayAccess: h.app.services.switchOn.relayAccess,
    accounts: h.app.services.accounts, delivery, signedLane: h.app.services.switchOn.signedLane,
    gates: { stopped: () => false, recoveryHeld: () => false }, now: clock.now });
  const claimed = delivery.claim({ operationId: id, start, consume() {}, mintRelay: () => mintRelay(id, start.expiresAt) });
  const capability = claimed.journalCapability;
  const lane = JSON.stringify([network, chainIdentity, address]), key = 'sr2/wallet/' + lane;
  const hash = record?.hash ?? sha256Hex('transaction-' + jobId);
  const first = record ?? { lane, stage: 'broadcast-started', nonce, hash, signedTransaction: { hash, content: 'public bytes' }, approved: { ...plan, nonce } };
  const accepted = { ...first, stage: 'broadcast-accepted' }, pending = { ...first, stage: 'sr2-readback-pending' };
  const report = { hash, nonce: first.nonce, state: 'submitted' };
  const journal = () => h.app.services.clientJournal;
  const events = () => h.app.db.prepare('SELECT kind, body FROM agreement_create_events WHERE delivery_id = ? ORDER BY seq')
    .all(claimed.delivery.id).map(row => ({ kind: row.kind, ...JSON.parse(row.body) }));
  // Each request opens its own connection. The wallet journal's disk syncs block this process, client and server alike.
  // After a block longer than the server's keep-alive time, a reused connection is already closed and fetch fails unsent.
  const send = async (route, body, header = capability, origin = h.origin, discard = false) => {
    const response = await fetch(`${origin}/portal/api/purchase/${id}/agreement-create/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close', [CREATE_JOURNAL_HEADER]: header },
      body: typeof body === 'string' || Buffer.isBuffer(body) ? body : canonicalWithPreserved({ token, ...body }, body?.record?.signedTransaction?.content) });
    if (discard) {
      // The server has committed. Discard its reply without parsing it.
      await response.body.cancel();
      return;
    }
    return { status: response.status, ...await response.json() };
  };
  return { id, address, key, jobId, lane, hash, first, accepted, pending, report, capability, token, events, send, journal,
    discardReply: (route, body) => send(route, body, capability, h.origin, true),
    get: () => send('journal', { op: 'get', lane }), put: entry => send('journal', { op: 'put', lane, record: entry }),
    result: (fields = {}) => send('result', { ...report, ...fields }), current: () => journal().get(key),
    finish: async () => journal().withWalletLock(key, () => journal().put(key,
      { ...accepted, anchorReceipt: { transactionRef: { value: hash } }, observation: 'native-read-visible' })) };
}

/** The stop guard of a process that is neither stopped nor paused, for tests whose subject is something else. */
export const openStopGuard = () => Object.freeze({ commitObservation: () => false, afterAuthorization() {} });

/** Serves the evidence router with controlled gate, journal or recorder timing. `options.stopGuard` replaces the open guard. */
export async function mountEvidence(t, options) {
  const app = express();
  app.use(createAgreementCreateEvidenceRouter({ stopGuard: openStopGuard(), ...options }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

// Stop the child at a real journal write while it still holds the lock.
if (process.send) process.once('message', async ({ dir, path, point, id, body, capability, token }) => {
  const w = deliveryWorld({ path, seed: false });
  const journal = openDurableWalletJournal({ path: join(dir, 'wallet-journal.sqlite'), mode: 'open' });
  const stop = () => { process.send('locked'); return new Promise(() => {}); };
  const interrupted = { ...journal, put: stop, async appendUnderLock(...args) {
    if (point === 'after') await journal.appendUnderLock(...args);
    return stop();
  } };
  const recorder = recorderNamespace.createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal: interrupted });
  const origin = await mountEvidence({ after() {} }, { delivery: w.delivery, accounts: w.accounts, journal: interrupted, recorder, readPurchase: operationId => ({ ...w.load(operationId), kind: 'purchase' }) });
  const route = point === 'projection' ? 'journal' : 'result';
  const response = await fetch(`${origin}/portal/api/purchase/${id}/agreement-create/${route}`, {
    method: 'POST', headers: { [CREATE_JOURNAL_HEADER]: capability }, body: canonicalize({ token, ...body }) });
  throw new Error(await response.text());
});

const size = value => Buffer.byteLength(canonicalize(value));
const digest = value => sha256Hex(canonicalize(value));
const max = Number.MAX_SAFE_INTEGER;
const os = value => String(BigInt(value) * 1_000_000_000n);
export function party(role) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const hex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { role, address: '0x' + hex, primaryClaim: 'did:demos:agent:' + hex, signBytes: text => sign(null, Buffer.from(text), privateKey) };
}

// The bridge validates the full payee-bound document, including the two
// contributions. Size the signed draft before either party signs it.
export function signedAgreement(buyer, seller, jobId, target, escape) {
  const parties = [buyer, seller];
  const deliverable = { deliverableType: 'storage-program', hash: 'd'.repeat(64), schemaUrl: 'https://schema.invalid/' };
  const draft = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId,
    listingRef: { listingId: 'offline', version: 1, contentHash: 'c'.repeat(64) }, generatedAt: 1700000000000,
    parties: parties.map(({ role, primaryClaim }) => ({ role, primaryClaim, bundleHash: 'e'.repeat(64),
      vetRecordRef: { anchor: { kind: 'https', locator: 'https://example.invalid/vet' }, contentHash: 'f'.repeat(64) } })),
    terms: { deliverable, deadline: 1700000060000, price: { currency: 'DEM', amount: '1' },
      rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.address, phaseIndex: 2, railId: 'demos-native:DEM' }] } };
  const signatures = parties.map(({ primaryClaim }) => ({ party: primaryClaim, algorithm: 'ed25519', value: 'x'.repeat(86) }));
  const artifact = { ...draft, signatures };
  const room = target - size(artifact);
  deliverable.schemaUrl += escape.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
  const message = 'dacs-payee-bound-agreement:v1:' + digest(draft);
  for (const [i, signer] of parties.entries()) signatures[i].value = signer.signBytes(message).toString('base64url');
  assert.equal(size(artifact), target);
  return artifact;
}

/**
 * Stores a purchase of `wallet` at agreement-signing with a planned Agreement, through the app's operation store. The seller
 * session's capability and delegation are fixture values, which only a seller checks. The saved approval names that delegation,
 * as the client saves it at the wallet step. Returns the purchase id and the message to sign.
 */
export function seedPlannedAgreement({ db, ops, clock }, held, { wallet, jobId, sellerTransport }) {
  const seller = party('seller'), now = clock.now(), expiresAt = now + HOUR, accountId = 'acct-relay';
  const { signatures, ...draft } = signedAgreement({ ...wallet, role: 'buyer', primaryClaim: wallet.claim }, seller, jobId, 2048, '"');
  assert.equal(signatures.length, 2);
  const plan = createFixedPriceAgreementSigningPlan(draft), agreementMessage = Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString();
  const { listingRef: listingPin } = draft, listing = { seller: { publicEndpoint: UNREACHABLE_SELLER } };
  const approvalExpiresAt = new Date(expiresAt).toISOString();
  const terms = { approvalExpiresAt, buyer: { accountId, wallet: wallet.address }, seller: { claim: seller.primaryClaim, payee: seller.address }, network: held.transport.pins.network,
    listing: listingPin, protocol: { jobId, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', sellerAgent: new URL(UNREACHABLE_SELLER).origin,
      sellerTransport: sellerTransport.declaration, transportBinding: held.transport.transportBinding } };
  const protocol = { stage: 'agreement-signing', listing, buyerBundle: fixtureIdentityBundle(wallet, now),
    planned: { draft, plan, agreementMessage, anchorAddress: 'dacs3:agreement:' + jobId, anchorMessage: null },
    sessionCommandCapability: { token: 'TEST-capability', scope: {}, generation: 1, expiresAt }, sessionDelegation: { payload: { expiresAt }, signature: 'TEST-delegation' },
    sessionBegin: { scope: { jobId, buyer: wallet.claim, seller: seller.primaryClaim, listingPin, contextScopeHash: 'c'.repeat(64), agreementHash: null, expiresAt } } };
  const { operation: { id } } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: jobId, request: { jobId }, status: 'agreement_pending',
    terms, termsHash: 'terms', expiresAt: approvalExpiresAt, state: { protocol } });
  protocol.sessionBegin.approvalSnapshot = { purchaseId: id, buyer: wallet.claim, bindingDigest: digest(held.admission.binding), signedRev: digest(protocol.sessionDelegation),
    originalDeadline: expiresAt, currentDeadline: expiresAt, expiresAt, approved: null };
  db.prepare('UPDATE operations SET handoff_expires_at = expires_at, job_id = ?, state = ? WHERE id = ?').run(jobId, JSON.stringify({ protocol }), id);
  return { id, agreementMessage, read: () => ops.get(accountId, id), history: () => ops.history(id).map(event => event.type) };
}

// The handoff accepts only Agreement. The wallet checks two parties and two
// Ed25519 signatures, the fixed-price rail and payout, a 26-byte job id,
// the derived logical and storage addresses, and a 24 KiB artifact. A quote
// or backslash costs two bytes and escapes twice more in each string copy.
// Put the free bytes into the shortest extension first, then into a TEST
// publication label up to the delivery's 64 KiB cap (wallet cap 96 KiB).
function envelope(buyer, jobId, alternate) {
  const seller = party('seller'), parties = [buyer, seller];
  const scope = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId,
    parties: parties.map(({ role, primaryClaim }) => ({ role, primaryClaim })),
    terms: { price: { currency: 'DEM' }, rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.address, phaseIndex: 2, railId: 'demos-native:DEM' }] } };
  const signatures = parties.map(({ primaryClaim }) => ({ party: primaryClaim, algorithm: 'ed25519', value: 'x'.repeat(86) }));
  const key = alternate ? 'schemaUrl' : '';
  scope[key] = alternate ? 'https://schema.invalid/é/' : '';
  const remaining = 24576 - size({ ...scope, signatures });
  scope[key] += (alternate ? '\\' : '"').repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
  const contentHash = digest(scope);
  parties.forEach(({ signBytes }, i) => { signatures[i].value = signBytes('dacs-payee-bound-agreement:v1:' + contentHash).toString('base64url'); });
  const artifact = { ...scope, signatures };
  assert.equal(size(artifact), 24576);
  return { artifact, contentHash, envelopeHash: digest(artifact) };
}

function requestFor(buyer, alternate) {
  const { network, chainIdentity, pinVersion } = identity;
  const jobId = '1'.repeat(26), logicalAddress = 'dacs3:agreement:' + jobId;
  const { artifact, contentHash, envelopeHash } = envelope(buyer, jobId, alternate);
  const nonce = alternate ? max : 1, timestamp = nonce, from = buyer.address;
  const programName = logicalAddress.replaceAll(':', '%3A');
  const to = 'stor-' + sha256Hex(`${from}:${programName}:${nonce}:`).slice(0, 40);
  const endpoint = 'https://a/', transportAuthority = 'a', bindingVersion = 'dacs-demos-network-binding/v1';
  const settlementPublication = { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence',
    phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-' };
  const networkBinding = { source: 'devnet-agreement-transport/v1', bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority,
    bindingId: sha256Hex(JSON.stringify([bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority])),
    ...(!alternate ? { settlementPublication } : {}) };
  const metadata = { logicalAddress, contentHash, envelopeHash, artifactKind: 'Agreement', networkBinding };
  const op = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName, encoding: 'json', data: artifact,
    metadata, acl: { mode: 'public' }, salt: '', storageLocation: 'onchain' };
  const content = { type: 'storageProgram', from, to, amount: 0, nonce, timestamp, network, chainIdentity, data: ['storageProgram', op],
    ...(alternate ? { from_ed25519_address: from } : {}), transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } };
  const request = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, network, owner: buyer.primaryClaim,
    artifactKind: 'Agreement', jobId, logicalAddress, contentHash, envelopeHash, transaction: { content, signature: null, hash: '', status: '', blockNumber: null } };
  if (!alternate) {
    const room = 65536 - size(request);
    settlementPublication.authority += '"'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
    assert.equal(size(request), 65536);
  }
  return request;
}

// A node double signs the wallet's planned transaction with the four SDK edits.
// `orderContent` is an optional test-only sorter (defaults to identity; callers like wideSignedEnvelope sort tx.content before signing).
// The two fees are safe whole-DEM integers. Their OS values are 25
// digits, their sum uses 26, gas and three storage chunks each use 10, and additional fee uses 1.
// `feeOs` replaces both fees in the signed content. With a `chainId` its signatureDomain fork is active, and it signs in that form.
export function signingNode(buyer, nonce, referenceBlock = max, orderContent = value => value, feeOs = os(max), chainId = undefined) {
  const active = chainId !== undefined;
  return class {
    connectWallet() {}
    getAddress() { return buyer.address; }
    connect(url) { this.rpc_url = url; }
    getNetworkInfo() { return { forks: { osDenomination: { activated: true, activationHeight: 0 }, signatureDomain: { activated: active } }, ...(active && { chainId }) }; }
    nodeCall(method) {
      if (method === 'getAddressNonce') return nonce - 1;
      if (method === 'getNetworkParameters') return { networkFee: max, rpcFee: max };
      return this.getNetworkInfo();
    }
    signMessage(text) { return { type: 'ed25519', data: '0x' + buyer.signBytes(text).toString('hex') }; }
    async sign(tx) {
      await this.getNetworkInfo();
      const c = tx.content, variables = c.data[1], sender = c.from;
      const edit = (type, operation, amount) => ({ type, operation, amount, account: sender, isRollback: false, txhash: '' });
      c.reference_block = referenceBlock; c.from_ed25519_address = sender; c.amount = '0';
      c.transaction_fee = { network_fee: feeOs, rpc_fee: feeOs, additional_fee: '0', rpc_address: null };
      c.gcr_edits = [edit('balance', 'remove', os(3)), { type: 'storageProgram', target: c.to, isRollback: false, txhash: '',
        context: { operation: variables.operation, sender, data: { variables, metadata: variables.metadata } } },
      edit('balance', 'remove', os(1)), edit('nonce', 'add', 1)];
      tx.content = orderContent(c);
      tx.hash = sha256Hex(JSON.stringify(tx.content)); tx.signature = this.signMessage(active ? `demos-tx:v1:${chainId}:${tx.hash}` : tx.hash);
      return tx;
    }
    confirm(transaction) { return { result: 200, response: { data: { transaction, valid: true } } }; }
  };
}

/** The signature form that the page saves with a record when the node reports its signatureDomain fork as inactive, as `signingNode` does. */
export const BARE_HASH_FORM = Object.freeze({ activated: false, chainId: null });

/** Test helper: signs a claimed CREATE request with `feeOs` for each fee, sorting `signed.content` canonically before hashing and signing. */
export async function signedCreateRecord(buyer, request, feeOs) {
  const { network, transaction } = request, { nonce } = transaction.content;
  const node = new (signingNode(buyer, nonce, 7, undefined, feeOs))(), signed = await node.sign(structuredClone(transaction));
  // Test helper sorts signed.content before hashing/signing; real unsorted Demos.sign() coverage is in agreement-create-signed-form.test.mjs.
  signed.content = JSON.parse(canonicalize(signed.content));
  signed.hash = sha256Hex(JSON.stringify(signed.content));
  signed.signature = node.signMessage(signed.hash);
  const lane = walletLane({ network, chainIdentity: signed.content.chainIdentity, address: buyer.address });
  return { lane, stage: 'broadcast-started', hash: signed.hash, nonce, signatureDomain: BARE_HASH_FORM, signedTransaction: signed, approved: { ...request, nonce } };
}

/** The buyer's signed headers for one request to the held transport at the time `at`. The transport takes each set once. */
export function rpcHeaders(buyer, at) {
  const identity = 'ed25519:' + buyer.address, timestamp = String(at);
  return { identity, timestamp, signature: '0x' + buyer.signBytes(sha256Hex(identity + ':' + timestamp)).toString('hex') };
}

/** Sends a signed transaction through the held transport with the wallet's own calls, so the transport retains its issued record itself. Releases its lease at the end, also after a refusal, as the wallet does. */
export async function issueCreate(transport, buyer, signed, clock, leaseId) {
  const { address } = buyer;
  let at = clock.now();
  const headers = () => rpcHeaders(buyer, at++);
  const execute = (extra, data) => transport.rpc({ method: 'execute', params: [{ extra, data }] }, headers());
  if (leaseId === undefined) {
    const { binding } = await transport.walletBinding({ phase: 'bind', address }, headers());
    ({ leaseId } = await transport.walletBinding({ phase: 'signature', address, binding }, headers()));
  }
  try {
    const confirmation = await execute('confirmTx', signed);
    await transport.walletBinding({ phase: 'broadcast', address, leaseId, hash: signed.hash });
    return await execute('broadcastTx', confirmation);
  } finally { await transport.walletBinding({ phase: 'release', address, leaseId }); }
}

/** Captures a real wallet plan before egress, including the six approval amounts and the longest form that a record names for its signature. */
export async function largeAgreement(alternate) {
  const buyer = party('buyer'), request = requestFor(buyer, alternate);
  const record = await walletRecord(buyer, request, signingNode(buyer, request.transaction.content.nonce, max, undefined, undefined, max));
  record.approved.debit = { storageFeeOs: record.approved.storageFeeOs, gasOs: os(1), networkFeeOs: os(max), rpcFeeOs: os(max),
    additionalFeeOs: '0', totalOs: os(2n * BigInt(max) + 4n) };
  assert.deepEqual(Object.values(record.approved.debit).map(v => v.length), [10, 10, 25, 25, 1, 26]);
  const wallet = { address: buyer.address, claim: buyer.primaryClaim, signBytes: buyer.signBytes,
    signHex: message => '0x' + buyer.signBytes(message).toString('hex') };
  return { request, record, address: buyer.address, wallet };
}

// Keep the original maximal request's authority field and sign a document
// just below the artifact limit. The signed transaction repeats the payload.
// Test helper sorts `tx.content` canonically via `signingNode`'s `orderContent` before hashing and signing.
export async function wideSignedEnvelope() {
  const buyer = party('buyer'), request = requestFor(buyer, false);
  const artifact = signedAgreement(buyer, party('seller'), request.jobId, 24575, '"');
  const { signatures, ...draft } = artifact;
  assert.equal(signatures.length, 2);
  const op = request.transaction.content.data[1];
  op.data = artifact;
  op.metadata.contentHash = request.contentHash = digest(draft);
  op.metadata.envelopeHash = request.envelopeHash = digest(artifact);
  const record = await walletRecord(buyer, request, signingNode(buyer, 1, max, content => JSON.parse(canonicalize(content))));
  return { request, record, address: buyer.address };
}

async function walletRecord(buyer, request, DemosCtor) {
  const { data } = request.transaction.content, { networkBinding } = data[1].metadata;
  const origin = 'https://portal.invalid', saved = globalThis.fetch, location = globalThis.location;
  let record;
  try {
    globalThis.location = { origin };
    const { chainIdentity, bindingId, network, bindingVersion, settlementPublication } = networkBinding;
    globalThis.fetch = async () => Response.json({ binding: { chainIdentity, bindingId, network, bindingVersion } });
    const session = createSdkWalletSession({ DemosCtor, validateMnemonic: () => true, approve: () => true,
      transactionTransport: { network, profile: request.profile, transportBinding: networkBinding, ...(settlementPublication ? { settlementPublication } : {}),
        rpcUrl: origin + '/portal/api/devnet-native-wallet-rpc', bindingUrl: origin + '/portal/api/devnet-native-wallet-binding' },
      anchorJournal: { withWalletLock: (_, run) => run(), get: () => undefined, put: (_, issued) => { record = issued; } } });
    await session.importMnemonic('fixture');
    const effect = request.kind === DEVNET_AGREEMENT_KIND
      ? localEffect(request.jobId, 'agreementCreate', () => session.getPublicAccount()?.address === buyer.address) : undefined;
    const result = await session.request({ method: 'sendTransaction', params: [request], effect });
    assert.ok(record, JSON.stringify(result));
    assert.equal(record.stage, 'broadcast-started');
    return record;
  } finally {
    globalThis.fetch = saved;
    if (location === undefined) delete globalThis.location; else globalThis.location = location;
  }
}

/** Adds the core portable receipt and the client's native observation at maximal integer widths. */
export function finishedRecord(record) {
  const { hash, nonce, signedTransaction, approved: { owner: writer, logicalAddress, contentHash } } = record;
  const { from, to, data, chainIdentity } = signedTransaction.content;
  const evidence = { evidenceVersion: '1', chainIdentity, writer: from, logicalName: logicalAddress, nativeAddress: to,
    operation: 'create', nonce, transactionRef: hash, signedTransaction: canonicalize(signedTransaction),
    signedTransactionHash: demosSignedTransactionProofHash(signedTransaction), blockNumber: max, blockHash: 'b'.repeat(64),
    blockTimestamp: Math.floor(max / 1000) * 1000, finalityProof: '{}', finalityProofHash: sha256Hex('{}'),
    nativeRead: { owner: from, programName: data[1].programName, valueHash: digest(data[1].data), metadataHash: digest(data[1].metadata), observedAt: max } };
  const anchorReceipt = demosWriteEvidenceToAnchorReceipt({ logicalAddress, contentHash, writer, evidence });
  return { ...record, stage: 'broadcast-accepted', anchorReceipt, observation: 'native-read-visible' };
}

/** Claims a retained request without invoking a signer. Fails if the delivery was not queued. */
export async function seedNeverSigned(world, { planned = 7, chainIdentity = 'c1'.repeat(32), network = 'testnet' } = {}) {
  const wallet = world.wallet.address, operationId = world.operationId ?? 'purchase';
  const request = { ...world.request, network, transaction: { content: { chainIdentity, nonce: planned, to: 'stor-' + 'a'.repeat(40) } } };
  const handoff = world.delivery.walletFactoryFor(operationId)();
  assert.equal((await handoff.request({ method: 'sendTransaction', params: [request] }, TEST_FEE_LIMIT)).error.code, 'outcome_unknown');
  const start = world.starts.issue(world.load(operationId), wallet);
  assert.ok(world.delivery.bindStart({ operationId, start }));
  const { mintRelay } = testCreateAdmission({ ...world, now: world.clock.now });
  const claim = world.delivery.claim({ operationId, start, consume() {}, mintRelay: () => mintRelay(operationId, start.expiresAt) });
  return { token: 'purchase', capability: claim.journalCapability, wallet, lane: walletLane({ network, chainIdentity, address: wallet }),
    planned, deliveryId: claim.delivery.id };
}

/** Returns a queued proof reader. Each call consumes one value, promise or error. */
export function retireSpy(answers) {
  const calls = [];
  return Object.assign(async operationId => {
    calls.push(operationId);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  }, { calls });
}

/** Returns a local fetch double with mutable node replies and a log of RPC arguments. */
export function retirementNodeDouble({ identity, nonce }) {
  const fetchImpl = async (_, init) => {
    const { method, params: [{ message, data }] } = JSON.parse(init.body);
    assert.equal(method, 'nodeCall');
    fetchImpl.calls.push({ message, data });
    if (fetchImpl.throws) throw new TypeError('node refused');
    const body = fetchImpl.status500 ? { result: 500 }
      : message === 'getBlockByNumber' && data.blockNumber === 0 ? { result: 200, response: { number: 0, hash: fetchImpl.identity } }
        : message === 'getAddressNonce' ? { result: 200, response: fetchImpl.nonce } : { result: 404 };
    const headers = { 'content-type': 'application/json' };
    if (fetchImpl.simulated) headers['x-dacs-simulation'] = 'fixture';
    return new Response(JSON.stringify(body), { status: 200, headers });
  };
  return Object.assign(fetchImpl, { calls: [], identity, nonce });
}
