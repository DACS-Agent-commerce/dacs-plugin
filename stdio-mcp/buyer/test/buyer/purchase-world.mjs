// Purchases on the installed client, with scripted doubles at five seams: the TP-1 authority reader, the seller's HTTPS
// connector, the Listing verifier, the native chain, and the two chain readbacks of the Agreement and the seller's commitment.
// The hooks replace three client functions, so load this module before anything that imports the client.
import {createHash, createPrivateKey, createPublicKey, sign} from 'node:crypto';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {canonicalize, contentHash, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {count, doubles, loadWithTransaction} from '../helpers/purchase-doubles.mjs';

export const client = await import('@kynesyslabs/dacs-client');
const withTransaction = await loadWithTransaction();
export const wire = await import('@kynesyslabs/dacs/wire');
const {finalityCommitmentAddress} = await import('@kynesyslabs/dacs');
const {createBuyerProtocolInputs} = await import('@kynesyslabs/dacs-client/host/buyer-protocol-inputs');
const {openDurableWalletJournal, walletLane, walletLaneKey} = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const {bindStdioTestnet} = await import('../../src/guards.mjs');
const {createPurchaseJournal} = await import('../../src/journal.mjs');
const {buildPurchaseService, openPurchaseStore} = await import('../../src/purchase-store.mjs');

export const HOUR = 3_600_000, DAY = 24 * HOUR;
export const MODE = 'dacs-sr2-wallet-agreement', ORIGIN = 'https://buyer.example.com', SELLER_ORIGIN = 'https://seller.example.com';
const PRICE = {amount: '1.5', currency: 'DEM', amountOs: '1500000000'}, FEE_OS = 1_000_000n;
const {chainIdentity: CHAIN_IDENTITY, network: NETWORK} = wire.TP1_APPROVED_IDENTITY_RECORD;
const local = Object.freeze({endpoint: 'https://rpc.example.invalid/', transportAuthority: 'test', connectionId: 'test'});
/** The real clock, also while a test replaces Date.now. */
export const wallClock = Date.now.bind(Date);
export const refuse = name => () => { throw new Error(`this test has no answer for ${name}`); };

/** An Ed25519 key from a fixed test seed. No key file is read. */
export function party(label) {
  const seed = createHash('sha256').update(`purchase world ${label}`).digest();
  const key = createPrivateKey({format: 'der', type: 'pkcs8', key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])});
  const id = createPublicKey(key).export({format: 'der', type: 'spki'}).subarray(-32).toString('hex');
  return {address: `0x${id}`, claim: `did:demos:agent:${id}`, seed, sign: bytes => sign(null, Buffer.from(bytes), key)};
}
const SELLER = party('seller');

/** The testnet binding, with a scripted authority reader in place of the live one. */
export async function bindTestnet() {
  const binding = await bindStdioTestnet({local, readAuthority: async scope => ({local: scope.local, chainIdentity: CHAIN_IDENTITY, provenance: 'test',
    sessionId: scope.sessionId, participants: (scope.participants ?? []).map(claim => ({claim, profile: {...binding.profile}, modules: wire.TESTNET_PROFILE_TP1.tuple}))})});
  return binding;
}

function sellerListing(listingId) {
  const now = wallClock();
  return {dacsVersion: '1', listingVersion: 1, listingId, requiredCapabilities: ['SR-1', 'SR-2'],
    seller: {identity: {bundleVersion: '1', presentedBy: SELLER.claim, claims: [{ref: SELLER.claim}]}, displayName: 'Scripted seller', publicEndpoint: `${SELLER_ORIGIN}/`},
    offering: {title: 'Report', description: 'Scripted', category: 'services.market-report', tags: [],
      deliverable: {kind: 'storage-program', schemaUrl: 'urn:dacs-fixture:v0.1:delivery', accessModel: 'public'}},
    pipeline: [{kind: 'negotiate-fixed-price'}, {kind: 'commit-payee-bound-agreement'}, {kind: 'pay-dem', parameters: {rail: 'demos-native:DEM'}},
      {kind: 'deliver-storage-program'}],
    pricing: {kind: 'fixed', price: {amount: PRICE.amount, currency: PRICE.currency}}, acceptedRails: [{railId: 'demos-native:DEM', railVersion: 1}],
    validity: {notBefore: now - HOUR, notAfter: now + 60 * DAY}};
}

/** The native chain: one scripted state, and a count of every call. A member that is not here fails by its name when called. */
export function scriptedChain(state = {}) {
  const calls = {}, chain = {network: NETWORK, pinnedIdentity: CHAIN_IDENTITY, evidenceMode: 'public-chain-read', rpcOrigin: new URL(local.endpoint).origin};
  Object.assign(state, {balance: 10n ** 15n, nonce: 7, fee: FEE_OS, transfers: new Map(), ...state});
  const answers = {
    networkIdentity: () => ({identity: CHAIN_IDENTITY, mode: 'public-chain-read'}),
    getAddressBalance: () => state.balance, getAddressNonce: () => state.nonce,
    getTransactionFees: () => state.fee,
    observeTransfer: hash => state.transfers.get(hash)?.observation ?? {status: 'not-found', txHash: hash},
    getTransaction: hash => state.transfers.get(hash)?.body ?? null,
    findTransferAtNonce: () => null, observePassiveTransfer: hash => state.transfers.get(hash)?.observation ?? {status: 'not-found', txHash: hash},
  };
  for (const [name, answer] of Object.entries(answers)) chain[name] = async (...args) => {
    count(calls, name);
    const result = structuredClone(answer(...args));
    // As in the SDK's scripted observer, the body belongs to this observation only.
    return ['observeTransfer', 'observePassiveTransfer'].includes(name)
      ? withTransaction(result, structuredClone(state.transfers.get(args[0])?.body)) : result;
  };
  return {chain, state, calls};
}

/**
 * One wallet with its journal, chain, seller and Listing verifier. `open()` opens the purchase store and builds the service on
 * it, and again after a `close()`. `options` are passed to the builder over the defaults.
 */
export async function createWorld(t, {wallet = party('buyer'), config = {}, options = {}} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-world-'));
  const keystorePath = join(dir, 'ks.json');
  writeFileSync(keystorePath, '{}');
  const keystoreRealPath = realpathSync(keystorePath), journal = createPurchaseJournal({keystorePath});
  await journal.open();
  const clock = {offset: 0, now: () => wallClock() + clock.offset};
  const binding = await bindTestnet(), admission = {binding, currentLocal: () => local};
  const walletJournal = openDurableWalletJournal({path: join(dir, 'wallet.sqlite'), mode: 'create'});
  const counts = {signatures: 0};
  // No signature and no send can start here: every member of the effect boundary refuses by its name.
  const effectBoundary = Object.fromEntries(['signerFor', 'holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication']
    .map(name => [name, refuse(name)]));
  const owner = {currentLocal: () => local, getContext: refuse('a chain context'), acquireConnectionFence: refuse('a connection fence'), fetchImpl: refuse('a chain read')};
  const inputs = await createBuyerProtocolInputs({hostInputs: Object.freeze({transportAuthority: 'test', feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS}),
    session: {binding, effectBoundary, wallet: {getPublicAccount: () => ({address: wallet.address})}}, owner, journal: walletJournal,
    directoryOrigin: 'https://directory.example.com', buyerMandateCapOs: '100000000000'});
  const {sourceCapability, nativePaymentEvidence, nativeSellerCommitment, buyerAccess, receiptFeeCeilings, buyerMandateCapOs} = inputs;
  const seller = {party: SELLER, routes: {}, calls: {}, approval: null};
  doubles.sellers.set(SELLER_ORIGIN, seller);
  const sellerTransport = client.createSourceDemoSellerTransport({authority: 'TEST-purchase-world', binding,
    delegatedCommandsFor: () => ({endpoint: SELLER_ORIGIN, approval: seller.approval ?? {readBeginState: () => ({current: true}), read: refuse('an approval')}}),
    sessionPolicyFor: () => ({expiresAt: clock.now() + 2 * HOUR}), endpointProofFor: refuse('an endpoint proof'), effectBoundary});
  const dacsProtocol = {
    walletAgreement: {rpcUrl: sourceCapability.pins.endpoint, network: sourceCapability.pins.network, journal: walletJournal, sourceCapability,
      walletFactory: () => ({request: refuse('a wallet request'), getPublicAccount: () => ({address: wallet.address}), getWriteProfile: refuse('a write profile')})},
    nativeAgreementPayment: sourceCapability, nativePaymentEvidence, nativeSellerCommitment, sellerTransport,
  };
  const listings = new Map(), verifier = {async verify({listingId}) {
    const listing = listings.get(listingId) ?? listings.set(listingId, sellerListing(listingId)).get(listingId);
    return {transactable: true, contentHash: contentHash(listing), price: PRICE, payee: SELLER.address, listing: structuredClone(listing),
      anchor: {kind: 'storage-program', locator: `stor-${'a'.repeat(40)}`}, checks: [], evidence: {chainMode: 'public-chain-read'}};
  }};
  const native = scriptedChain();
  const input = {admission, wallet: wallet.address, origin: ORIGIN, stopped: () => false, chain: native.chain, verifier, service: {kind: 'fixed-text'},
    config: {publicOrigin: ORIGIN, demAmountEncoding: 'os-string', purchaseLimits: {maxUnpaidPerAccount: 50, maxUnpaidPerWallet: 50, maxStartsPerHour: 50}, ...config},
    dacsProtocol, buyerAccess, clock, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, receiptFeeCeilings, buyerMandateCapOs, ...options};
  const lane = walletLane({network: NETWORK, chainIdentity: CHAIN_IDENTITY, address: wallet.address});
  const world = {dir, keystorePath, keystoreRealPath, journal, clock, wallet, seller, native, input, counts, listings, verifier, walletJournal, lane, binding,
    openStore: () => world.journal.withLock(held => openPurchaseStore({owner: held, journal: world.journal, keystoreRealPath, clock})),
    /** Opens the store and builds the service; `extra` overrides builder options for this one call. */
    async open(extra = {}) {
      doubles.factories = {};
      const store = await world.openStore();
      try {
        Object.assign(world, {store, factories: doubles.factories, ...buildPurchaseService({db: store.db, store: store.store, coordinates: store.coordinates, ...input, ...extra})});
      } catch (error) { store.close(); throw error; }
      return world;
    },
    close: () => world.store?.close(),
    /** The client's own operations adapter on this store, for setup rows. */
    ops: () => client.createPurchaseOperations({db: world.store.db, store: world.store.store, now: () => clock.now(), handoffTtlMs: 30 * DAY,
      handoffSecret: world.store.db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get().secret}),
  };
  t.after(async () => {
    world.close();
    await inputs.close();
    walletJournal.close();
    rmSync(dir, {recursive: true, force: true});
  });
  return world;
}

/** Runs the real `prepare` for one Listing and answers the saved purchase. */
export async function prepare(world, key, extra = {}) {
  const {operation} = await world.service.prepare({accountId: world.accountId, listingId: `report-${key}`, version: 1, seller: SELLER.claim, idempotencyKey: key,
    walletAddress: world.wallet.address, protocol: MODE, ...extra});
  return operation;
}

/**
 * Setup: moves a prepared purchase to `awaiting_approval` as if the seller had committed. The Agreement exchange does not run.
 * Everything the client compares is consistent with the prepared terms, and the chain doubles answer from the same values.
 */
export async function commitAgreement(world, operation) {
  const {id, terms, state} = operation, {jobId} = terms.protocol, wallet = world.wallet.address;
  const hash = sha256Hex(`agreement ${id}`), locator = `stor-${sha256Hex(`locator ${id}`).slice(0, 40)}`;
  // The client compares the Agreement, its artifact and the retained CREATE at the payment guard.
  const deadline = Math.min(Date.parse(terms.approvalExpiresAt), Date.parse(operation.expiresAt));
  const content = {from: wallet, nonce: world.native.state.nonce, id, data: ['create', {data: {jobId, terms: {deadline}}}],
    transaction_fee: {network_fee: '1000000', rpc_fee: '0', additional_fee: '0'},
    gcr_edits: ['1000000000', '1000000'].map(amount => ({type: 'balance', operation: 'remove', account: wallet, amount}))};
  const createHash_ = sha256Hex(JSON.stringify(content)), nativeAddress = `stor-${sha256Hex(`native ${id}`).slice(0, 40)}`;
  const commitment = {contentHash: sha256Hex(`commitment ${id}`), signer: SELLER.claim, committedAt: new Date(world.clock.now()).toISOString()};
  const saved = {hash, nativeAddress, createHash: createHash_, commitment, calls: {}, unread: false};
  doubles.agreements.set(locator, saved);
  doubles.agreements.set(jobId, saved);
  // What the client saves with its first session request (`sessionBeginRequestOnce` in its protocol-purchases.mjs), for this world's own connection.
  // The wallet journal of this world is bound to no wallet, so the client has no recovery digest for it.
  // This is less than the client saves for a real purchase: `recoveryDigest` and `holder` are null, `signedRev` is null beside a delegation, and
  // that delegation lasts 31 days, while a real one ends with the approval at the latest. So this world shows no restart on a new connection.
  const {feeCeilingOs, receiptFeeCeilings, buyerMandateCapOs} = world.input, buyer = world.wallet.claim, digest = value => sha256Hex(canonicalize(value));
  const originalDeadline = Date.parse(terms.approvalExpiresAt), currentDeadline = Date.parse(operation.expiresAt), expiresAt = Math.min(originalDeadline, currentDeadline);
  const approvalSnapshot = {purchaseId: id, buyer, bindingDigest: digest(world.input.admission.binding), recoveryDigest: null,
    valuesDigest: digest({terms, termsHash: operation.termsHash, feeLimits: {feeCeilingOs, receiptFeeCeilings, buyerMandateCapOs}}), holder: null,
    originalDeadline, currentDeadline, expiresAt, signedRev: null, approved: null};
  const members = {
    sessionBegin: state.protocol.sessionBegin ?? {scope: {buyer, seller: SELLER.claim, jobId, agreementHash: null, expiresAt}, approvalSnapshot},
    stage: 'seller-committed',
    agreement: {hash, ref: {anchor: {kind: 'storage-program', locator}, contentHash: hash}, anchorReceipt: {nativeAddress, transactionRef: {value: createHash_},
        state: 'finalized', observationDisposition: 'established', contentHash: hash, nonce: String(content.nonce)},
      signedProjection: {hash: createHash_, content}, terms: {payee: terms.seller.payee, price: {amountOs: terms.price.amountOs}, deadline},
      artifact: {jobId, terms: {deadline}}},
    commitment, chainReadback: {[finalityCommitmentAddress(jobId)]: {hash: sha256Hex(`commitment write ${id}`)}},
    sellerReceipt: {agreementHash: hash, reservedMaximumOs: String(BigInt(terms.price.amountOs) + 2n * BigInt(client.PAID_WRITE_FEE_CEILING_OS))},
    sessionDelegation: {payload: {expiresAt: Date.parse(operation.createdAt) + 31 * DAY}},
  };
  await world.walletJournal.withWalletLock(walletLaneKey(world.lane), () => world.walletJournal.put(walletLaneKey(world.lane),
    {stage: 'broadcast-accepted', hash: createHash_, nonce: world.native.state.nonce, signedTransaction: members.agreement.signedProjection}));
  const next = world.ops().transition(id, 'agreement_pending', 'awaiting_approval', {state: {protocol: {...state.protocol, ...members}},
    event: 'protocol_commitment', data: {stage: 'seller-committed'}});
  return {id, saved, operation: next};
}
/** A purchase in `awaiting_approval`, prepared by the real client and moved there by `commitAgreement`. */
export const awaitingApproval = async (world, key, extra) => commitAgreement(world, await prepare(world, key, extra));

/**
 * Lets the seller answer its discovery document and the first two session requests as itself. `discoverySigner` and `answerSigner`
 * sign in its place. Its challenge lives `challengeMs`. The seller's session key is `seller.session`; only its claim is sent.
 */
export function answerSessions(world, {discoverySigner = SELLER, answerSigner = SELLER, challengeMs = 10 * 60_000} = {}) {
  const {seller, clock, binding} = world, sessionNonce = 'e'.repeat(64);
  seller.session = party('seller session');
  seller.approval = {readBeginState: () => ({current: true}), read(id) {
    const operation = world.readers.operation(id), {payload, signature} = operation.state.protocol.sessionDelegation, signedDelegation = {payload, signature};
    return {current: true, purchaseId: id, buyer: world.wallet.claim, binding, signedDelegation, rev: sha256Hex(canonicalize(signedDelegation)),
      originalDeadline: Date.parse(operation.terms.approvalExpiresAt), currentDeadline: Date.parse(operation.expiresAt), approvedAt: null, approvedAmountOs: null,
      terminal: false, withdrawn: false};
  }};
  seller.routes['GET /.well-known/dacs-seller.json'] = async () => {
    const issuedAt = clock.now(), listings = [...world.listings].map(([listingId, listing]) => ({listingId, version: 1, contentHash: contentHash(listing)}));
    return {status: 200, headers: {'content-type': 'application/json'}, body: await wire.signDiscoveryDocument({format: wire.DACS_SELLER_DISCOVERY_FORMAT,
      profile: {...binding.profile}, seller: SELLER.claim, publicEndpoint: `${SELLER_ORIGIN}/`, transport: [wire.DACS_SELLER_HTTP_V1], listings,
      capabilities: wire.TP1_CAPABILITIES, ready: true, issuedAt, expiresAt: issuedAt + 600_000}, {claim: SELLER.claim, sign: discoverySigner.sign}, binding, local)};
  };
  /** One signed answer: `members` of the request, and what the answer says beside the request it names. */
  const answer = (name, members, more) => {
    const path = `/dacs/v1/sessions/${name}`;
    seller.routes[`POST ${path}`] = ({body: sent}) => {
      const request = JSON.parse(Buffer.from(sent).toString('utf8')), {jobId, buyer, seller: claim, listingPin, contextScopeHash} = request.scope;
      const named = {requestId: request.requestId, method: 'POST', path, route: path, bodyHash: sha256Hex(canonicalize(request)), wireBodyHash: null, jobId, buyer,
        seller: claim, listingPin, contextScopeHash, agreementHash: null, nonce: null, generation: null, ...members(request)};
      const body = Buffer.from(canonicalize({...more(named), request: named})), issuedAt = clock.now();
      const proof = {version: '1', seller: SELLER.claim, endpoint: SELLER_ORIGIN, path, requestId: request.requestId, requestHash: sha256Hex(sent), status: 200,
        bodyHash: sha256Hex(body), issuedAt, expiresAt: issuedAt + 30_000};
      const signature = answerSigner.sign(`dacs-session-answer:v1:${canonicalize(proof)}`).toString('base64url');
      return {status: 200, headers: {'content-type': 'application/json', 'x-dacs-session-answer': canonicalize({...proof, signature})}, body};
    };
  };
  answer('begin', ({scope: {expiresAt}}) => ({expiresAt}), () => ({claim: seller.session.claim}));
  answer('bootstrap', () => ({nonce: sessionNonce, expiresAt: clock.now() + challengeMs}), ({nonce, expiresAt}) => ({sessionNonce: nonce, expiresAt}));
}

const walletSignature = (world, message) => { world.counts.signatures += 1; return `0x${world.wallet.sign(Buffer.from(message, 'utf8')).toString('hex')}`; };
/** Takes a prepared purchase through the wallet's first two signatures to the seller's challenge. Answers the signed identity message. */
export async function openSession(world, id) {
  const {address} = world.wallet, begin = await call(world, id, 'agreementBeginRequest', {address});
  await call(world, id, 'agreementBeginAccept', {buyerProofSignature: walletSignature(world, begin.message)});
  const {delegation} = await call(world, id, 'agreementIdentity', {address});
  const {message} = await call(world, id, 'agreementDelegation', {delegationSignature: walletSignature(world, delegation.message)});
  return {presentationSignature: walletSignature(world, message)};
}

export const call = (world, id, member, request = {}) => world.service[member]({operationId: id, token: world.readers.token(id), ...request});
/** The buyer's approval through the real challenge; the client then hands the payment out. `signer` signs in place of the wallet. */
export async function approve(world, id, signer = world.wallet) {
  const challenge = await call(world, id, 'issueApprovalChallenge', {address: world.wallet.address});
  world.counts.signatures += 1;
  return call(world, id, 'approve', {challengeId: challenge.challengeId, signature: `0x${signer.sign(Buffer.from(challenge.message, 'utf8')).toString('hex')}`});
}
/** The service of a held client on the same store: readers only, and each one checks the handoff value. */
export const heldService = world => client.createPurchaseService({...world.factories.createPurchaseService.options, passiveOnly: true});
export const READ_BACK = {bundle: {buyerCopyReadBack: true}};
/** Setup: another saved stage of the protocol, by the client's own transition. */
export function setStage(world, id, stage, more = {}) {
  const {status, state} = world.readers.operation(id);
  world.ops().transition(id, status, status, {state: {protocol: {...state.protocol, stage, ...more}}, event: 'setup'});
}
export const releaseGuard = (world, id) => call(world, id, 'nativePaymentLane', {key: world.lane});
/** Puts the buyer's transfer on the scripted chain and answers its hash. `changes` are other fields of the read answer. */
export function transfer(world, id, {observation = {}, body = {}, content = {}} = {}) {
  const coords = world.store.coordinates.get(id), from = world.wallet.address, hash = sha256Hex(canonicalize({id, observation, body, content}));
  world.native.state.transfers.set(hash, {
    observation: {status: 'included', execution: 'executed', nonce: coords.expectedNonce,
      txHash: hash, payer: from, payee: SELLER.address, amountOs: PRICE.amountOs, blockNumber: 1200, ...observation},
    body: {hash, status: 'confirmed', blockNumber: 1200, content: {from, from_ed25519_address: from, nonce: coords.expectedNonce, ...content}, ...body},
  });
  return hash;
}
export const report = (world, id, txHash) => call(world, id, 'reportWalletResult', {txHash});
/** Takes a purchase in `awaiting_approval` through approval, handoff, guard, transfer and readback. */
export async function pay(world, id) {
  await approve(world, id);
  await releaseGuard(world, id);
  const result = await report(world, id, transfer(world, id));
  world.native.state.nonce += 1;
  return result;
}
