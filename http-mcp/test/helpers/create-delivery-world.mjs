import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createHash } from 'node:crypto';
import { createPurchaseWalletBridge } from '@kynesyslabs/dacs-client/purchase/wallet-bridge';
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, PAID_WRITE_FEE_CEILING_OS,
  createCoordinateStore, createListingVerifier, createProtocolPurchases, createSourceDemoSellerTransport, createSqlitePurchaseStore } from '@kynesyslabs/dacs-client';
import { createAccountService } from '../../src/accounts.mjs';
import { createOperationStore } from '../../src/operations.mjs';
import { openDatabase } from '../../src/store/database.mjs';
import { createAgreementCreateDelivery, CREATE_JOURNAL_HEADER } from '../../src/portal/agreement-create-delivery.mjs';
import { createAgreementCreateRouter } from '../../src/portal/agreement-create-routes.mjs';
import { createPortalRouter } from '../../src/portal/routes.mjs';
import { createChallengeService } from '../../src/wallet/challenges.mjs';
import { createRelayAccess } from '../../src/wallet/relay-access.mjs';
import { createSignedLaneReader } from '../../src/wallet/signed-relay-admission.mjs';
import { createStartIntents } from '../../src/portal/start-intent.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { seedPurchase, testClock, recordingLogger, PUBLIC_ORIGIN, HOUR } from './relay-world.mjs';
import { limitKeepingWallet } from './limit-keeping-wallet.mjs';
import { TEST_FEE_LIMIT } from './fee-limits.mjs';
import { endGate } from './spent-proof.mjs';

export const hashOf = (value) => createHash('sha256').update(value).digest('hex');
export const SIGNED_HASH = 'd3'.repeat(32);
export const signedHistory = [{ seq: 1, kind: 'signed', passId: 'approval' }];
/** What the wallet saves before it uses its key, alone and with the `signed` of the same pass after it. */
export const startedHistory = [{ seq: 1, kind: 'signing-started', passId: 'approval' }];
export const openedHistory = [...startedHistory, { seq: 2, kind: 'signed', passId: 'approval' }];
/** Histories that open in an order no wallet writes. */
export const MISORDERED_HISTORIES = [
  ['signed', 'signing-started'], ['signing-started', 'signing-started', 'signed'], ['signing-started', 'signed', 'signed'],
  ['signing-started', 'signed-held', 'signed'], ['signing-started', 'signed-held'], ['signing-started', 'confirm-started'], ['signing-started', 'observed'],
].map(kinds => kinds.map((kind, index) => ({ seq: index + 1, kind, passId: 'approval', ...(['signed-held', 'confirm-started'].includes(kind) && { stage: 'confirm' }) }))).concat([
  [startedHistory[0], { ...openedHistory[1], passId: 'another' }], [{ ...startedHistory[0], stage: 'signing' }, openedHistory[1]],
]);

/** The fixture chain's network fee including gas, in OS. */
export const WORLD_NETWORK_FEE_OS = 2_000_000_000n;

function feeReader(networkFeeOs) {
  const chain = { feeReads: 0, async getTransactionFees() { chain.feeReads += 1; return networkFeeOs; } };
  return chain;
}

/** Adds `wallet`'s linked account and its purchase 'purchase', whose Agreement is ready to sign. */
export function seedAgreement(db, wallet, { at, handoffExpiresAt, network = 'testnet', jobId = 'job-purchase' }) {
  const approvalExpiresAt = seedPurchase(db, { operationId: 'purchase', wallet: wallet.address, handoffExpiresAt, linkId: 'link-challenge' });
  const terms = { approvalExpiresAt, buyer: { accountId: 'acct-relay', wallet: wallet.address }, network, protocol: { jobId } };
  db.prepare("UPDATE operations SET status = 'agreement_pending', terms = ?, job_id = ?, state = ? WHERE id = 'purchase'")
    .run(JSON.stringify(terms), terms.protocol.jobId, JSON.stringify({ protocol: { stage: 'agreement-signing', planned: { draft: {}, plan: { agreementHash: 'agreement-hash' } } } }));
  db.prepare('UPDATE wallets SET linked_at = ? WHERE address = ?').run(new Date(at).toISOString(), wallet.address);
}

/** The purchase `id` as the operation store returns it, or undefined. */
export function loadPurchase(db, id) {
  const row = db.prepare('SELECT * FROM operations WHERE id = ?').get(id);
  return row && { id: row.id, kind: row.kind, accountId: row.account_id, status: row.status, createdAt: row.created_at, handoffExpiresAt: row.handoff_expires_at, terms: JSON.parse(row.terms), termsHash: row.terms_hash,
    state: JSON.parse(row.state), expiresAt: row.expires_at };
}

/** A real app database and challenge service, with purchase, fee and gate inputs controlled by the test. */
export function deliveryWorld({ path = ':memory:', wallet = createEphemeralWallet(), clock = testClock(), seed = true, network = 'testnet',
  jobId = 'job-purchase', feeCeilingOs = PAID_WRITE_FEE_CEILING_OS, networkFeeOs = WORLD_NETWORK_FEE_OS, signedLane = null } = {}) {
  const db = openDatabase(path), logger = recordingLogger();
  const ops = createOperationStore({ db, handoffSecret: 'TEST-only-delivery'.repeat(2), now: clock.now });
  if (seed) seedAgreement(db, wallet, { at: clock.now(), network, jobId });
  const load = (id = 'purchase') => loadPurchase(db, id);
  const purchases = {
    portalOperation(id, token) {
      const row = db.prepare('SELECT handoff_token_hash FROM operations WHERE id = ?').get(id);
      if (!row || typeof token !== 'string' || row.handoff_token_hash !== hashOf(token)) throw Object.assign(new Error('not found'), { code: 'not_found' });
      return load(id);
    },
    portalEvidence: () => ({ protocol: { stage: 'agreement-signing' } }),
    status: (_accountId, id) => ({ operation: load(id), history: [] }),
  };
  const accounts = createAccountService({ db, builtinIssuer: PUBLIC_ORIGIN, now: clock.now });
  const starts = createStartIntents({ purchases, accounts, now: clock.now });
  const gateState = { on: true, cause: null, stopped: false, held: false };
  const gates = { purchasesOn: () => gateState.on, bindingCause: () => gateState.cause, stopped: () => gateState.stopped, pathHeld: () => gateState.held,
    endRetired: endGate({ db, ops, now: clock.now }) };
  const delivery = createAgreementCreateDelivery({ db, starts, gates, signedLane: signedLane ?? createSignedLaneReader({ db }), now: clock.now });
  const challenges = createChallengeService({ db, origin: PUBLIC_ORIGIN, ttlSeconds: 60, now: clock.now });
  const relayAccess = createRelayAccess({ db, now: clock.now });
  const start = () => starts.issue(load(), wallet.address);
  const request = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, network, owner: `did:demos:agent:${wallet.address.slice(2)}`,
    artifactKind: 'Agreement', jobId, logicalAddress: 'agreement', contentHash: 'content', envelopeHash: 'envelope', transaction: { content: ['exact request'] } };
  const send = (value = request, options = TEST_FEE_LIMIT) => delivery.walletFactoryFor('purchase')({ anchorJournal: null }).request({ method: 'sendTransaction', params: [value] }, options);
  let closed = false;
  return { db, ops, chain: feeReader(networkFeeOs), feeCeilingOs, logger, load, wallet, clock, purchases, accounts, starts, start,
    gateState, gates, delivery, challenges, relayAccess, request, send, close: () => { if (!closed) { closed = true; db.close(); } } };
}

/** Mounts both the standalone effect router and the existing purchase view on loopback. */
export async function serveDelivery(t, world) {
  const app = express();
  app.use(createAgreementCreateRouter({ ...world, config: { publicOrigin: PUBLIC_ORIGIN }, now: world.clock.now }));
  app.use(createPortalRouter({ ...world, ...(world.signedTransport ? {} : { signedAdmission: null }), createDelivery: world.delivery, config: { publicOrigin: PUBLIC_ORIGIN }, now: world.clock.now, timeline: { record() {} } }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const post = async (action, body, { id = 'purchase', journal, raw = false } = {}) => {
    const path = action === 'view' ? 'view' : `agreement-create/${action}`;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/${id}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(journal ? { [CREATE_JOURNAL_HEADER]: journal } : {}) },
      body: raw ? body : canonicalize(body),
    });
    return { status: response.status, body: await response.json() };
  };
  return post;
}

/** Issues and signs a challenge from the mounted real service, for the purchase `id` with its handoff `token`. The claim repeats the limit shown. */
export async function signedClaim(post, world, record = world.start(), { id, token } = { id: 'purchase', token: 'purchase' }) {
  const challenge = await post('challenge', { token, start: record.id }, { id });
  assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
  return { token, challengeId: challenge.body.challengeId, signature: world.wallet.signHex(challenge.body.message), feeCeilingOs: challenge.body.delivery.feeCeilingOs };
}

/** The factory `walletFactory`, whose wallets keep the fee limit the client names. Each write costs the world's network fee. */
export function limitKeepingFactory(walletFactory, signer = createEphemeralWallet()) {
  return options => limitKeepingWallet(walletFactory(options), { signer, feesOs: () => WORLD_NETWORK_FEE_OS });
}

/** Constructs the installed protocol without reading fees. The seeded wallet and its fixed-text service belong together.
 * A caller supplying another purchase's wallet provides no Listing context for it. */
export function installedProtocol(world, held, walletFactory = undefined, journal = held.journal) {
  const { feeCeilingOs = PAID_WRITE_FEE_CEILING_OS, chain = feeReader(WORLD_NETWORK_FEE_OS) } = world;
  const listing = {};
  if (walletFactory === undefined) {
    walletFactory = limitKeepingFactory(world.delivery.walletFactoryFor('purchase'), world.wallet);
    listing.listingVerifier = createListingVerifier({ admission: held.admission, chain });
    listing.service = { kind: 'fixed-text' };
  }
  return createProtocolPurchases({ admission: held.admission, db: world.db, feeCeilingOs, chain, ...listing,
    ops: { get: world.load, getByHandoff: () => world.load(), history: () => [], transition: () => world.load() },
    coordinates: createCoordinateStore({ db: world.db }), store: createSqlitePurchaseStore(),
    dacsProtocol: { walletAgreement: { rpcUrl: 'https://node.test/', network: 'testnet', journal,
      walletFactory, sourceCapability: held.transport, signer: null } } });
}

/**
 * Constructs the installed client's protocol as the host composes it, over the world's operation store and the
 * held transport's own network and endpoint. The pinned client takes the host's per-write fee ceiling and a chain reader with
 * `getTransactionFees`; construction calls neither. Without `parts` the protocol has no Listing eligibility reader, so its
 * service is unavailable; `serviceParts` makes it available. `payable` is `payableParts` of answering-seller.mjs, for a purchase
 * that goes on to the seller's commitment. `bridgeFor` gives each purchase its own wallet bridge, and then `walletFactory` is unused.
 */
export function composedProtocol(world, held, walletFactory = world.delivery.walletFactoryFor('purchase'), journal = held.journal,
  { listingVerifier, service, sellerTransport, chain = { async getTransactionFees() { throw new Error('construction reads no fee'); } }, payable, bridgeFor } = {}) {
  const { network, endpoint: rpcUrl } = held.transport.pins;
  return createProtocolPurchases({ admission: held.admission, db: world.db, ops: world.ops, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, chain,
    coordinates: createCoordinateStore({ db: world.db }), store: createSqlitePurchaseStore(), now: world.clock.now, listingVerifier, service, ...payable?.options,
    dacsProtocol: { sellerTransport, ...payable?.dacsProtocol, walletAgreement: { rpcUrl, network, journal, walletFactory, bridgeFor, sourceCapability: held.transport, signer: null } } });
}

/** The default seller endpoint of `serviceParts`. The client's seller connector admits public addresses only, so nothing is sent to it. */
export const UNREACHABLE_SELLER = 'https://127.0.0.1/';

// The buyer's approval as the client reads it before each seller request: the purchase's saved delegation, in time and not withdrawn.
function approvalReader(world, { admission: { binding } }) {
  const read = id => {
    const { state: { protocol: { sessionBegin, sessionDelegation: signedDelegation } }, expiresAt } = world.load(id), deadline = Date.parse(expiresAt);
    return { current: true, purchaseId: id, buyer: sessionBegin.scope.buyer, binding, signedDelegation, rev: hashOf(canonicalize(signedDelegation)),
      originalDeadline: deadline, currentDeadline: deadline, approvedAt: null, approvedAmountOs: null, terminal: false, withdrawn: false };
  };
  return { read, readBeginState: () => ({ current: true }) };
}

/**
 * The parts that make the installed protocol's service available: Listing eligibility, a fee reader and a declared seller transport
 * to `endpoint`, whose session reads the buyer's approval with `world.load`, or with the reader that `approvalFor(operation)` returns.
 */
export function serviceParts(world, held, endpoint = UNREACHABLE_SELLER, approvalFor = null) {
  const unused = name => () => { throw new Error(`Agreement submission does not use ${name}`); };
  const approval = approvalReader(world, held);
  return { listingVerifier: { verify: unused('the Listing verifier') }, service: { kind: 'fixed-text' }, chain: { getTransactionFees: async () => 1n },
    sellerTransport: createSourceDemoSellerTransport({ authority: 'TEST-seller', delegatedCommandsFor: operation => ({ endpoint, approval: approvalFor?.(operation) ?? approval }),
      sessionPolicyFor: unused('a session policy'), endpointProofFor: unused('an endpoint proof'), effectBoundary: { signerFor: unused('a session signer') } }) };
}

// Drives the independently exported, operation-bound CREATE bridge directly.
// The service asks the bridge only after a seller has answered.
export function installedBridge(world, held, id = 'purchase', journal = held.journal) {
  const { network, endpoint: rpcUrl } = held.transport.pins;
  return createPurchaseWalletBridge({ walletFactory: () => ({ network, rpcUrl, sourceCapability: held.transport, journal,
    requestWallet: world.delivery.walletFactoryFor(id) }) });
}

/** Annotate only the installed client's unconfigured submission. Leave all other failures to the caller. */
export function rethrowProtocolUnavailable(error) {
  if (error instanceof OperationError && error.code === 'dacs_protocol_unavailable' && error.cause === undefined && error.details === undefined &&
      error.message === 'source-bound DACS protocol purchases are not configured on this server; nothing was prepared') {
    throw new Error('dacs_protocol_unavailable from @kynesyslabs/dacs-client@0.1.0-alpha.3', { cause: error });
  }
}

export { HOUR };

// Count entry into the application even if a duplicate request returns the
// existing delivery. A row count alone cannot detect that second call.
export function recordWalletCalls(delivery) {
  const calls = [];
  const factoryFor = delivery.walletFactoryFor;
  delivery.walletFactoryFor = id => {
    const make = factoryFor(id);
    return options => {
      const wallet = make(options);
      return { ...wallet, request(...args) {
        calls.push({ id, request: structuredClone(args[0]) });
        return wallet.request(...args);
      } };
    };
  };
  return calls;
}
