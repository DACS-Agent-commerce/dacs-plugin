// The signed relay's test world: one buyer's purchase (deliveryWorld), the signed relay admission, the installed client's keyless
// signed relay over a node double, and the native router with both signed options. The buyer wallet signs its own transactions
// and RPC authentication; the server holds no key. A test whose signed phases must pass the purchase hold lifts it first.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import * as clientNamespace from '@kynesyslabs/dacs-client';
import { createKeylessAgreementTransport, createNodeTransportOwner, keylessAgreementProfile } from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createWalletRpcRouter } from '../../src/portal/wallet-rpc.mjs';
import { createPortalRouter } from '../../src/portal/routes.mjs';
import { createAgreementCreateRouter } from '../../src/portal/agreement-create-routes.mjs';
import { CREATE_JOURNAL_HEADER } from '../../src/portal/agreement-create-delivery.mjs';
import { createStopFileCheckSync } from '../../src/stop-file.mjs';
import { transaction } from '../../src/store/database.mjs';
import { RELAY_ACCESS_HEADER, RELAY_PHASES, RelayAccessError } from '../../src/wallet/relay-access.mjs';
import { createSignedLaneReader, createSignedRelayAdmission } from '../../src/wallet/signed-relay-admission.mjs';
import { deliveryWorld } from './create-delivery-world.mjs';
import { nodeTook } from './node-broadcast-answer.mjs';
import { BINDING_PATH, HOUR, OTHER_WALLET as PAYEE, PUBLIC_ORIGIN, RPC_PATH, START, recordingLogger, testClock } from './relay-world.mjs';

// The client's payload digest a signature request names; the package does not export it.
const { nativePayloadDigest } = await import(new URL('../../node_modules/@kynesyslabs/dacs-client/src/wallet/payload-helpers.mjs', import.meta.url));
const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity, NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;
const JOB = '01M5YKPJG0248H248H248H248H', AMOUNT_OS = '25000000000', CEILING = clientNamespace.PAID_WRITE_FEE_CEILING_OS;
export const fee = (network = '1000000000') => ({ network_fee: network, rpc_fee: '0', additional_fee: '0', rpc_address: null });
export const confirm = tx => ({ method: 'execute', params: [{ extra: 'confirmTx', data: tx }] });
export const broadcast = confirmation => ({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] });
const ok = response => Response.json({ result: 200, response, require_reply: false, extra: null });
const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
const zeroFee = { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null };

// A node double answering the relay's reads and recording each confirm and broadcast; `mode` drops an answer after the
// send, a set `during(name)` runs before each answer, and a set `answer(tx)` may answer a broadcast in place of the acceptance.
export function signedNode() {
  const node = { calls: [], confirms: [], broadcasts: [], applied: new Map(), nonce: 0, mode: 'accept' };
  node.fetch = async (url, init) => {
    if (init.body === undefined) {
      // The storage program an applied CREATE made, read back after its inclusion.
      const address = new URL(url).pathname.split('/storage-program/')[1];
      const created = [...node.applied.values()].find(tx => tx.content.to === address && tx.content.type === 'storageProgram');
      if (!created) return Response.json({}, { status: 404 });
      const operation = created.content.data[1];
      return Response.json({ success: true, data: operation.data, owner: created.content.from, programName: operation.programName, storageAddress: address, metadata: operation.metadata });
    }
    const call = JSON.parse(init.body).params[0], { message, data } = call;
    node.calls.push(message ?? call.extra); await node.during?.(message ?? call.extra);
    if (message === 'getBlockByNumber') return ok(data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: CHAIN, content: {} }
      : { number: data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: CHAIN, timestamp: Math.floor(START / 1000), ordered_transactions: [...node.applied.keys()] } });
    if (message === 'getAddressNonce') return ok(node.nonce);
    if (message === 'getNetworkParameters') return ok({ networkFee: 1, rpcFee: 0, additionalFee: 0 });
    if (message === 'getNetworkInfo') return ok({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1 });
    if (message === 'getTransactionStatus') return ok(node.applied.has(data.hash) ? { state: 'included', blockNumber: 1 } : { state: 'unknown' });
    if (message === 'getTxByHash') return node.applied.has(data.hash) ? ok({ ...node.applied.get(data.hash), status: 'confirmed', blockNumber: 1 }) : Response.json({ result: 400, response: 'error' });
    assert.ok(['confirmTx', 'broadcastTx'].includes(call.extra), `unscripted node request ${message ?? call.extra}`);
    if (call.extra === 'confirmTx') {
      node.confirms.push(call.data);
      if (node.mode === 'drop-confirm') throw new Error('the confirmation answer was lost');
      return ok({ data: { valid: true, message: 'accepted', gas_operation: null, transaction: call.data } });
    }
    const tx = call.data.response.data.transaction;
    node.broadcasts.push(tx); node.applied.set(tx.hash, tx); node.nonce = tx.content.nonce;
    if (node.mode === 'drop-broadcast') throw new Error('the broadcast answer was lost');
    return Response.json(node.answer?.(tx) ?? nodeTook(tx));
  };
  return node;
}

/**
 * The buyer's requests to `origin()`: `post(path, body, { capability, headers, origin })` with fresh wallet authentication from
 * `header(address, at)`, each kept in `sent`, and `signTx(content)`, the content signed by the buyer's own wallet.
 */
export function buyerRequests({ wallet, clock, origin: target, publicOrigin, sent = [] }) {
  let tick = 0;
  function header(address = wallet().address, at = clock.now() + ++tick) {
    const identity = 'ed25519:' + address, timestamp = String(at);
    const headers = { identity, timestamp, signature: wallet().signHex(sha256Hex(identity + ':' + timestamp)).slice(2) };
    sent.push(headers);
    return headers;
  }
  async function post(path, body, { capability, headers = header(), origin = publicOrigin } = {}) {
    const response = await fetch(target() + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(origin && { origin }), ...(capability && { [RELAY_ACCESS_HEADER]: capability }), ...headers } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  const signTx = content => ({ content, signature: { type: 'ed25519', data: wallet().signHex(sha256Hex(JSON.stringify(content))).slice(2) },
    hash: sha256Hex(JSON.stringify(content)), status: '', blockNumber: null });
  return { header, post, signTx };
}

/** Opens the world for a new buyer wallet or the given one, its router without signed options if `signed` is false; `restart()` reopens it all over the same files. `post(path,
 * body, { capability, headers, origin })` calls the router with fresh wallet authentication from `header(address, at)`; `state` holds the stop flag, how often the router
 * `asked` for it, the verdict and `account`, the account each request is signed in as. With `stopFile` the stop is the stop file in `dir` in place of that flag.
 * `journalLimits` are the limits its wallet journal is opened with, and `journalOf` replaces what gives the admission that journal. */
export async function signedWorld(t, { signed = true, wallet, stopFile = false, journalLimits = {}, journalOf } = {}) {
  // The relay checks RPC authentication against the wall clock, so the test clock starts there and moves only by hand.
  const dir = mkdtempSync(join(tmpdir(), 'signed-relay-')), clock = testClock(Date.now()), node = signedNode(), logger = recordingLogger();
  const state = { stopped: false, asked: 0, verdict: null, account: 'acct-relay', opened: [], headers: [] };
  const stopped = stopFile ? createStopFileCheckSync({ dataDir: dir, logger }) : () => state.stopped;
  let w;
  const closeAll = async () => { for (const close of state.opened.splice(0).reverse()) await close(); };
  t.after(async () => { await closeAll(); rmSync(dir, { recursive: true, force: true }); });
  let purchaseLink;
  async function open(seed) {
    await closeAll();
    let signedLane;
    const delivery = deliveryWorld({ path: join(dir, 'app.sqlite'), clock, seed, signedLane: input => signedLane(input), ...(wallet && { wallet }) });
    signedLane = createSignedLaneReader({ db: delivery.db, now: clock.now }); wallet = delivery.wallet;
    const until = new Date(clock.now() + HOUR).toISOString();
    if (seed) delivery.db.prepare("UPDATE operations SET handoff_expires_at=?, expires_at=? WHERE id='purchase'").run(until, until);
    const owner = createNodeTransportOwner({ endpoint: 'https://node.test/', transportAuthority: 'signed-relay-test', fetchImpl: node.fetch }), local = owner.currentLocal();
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local,
      readAuthority: async () => ({ local, chainIdentity: CHAIN, provenance: 'signed-relay-test', sessionId: null, participants: [] }) });
    const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: seed ? 'create' : 'open', ...journalLimits }), admitted = { binding, currentLocal: owner.currentLocal };
    const { nativeTransport } = await clientNamespace.createKeylessSignedRelayTransport({ admission: admitted, owner, journal, stopped, feeCeilingOs: CEILING });
    const bound = () => {
      try { if (owner.currentLocal() === local) return { current: true, binding }; } catch { /* The connection has closed. */ }
      return { current: false, code: 'tp1_local_binding_changed' };
    };
    const link = delivery.db.prepare('SELECT link_challenge_id FROM wallets WHERE address = ?');
    delivery.accounts.walletLinkGeneration = address => link.get(address)?.link_challenge_id ?? null;
    if (seed) purchaseLink = delivery.accounts.walletLinkGeneration(wallet.address);
    delivery.gates.linkCurrent = id => {
      const order = delivery.load(id);
      return Boolean(purchaseLink && order?.terms.buyer.wallet === wallet.address
        && delivery.accounts.walletOwner(wallet.address) === order.accountId
        && delivery.accounts.walletLinkGeneration(wallet.address) === purchaseLink);
    };
    const admission = createSignedRelayAdmission({ db: delivery.db, relayAccess: delivery.relayAccess, accounts: delivery.accounts, delivery: delivery.delivery,
      signedLane, registeredNativeTransport: nativeTransport, currentBinding: () => state.verdict ?? bound(), stopped, clientNamespace, feeCeilingOs: CEILING, journalOf: journalOf ?? (() => journal), now: clock.now });
    // Passive readback only, checked as the mounted resolver does: the retained association before the read and after it.
    async function nativeTransportFor({ operationId, wallet: address }, request) {
      if (request.phase !== 'readback') throw new RelayAccessError();
      const view = await createKeylessAgreementTransport({ admission: admitted, owner, journal, walletAddress: address });
      Object.assign(request, { check: () => request.admit(), close: () => view.close(), async verify() {
        if (await delivery.delivery.hasReadbackHash({ operationId, wallet: address, hash: request.hash }) !== true) throw new RelayAccessError();
      } });
      await request.verify();
      return view;
    }
    const server = http.createServer(express().use(createWalletRpcRouter({ config: { publicOrigin: PUBLIC_ORIGIN }, logger, relayAccess: delivery.relayAccess,
      requestAccount: async () => state.account, operations: delivery.ops, accounts: delivery.accounts, nativeProfile: {}, nativeTransportFor, signedAdmission: signed ? admission : null, signedTransport: signed ? nativeTransport : null,
      stoppedNow: () => { state.asked += 1; return stopped(); } })));
    server.keepAliveTimeout = 0;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    state.opened.push(() => owner.close(), () => delivery.close(), () => journal.close(), () => nativeTransport.close(),
      () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    w = Object.assign(delivery, { owner, binding, journal, nativeTransport, admission, origin: `http://127.0.0.1:${server.address().port}`,
      transportBinding: keylessAgreementProfile({ binding, publicOrigin: 'https://plugin.test' }).transportBinding });
  }
  await open(true);
  return { dir, get w() { return w; }, get wallet() { return wallet; }, clock, node, logger, state, restart: () => open(false),
    ...buyerRequests({ wallet: () => wallet, clock, origin: () => w.origin, publicOrigin: PUBLIC_ORIGIN, sent: state.headers }) };
}

/** Saves the payment handoff the admission compares against: terms, approval, the unsigned transfer at `nonce` and the client's handoff event. */
export function approvePayment(w, { nonce = 2 } = {}) {
  const address = w.wallet.address, at = new Date(START).toISOString(), terms = { ...w.load().terms, network: NETWORK, seller: { payee: PAYEE }, price: { amountOs: AMOUNT_OS } };
  const payload = JSON.stringify({ content: paymentContent(address, { nonce, unsigned: true }), signature: null, hash: '', status: '', blockNumber: null });
  const handoffEnd = Date.parse(w.db.prepare("SELECT handoff_expires_at FROM operations WHERE id='purchase'").get().handoff_expires_at);
  const state = { protocol: { ...w.load().state?.protocol, sessionCommandCapability: { expiresAt: handoffEnd } } };
  w.db.prepare("UPDATE operations SET status='payment_handoff', terms=?, state=? WHERE id='purchase'").run(canonicalize(terms), JSON.stringify(state));
  w.db.prepare("INSERT INTO challenges VALUES ('approve','nonce','approve',null,'{}','approval',?,?,null,null)").run(at, new Date(START + 600000).toISOString());
  w.db.prepare("INSERT INTO approvals VALUES ('approval','purchase','approve',?,'terms','fixture',?)").run(address, at);
  w.db.prepare(`INSERT INTO write_coordinates (operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,amount_os,payload,payload_hash,saved_at)
    VALUES ('purchase','dem-transfer',?,?,?,?,?,?,?,?,?)`).run(NETWORK, address, nonce - 1, nonce, PAYEE, AMOUNT_OS, payload, sha256Hex(canonicalize(JSON.parse(payload))), at);
  w.db.prepare(`INSERT INTO operation_events (operation_id, seq, at, type, data) SELECT 'purchase', COALESCE(MAX(seq), 0) + 1, ?, 'payment_handoff', ?
    FROM operation_events WHERE operation_id = 'purchase'`).run(at, JSON.stringify({ nonceFence: nonce - 1, expectedNonce: nonce, payloadHash: sha256Hex(canonicalize(JSON.parse(payload))) }));
}

/** A second capability with a pay grant of the same payment, as another writer of the store could save them. The admission grants a payment once. */
export function secondGrant({ db, relayAccess }, operationId = 'purchase') {
  return transaction(db, () => {
    const relay = relayAccess.mint({ operationId, phases: RELAY_PHASES }), kept = 'operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at';
    assert.equal(db.prepare(`INSERT INTO signed_relay_grants (capability_hash, ${kept}) SELECT ?, ${kept} FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'`)
      .run(relay.capabilityHash, operationId).changes, 1);
    return relay;
  });
}

/** The content of a native payment of AMOUNT_OS to PAYEE: the `unsigned` payload with zero fees, else the signed content with `fees` and its edits,
 * its members in the order the wallet SDK signs them: the reference block comes last. */
export function paymentContent(address, { nonce = 2, fees = fee(), unsigned = false } = {}) {
  const content = { type: 'native', from: address, to: PAYEE, amount: AMOUNT_OS, data: ['native', { nativeOperation: 'send', args: [PAYEE, AMOUNT_OS] }],
    nonce, timestamp: START, transaction_fee: unsigned ? zeroFee : fees };
  return unsigned ? content : { ...content, from_ed25519_address: address, gcr_edits: [edit('balance', 'remove', address, AMOUNT_OS), edit('balance', 'add', PAYEE, AMOUNT_OS),
    edit('balance', 'remove', address, '1000000000'), edit('nonce', 'add', address, 1)], reference_block: 41 };
}

/** The retained Agreement CREATE request of a job at `nonce` and its signed content. */
export function createRequest({ w, wallet: { address } }, { jobId = JOB, nonce = 1 } = {}) {
  const logicalAddress = 'dacs3:agreement:' + jobId, programName = logicalAddress.replace(/:/g, '%3A');
  const to = clientNamespace.deriveStorageAddress(address, programName, nonce, ''), contentHash = sha256Hex('agreement-1');
  const operation = { operation: 'CREATE_STORAGE_PROGRAM', programName, storageAddress: to, salt: '', encoding: 'json', storageLocation: 'onchain', acl: { mode: 'public' },
    data: { jobId, terms: { price: { currency: 'DEM', amount: '1' } } }, metadata: { logicalAddress, contentHash, envelopeHash: contentHash, artifactKind: 'Agreement', networkBinding: w.transportBinding } };
  const retained = { type: 'storageProgram', from: address, to, amount: 0, data: ['storageProgram', operation], nonce, timestamp: START, transaction_fee: zeroFee, network: NETWORK, chainIdentity: CHAIN };
  const request = { kind: clientNamespace.DEVNET_AGREEMENT_KIND, profile: clientNamespace.DEVNET_AGREEMENT_PROFILE, network: NETWORK, owner: `did:demos:agent:${address.slice(2)}`,
    artifactKind: 'Agreement', jobId, logicalAddress, contentHash, envelopeHash: contentHash, transaction: { content: retained, signature: null, hash: '', status: '', blockNumber: null } };
  const storage = { type: 'storageProgram', target: to, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: address, data: { variables: operation, metadata: operation.metadata } } };
  return { request, content: { ...retained, transaction_fee: fee(), reference_block: 41, from_ed25519_address: address,
    gcr_edits: [edit('balance', 'remove', address, 1), storage, edit('balance', 'remove', address, 1), edit('nonce', 'add', address, 1)] } };
}

/** Mints a capability for the purchase and its grant of `kind` in one transaction. */
export function issue(w, kind, expiresAt, proof) {
  return transaction(w.db, () => {
    const relay = w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES, expiresAt });
    if (kind === 'pay') w.admission.grantPayment({ operationId: 'purchase', relay, proof: proof ?? w.admission.preparePaymentGrant({ operationId: 'purchase' }) });
    else w.admission.grantCreate({ operationId: 'purchase', relay, issuer: 'claim' });
    return relay;
  });
}

/** The buyer's signed requests for one capability, through the router. `lease(transfer)` binds and signs, returning the lease. */
export function lane(s, relay) {
  const capability = relay.capability, address = s.wallet.address, call = (path, body, options) => s.post(path, body, { capability, ...options });
  const steps = {
    bind: options => call(BINDING_PATH, { phase: 'bind', address }, options),
    signature: (binding, transfer, options) => call(BINDING_PATH, { phase: 'signature', address, binding, ...(transfer && { transfer }) }, options),
    confirm: (tx, options) => call(RPC_PATH, confirm(tx), options),
    claim: (leaseId, hash, options) => call(BINDING_PATH, { phase: 'broadcast', address, leaseId, hash }, options),
    broadcast: (confirmation, options) => call(RPC_PATH, broadcast(confirmation), options),
    readback: hash => call(BINDING_PATH, { phase: 'readback', address, hash }),
    async lease(transfer) {
      const bound = await steps.bind(), leased = bound.status === 200 ? await steps.signature(bound.body.binding, transfer) : bound;
      assert.equal(leased.status, 200, JSON.stringify(leased.body));
      return leased.body.leaseId;
    },
  };
  return steps;
}

/** Stores the Agreement CREATE and binds its live Start before the one-use claim. `saved()` runs right after the store; without `bind` the challenge route binds the Start. */
export async function issuedCreate(s, { bind = true, saved } = {}) {
  const { w } = s, { request, content } = createRequest(s);
  w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...w.load().terms, network: NETWORK }), JOB);
  await w.send(request); saved?.();
  const start = w.start();
  if (bind) assert.ok(w.delivery.bindStart({ operationId: 'purchase', start }));
  return { start, content };
}

/** Claims the Agreement CREATE with its capability and grant, ready to sign. */
export async function createFlow(s) {
  const { w } = s, { start, content } = await issuedCreate(s);
  const relay = w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay: () => issue(w, 'create', start.expiresAt) }).relayAccess;
  return { relay, steps: lane(s, relay), content, tx: s.signTx(content) };
}

/** Confirms, claims and broadcasts `f` after its lease; each answer must succeed. */
export async function finish(f) {
  const confirmed = await f.steps.confirm(f.tx);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const claimed = await f.steps.claim(f.leaseId, f.tx.hash);
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const sent = await f.steps.broadcast(confirmed.body);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  return Object.assign(f, { confirmation: confirmed.body, claimed: claimed.body });
}

export const sendCreate = async s => { const f = await createFlow(s); f.leaseId = await f.steps.lease(); return finish(f); };
export const sendPayment = async (s, p) => { p.leaseId = await p.steps.lease(p.transfer); return finish(p); };

/** Stores the CREATE's browser record of its broadcast, which the payment's fee total reads. */
export function storeRecord(s, create) {
  const { delivery_id: deliveryId } = s.w.db.prepare("SELECT delivery_id FROM agreement_create_deliveries WHERE operation_id='purchase'").get();
  s.w.delivery.appendEvent({ deliveryId, kind: 'browser-stage',
    body: { stage: 'broadcast-accepted', hash: create.tx.hash, nonce: 1, lane: 'lane', record: { stage: 'broadcast-accepted', signedTransaction: create.tx } } });
}

/** Reads the CREATE back passively from the installed relay's journal and the node. Its mounted readback needs the browser's
 * own signed record, which the route card's own tests cover. */
export async function readCreate(s, create) {
  const read = await s.w.nativeTransport.binding({ phase: 'readback', address: s.wallet.address, hash: create.tx.hash });
  assert.deepEqual([read.disposition, read.receipt.hash, read.noResend], ['included', create.tx.hash, true]);
}

/** After the CREATE: read back, its browser record stored unless `record` is false, the payment approved and its grant issued. */
export async function payable(s, create, { record = true, fees } = {}) {
  await readCreate(s, create);
  if (record) storeRecord(s, create);
  const proof = s.w.admission.preparePaymentGrant({ operationId: 'purchase' });
  approvePayment(s.w);
  const relay = issue(s.w, 'pay', undefined, proof), content = paymentContent(s.wallet.address, { fees });
  const transfer = { nonce: content.nonce, to: content.to, amountOs: content.amount, payloadDigest: await nativePayloadDigest(content) };
  return { relay, steps: lane(s, relay), content, tx: s.signTx(content), transfer };
}

/**
 * Mounts the Agreement CREATE routes and the portal routes over the world's stores with `admission` as their signed admission;
 * the handoff answers `payload`. `post(action, body, journal)` posts to the handoff or to `agreement-create/<action>`.
 */
export async function routes(t, s, { admission = s.w.admission, payload = { transaction: 'payment' } } = {}) {
  const w = s.w, config = { publicOrigin: PUBLIC_ORIGIN };
  w.purchases.prepareHandoff = async () => ({ operation: w.load(), payload });
  const server = http.createServer(express().use(createAgreementCreateRouter({ ...w, signedAdmission: admission, config, now: w.clock.now }))
    .use(createPortalRouter({ config, db: w.db, purchases: w.purchases, logger: recordingLogger(), relayAccess: w.relayAccess, createDelivery: w.delivery, journal: w.journal,
      requestAccount: async () => s.state.account, operations: w.ops, accounts: w.accounts,
      timeline: { record() {} }, nativeTransportFor: async () => { throw new RelayAccessError(); }, nativeProfile: {}, signedAdmission: admission, signedTransport: w.nativeTransport })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return async (action, body, journal) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/purchase/${action === 'handoff' ? action : 'agreement-create/' + action}`,
      { method: 'POST', headers: { 'content-type': 'application/json', ...(journal && { [CREATE_JOURNAL_HEADER]: journal }) }, body: canonicalize(body) });
    return { status: response.status, body: await response.json() };
  };
}
