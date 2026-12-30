// The native wallet relay's test world: the client's own held transport facade (a node-wallet session built
// from the client's public entries) over a node double that records every request and answers only network info, the app
// database with purchases in it, a test clock, and the relay mounted on a loopback server.
import assert from 'node:assert/strict';
import http from 'node:http';
import { databaseRows } from './database-rows.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import { bindTp1Profile, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH } from '@kynesyslabs/dacs-client';
import { createNodeTransportOwner, createNodeWalletSession } from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createWalletRpcRouter } from '../../src/portal/wallet-rpc.mjs';
import { RELAY_ACCESS_HEADER, createRelayAccess } from '../../src/wallet/relay-access.mjs';
import { createAccountService } from '../../src/accounts.mjs';
import { createOperationStore } from '../../src/operations.mjs';

export const PUBLIC_ORIGIN = 'https://plugin.test';
export const BUYER = `0x${'b1'.repeat(32)}`;
export const OTHER_WALLET = `0x${'c2'.repeat(32)}`;
export const TX_HASH = 'd3'.repeat(32);
export const START = Date.parse('2026-11-21T12:00:00.000Z');
export const HOUR = 3600_000;
export { DEVNET_NATIVE_BINDING_PATH as BINDING_PATH, DEVNET_NATIVE_RPC_PATH as RPC_PATH };
// The standard BIP-39 test phrase: the session needs a wallet, and the relay never signs with it.
const TEST_PHRASE = Array(11).fill('abandon').concat('about').join(' ');

/** A clock the test moves by hand. */
export function testClock(at = START) {
  const clock = { at, now: () => clock.at };
  return clock;
}

/** The relay's request bodies. */
export const readback = (address = BUYER) => ({ phase: 'readback', address, hash: TX_HASH });
export const release = (address = BUYER) => ({ phase: 'release', address });
/** A release that names its lease, as the wallet client sends it. */
export const leasedRelease = (address = BUYER) => ({ ...release(address), leaseId: 'test-lease' });
export const nodeRead = { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] };

/** Answers the reads the installed wallet bridge makes before it hands a CREATE to the wallet: identity, name search and nonce. */
export function bridgeReads(_url, call) {
  if (call.message === 'getNetworkInfo') return { result: 200, response: { forks: { osDenomination: { activated: true, activationHeight: 0 }, signatureDomain: { activated: false } } } };
  if (call.message === 'getBlockByNumber') return { result: 200, response: {
    number: call.data.blockNumber, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, content: {} } };
  if (call.message === 'searchStoragePrograms') return { result: 200, response: [] };
  if (call.message === 'getAddressNonce') return { result: 200, response: 0 };
}

/**
 * Adds an account, its `wallet` linked under `linkId`, and a purchase in its payment handoff bound to that wallet, with its
 * handoff open until `handoffExpiresAt`. A wallet that is linked already keeps its link.
 */
export function seedPurchase(db, { operationId, accountId = 'acct-relay', wallet = BUYER, handoffExpiresAt = START + HOUR, linkId = 'linked-' + wallet }) {
  const at = new Date(START).toISOString(), until = new Date(handoffExpiresAt).toISOString();
  db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, at);
  db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, ?, 'ed25519', ?, ?)").run(wallet, accountId, at, linkId);
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, handoff_token_hash, handoff_expires_at, expires_at, created_at, updated_at)
    VALUES (?, ?, 'purchase', ?, 'request', 'payment_handoff', ?, 'terms', ?, ?, ?, ?, ?)`)
    .run(operationId, accountId, operationId, JSON.stringify({ approvalExpiresAt: until, buyer: { accountId, wallet } }), createHash('sha256').update(operationId).digest('hex'), until, until, at, at);
  return until;
}

// Tells `hear` each row once the journal has saved it, also each record it adds to a payment's dispatch history.
function hearPuts(journal, hear) {
  const { put, putPaymentPair, appendUnderLock } = journal;
  // A payment's lane and intent rows are saved together.
  journal.putPaymentPair = async (lane, intent, row, ...expected) => {
    await putPaymentPair(lane, intent, row, ...expected);
    for (const key of [intent, lane]) hear(key, row);
  };
  journal.put = async (key, row) => {
    await put(key, row);
    hear(key, row);
  };
  journal.appendUnderLock = async (lane, key, row) => {
    await appendUnderLock(lane, key, row);
    hear(key, row);
  };
}

/**
 * Opens the client's held transport facade from its public entries, with the admission it was built under.
 * `nodeRequests` lists every request the transport sent to the node double. `readNode(url, call)` may answer a request;
 * any request it does not answer must be the network query. The default fee ceiling admits no paid write. `stopped` is the
 * host stop, and `onPut(key, row)` hears each row the transport has saved in its journal.
 */
export async function openHeldTransport({ readNode, feeCeilingOs = '1', clock, stopped = () => false, onPut } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-transport-'));
  const nodeRequests = [];
  const owner = createNodeTransportOwner({ endpoint: 'https://node.test/', transportAuthority: 'node-test', fetchImpl: async (input, init) => {
    nodeRequests.push({ url: String(input), body: init?.body ?? null });
    const body = JSON.parse(init?.body ?? 'null');
    const answer = readNode?.(new URL(input), body?.params?.[0] ?? {});
    if (answer instanceof Response) return answer;
    if (answer !== undefined) return Response.json(answer);
    assert.deepEqual(body, nodeRead, 'only a read-only network query may reach the node');
    return Response.json({ result: 200, response: { chainId: 1 }, require_reply: false, extra: null });
  } });
  const local = owner.currentLocal();
  // The host's authority answers for the session and participants it is asked about: here each one uses the bound profile.
  const readAuthority = async ({ sessionId, participants }) => ({ local, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'relay-test', sessionId,
    participants: participants.map(claim => ({ claim, profile: binding.profile, modules: TESTNET_PROFILE_TP1.tuple })) });
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority });
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.db'), mode: 'create' });
  if (onPut) hearPuts(journal, onPut);
  const admission = { binding, currentLocal: owner.currentLocal };
  const session = await createNodeWalletSession({ admission, owner, journal,
    key: new TextEncoder().encode(TEST_PHRASE), approve: async () => false, stopped, feeCeilingOs, clock });
  return {
    transport: session.transport, admission, owner, nodeRequests, journalPath: journal.path,
    async close() { await session.close(); journal.close(); owner.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** Collects every logger call as one JSON line per call. */
export function recordingLogger() {
  const lines = [];
  const write = (level) => (event, fields) => lines.push(JSON.stringify({ level, event, fields }));
  return { lines, debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') };
}

/**
 * Mounts the native relay on loopback, composed with `config` (by default only the public origin). `requestAccount` stands for
 * the caller's own sign-in: by default every request is signed in as the seeded account.
 * `post(path, body, capability)` sends the capability in the relay header when given.
 */
export async function startRelay({ db, transport, nativeTransportFor, nativeProfile, clock, logger = recordingLogger(), relayAccess = createRelayAccess({ db, now: clock.now }),
  config = { publicOrigin: PUBLIC_ORIGIN }, requestAccount = async () => 'acct-relay' }) {
  const app = express();
  const requestTargets = [];
  app.use((req, _res, next) => { requestTargets.push(req.originalUrl); next(); });
  app.use(createWalletRpcRouter({ config, logger, nativeTransport: transport, nativeTransportFor, nativeProfile, relayAccess,
    requestAccount, operations: createOperationStore({ db, handoffSecret: 'TEST-only-relay'.repeat(3), now: clock.now }), accounts: createAccountService({ db }) }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function post(path, body, capability, headers = {}) {
    const response = await fetch(origin + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(capability === undefined ? {} : { [RELAY_ACCESS_HEADER]: capability }), ...headers } });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* an error page */ }
    return { status: response.status, body: parsed };
  }
  return {
    origin, post, relayAccess, logger, requestTargets, db,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}

/** Check the relay answer and all outbound requests for one node read, retained readback or lease release. */
export async function assertForwarded(held, relay, capability, path, body) {
  const rows = databaseRows(relay.db);
  const start = held.nodeRequests.length;
  const answer = await relay.post(path, body, capability);
  assert.equal(databaseRows(relay.db), rows);
  const sent = held.nodeRequests.slice(start).map(({ url, body }) => ({ origin: new URL(url).origin, body: JSON.parse(body) }));
  assert.deepEqual(sent, body === nodeRead ? [{ origin: 'https://node.test', body: nodeRead }] : []);
  if (body === nodeRead) {
    assert.deepEqual(answer, { status: 200, body: { result: 200, response: { chainId: 1 }, require_reply: false, extra: null } });
  } else if (body.phase === 'readback') {
    assert.deepEqual([answer.status, answer.body.error, answer.body.cause], [500, 'not_issued', undefined]);
  } else if (body.leaseId !== undefined) {
    assert.deepEqual(answer, { status: 200, body: { released: true } });
  } else {
    assert.equal(answer.status, 500);
    assert.equal(answer.body.error, 'network_binding_unavailable');
    assert.equal(Object.hasOwn(answer.body, 'cause'), false);
  }
}

/** Gets a persisted CREATE stage from the shipped wallet, with real approval and signing over a loopback fixture. */
export async function signedCreate({ nonce = 1, active = false } = {}) {
  const { startHarness } = await import('./harness.mjs');
  const { anchorRequest, startAnchorFixture, memoryAnchorJournal } = await import('./dacs-storage-anchor-wallet-fixture.mjs');
  const { createSdkWalletSession } = await import('../../public/portal/embedded-wallet/sdk-provider.mjs');
  globalThis.window ??= globalThis;
  globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
  globalThis.location ??= new URL(globalThis.document.baseURI);
  const { Demos, Identities, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');
  const chain = await startAnchorFixture({ networkFee: 2, rpcFee: 3, domain: { active, chainId: 7 } });
  const h = await startHarness({ chain, env: { DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback' } });
  const journal = memoryAnchorJournal(), network = h.config.chain.network;
  const session = createSdkWalletSession({ DemosCtor: Demos, IdentitiesCtor: Identities, validateMnemonic,
    transactionTransport: { profile: 'simulated-loopback', network, rpcUrl: h.origin + '/portal/api/wallet-rpc' },
    approve: async () => true, anchorJournal: journal });
  try {
    const { address: wallet } = await session.importMnemonic(TEST_PHRASE);
    chain.setNonce(wallet, nonce - 1);
    const retained = JSON.parse(canonicalize(anchorRequest(wallet, network, { nonce })));
    const answer = await session.request({ method: 'sendTransaction', params: [structuredClone(retained)] });
    assert.equal(answer.success, true, answer.error?.message);
    const [[lane, record]] = journal.snapshot();
    assert.equal(record.stage, 'broadcast-accepted');
    assert.equal(record.approved.debit.networkFeeOs, '2000000000');
    assert.equal(record.approved.debit.rpcFeeOs, '3000000000');
    return { wallet, retained, stage: { stage: record.stage, nonce, lane, hash: record.hash, record } };
  } finally { session.lock(); await h.close(); }
}

/** Stores the authenticated delivery event independently of the SDK's retained hash entry. */
export async function retainCreate(h, operationId, { wallet, retained, stage }, { event = true, entry = true } = {}) {
  const { db, services: { switchOn, clientJournal } } = h.app;
  const bytes = Buffer.from(JSON.stringify(retained));
  db.prepare(`INSERT INTO agreement_create_deliveries
    (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
    VALUES (?, ?, ?, ?, 'terms', ?, ?, ?, '1', 'claimed', ?)`)
    .run(operationId, operationId, h.app.services.accounts.walletOwner(wallet), wallet, retained.kind, bytes,
      createHash('sha256').update(bytes).digest('hex'), new Date(START).toISOString());
  if (event) switchOn.delivery.appendEvent({ deliveryId: operationId, kind: 'browser-stage', body: stage });
  if (!entry) return;
  const { bindingId, bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority } = switchOn.routeInputs.portal.nativeProfile.transportBinding;
  const networkBinding = { bindingId, bindingVersion, network, chainIdentity, pinVersion, endpoint, transportAuthority,
    connectionId: switchOn.owner.currentLocal().connectionId, observedAt: START, expiresAt: START + 60_000,
    source: { kind: 'block-zero-hash', blockNumber: 0, blockHash: chainIdentity, fallbackDocumentation: null } };
  await clientJournal.put('devnet/native-transfer/' + stage.hash, { ...stage.record, networkBinding });
}

/**
 * Builds an enabled app over one scripted node. Each bind goes through the normal buyer session producer, so the test
 * must lift the purchase hold first (lift-purchase-hold.mjs). `account` stands for the caller's sign-in, for purchases whose
 * wallet has no key: each request is signed in as `w.signedIn.account`. With `account: null` the app's own check decides.
 */
export async function mountedRelay(t, { appOptions = {}, env = {}, node, settings, account = 'buyer' } = {}) {
  const { switchOnHarness, tp1Node } = await import('./switch-on-world.mjs');
  const { createPortalRouter } = await import('../../src/portal/routes.mjs');
  const { createAgreementCreateRouter } = await import('../../src/portal/agreement-create-routes.mjs');
  const { createAgreementCreateEvidenceRouter } = await import('../../src/portal/agreement-create-evidence.mjs');
  const signedIn = { account }, { portal, ...factories } = appOptions.routerFactories
    ?? { portal: createPortalRouter, agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter };
  const routerFactories = account === null ? appOptions.routerFactories
    : { ...factories, portal: (options) => portal({ ...options, requestAccount: async () => signedIn.account }) };
  const clock = testClock(), logger = recordingLogger(), sends = [];
  node ??= tp1Node();
  const authority = node.fetch;
  node.fetch = async (input, init) => {
    const body = JSON.parse(init.body), { message } = body.params[0];
    if (body.method !== 'nodeCall') sends.push(body);
    if (message === 'getBlockByNumber') return authority(input, init);
    node.reads.push(message);
    const replies = { getNetworkInfo: { chainId: 7 }, getNetworkParameters: node.fees, getAddressNonce: 0, getLastBlockNumber: 41, getTransactionStatus: { state: 'unknown' } };
    assert.ok(Object.hasOwn(replies, message), message);
    return node.reply?.(message, init) ?? Response.json({ result: 200, response: replies[message], require_reply: false, extra: null });
  };
  const { h, origins } = await switchOnHarness(t, { node, settings, env: { DACS_PUBLIC_ORIGIN: 'https://127.0.0.1:9443', ...env },
    appOptions: { logger, now: clock.now, ...appOptions, ...(routerFactories && { routerFactories }) } });
  const sdk = () => h.app.services.switchOn;
  const mint = (operationId, phases) => sdk().relayAccess.mint({ operationId, phases }).capability;
  function purchase(operationId, wallet = BUYER, accountId = 'buyer') {
    seedPurchase(h.app.db, { operationId, wallet, accountId, linkId: operationId });
    h.app.services.accounts.linkWallet({ accountId, address: wallet, challengeId: operationId });
    return mint(operationId, ['rpc', 'readback', 'release', 'bind', 'signature']);
  }
  async function post(path, body, capability, headers = {}) {
    const response = await fetch(h.origin + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { origin: h.config.publicOrigin, 'content-type': 'application/json', ...(capability && { [RELAY_ACCESS_HEADER]: capability }), ...headers } });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  t.after(() => assert.deepEqual(sends, []));
  return { h, sdk, node, clock, origins, logger, mint, purchase, post, signedIn,
    bind: (operationId, accountId = 'buyer') => sdk().purchases.prepare({ operationId, accountId, protocol: 'dacs-sr2-wallet-agreement' }) };
}
