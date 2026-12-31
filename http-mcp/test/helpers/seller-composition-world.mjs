// Buyer sessions with a seller transport, composed from the private parts of src/sdk/switch-on.mjs over the installed client.
// The app, its portal, stores, credentials, session registry, gate, slot, both client factories, both native transports and
// the wallet journal are the real ones. Stand-ins: the node and the seller (both scripted here), the Listing verifier, and
// the client's chain readbacks of an Agreement, a commitment and payment evidence. Nothing reaches a network, and production
// holds stay as shipped: the test facade enters the gate behind them.
// The hooks below must be in place before any module they change loads, so this file imports the rest with `await import`.
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';

const state = 'globalThis.testSellerComposition';
const SWITCH_ON = new URL('../../src/sdk/switch-on.mjs', import.meta.url).href;
// The client's name for a wallet handoff of the Agreement anchor create embedded in its session.
const EMBEDDED_CREATE = 'embedded-storage-anchor-create';
const PRIVATE_PARTS = 'createBuyerSessions, sessionBuilder, buyerResolver, createSellerActionGate, createProtocolSlot, createPassiveReaders, sellerSessionInputs, effectBoundary, sellerSessionParts, createDelegatedCommandsFor';
const CONNECTOR = `export const createSellerHttpsConnector = () => ({ send: (request) => ${state}.send(request) });`;
// [the client module that imports, the module it imports, what it gets in place of that module's own export].
const SEAMS = [
  ['protocol-purchases', 'seller-https-connector', CONNECTOR],
  ['endpoint-proof', 'seller-https-connector', CONNECTOR],
  ['protocol-purchases', 'buyer-chain-readback', `export const createBuyerChainReadback = () => Object.fromEntries(
    ['readCommitment', 'readDeliverable', 'readDeliveryEvidence'].map((name) => [name, (request) => ${state}[name](request)]));`],
  ['protocol-purchases', 'purchase-protocol', `export const exchangeAgreement = (request) => ${state}.exchangeAgreement(request);`],
  ['protocol-purchases', 'native-payment-evidence-consumer', `export const nativePaymentEvidenceConfig = (value) => {
    const found = actual.nativePaymentEvidenceConfig(value);
    return found && { ...found, readEvidence: (request) => ${state}.readEvidence(request) };
  };`],
  ['native-agreement-payment-consumer', 'seller-sr2-agreement-consumer', `export const createSellerSr2AgreementAnchor = () => ({
    readAgreement: (request) => ${state}.readAgreement(request), recheckAgreement: async () => ({ disposition: 'present' }) });`],
];

registerHooks({
  resolve(specifier, context, nextResolve) {
    const found = nextResolve(specifier, context);
    const seam = SEAMS.find(([importer, imported]) => context.parentURL?.endsWith(`/src/dacs/${importer}.mjs`) && found.url.endsWith(`/src/dacs/${imported}.mjs`));
    if (!seam) return found;
    const actual = JSON.stringify(found.url);
    return { url: `data:text/javascript,${encodeURIComponent(`export * from ${actual}; import * as actual from ${actual}; ${seam[2]}`)}`, format: 'module', shortCircuit: true };
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    return url === SWITCH_ON ? { ...loaded, source: `${loaded.source}\nexport { ${PRIVATE_PARTS} };\n` } : loaded;
  },
});

const { canonicalize, contentHash, demosSignedTransactionProofHash, deriveFixedPriceAgreement, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName, sha256Hex, signedBytes,
  signFixedPriceAgreement } = await import('@kynesyslabs/dacs');
const wire = await import('@kynesyslabs/dacs/wire');
const client = await import('@kynesyslabs/dacs-client');
const { admitTp1Authority, createKeylessPurchaseSource, createNodeAuthorityCapability, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
// The same module the installed factories check their native capabilities against, and the lane keys beside it.
const native = await import(new URL('./devnet-native-transport.mjs', import.meta.resolve('@kynesyslabs/dacs-client/node-wallet')));
const { walletLane, walletLaneKey } = await import(new URL('./wallet-lane.mjs', import.meta.resolve('@kynesyslabs/dacs-client/node-wallet')));
const { createBuyerSessions, sessionBuilder, buyerResolver, createSellerActionGate, createProtocolSlot, createPassiveReaders, sellerSessionInputs, effectBoundary, sellerSessionParts, createDelegatedCommandsFor } = await import(SWITCH_ON);
const { endpointProofFor } = await import('../../src/sdk/seller-transport-inputs.mjs');
const { withWithdrawalGuard } = await import('../../src/sdk/approval-withdrawal.mjs');
const { createRecoveryRows } = await import('../../src/sdk/purchase-recovery.mjs');
const { PURCHASE_SERVICE_ACTIVE } = await import('../../src/sdk/activation-seams.mjs');
const { createPortalRouter } = await import('../../src/portal/routes.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../../src/portal/agreement-create-routes.mjs');
const { purchaseStore } = await import('../../src/store/database.mjs');
const { createRelayAccess } = await import('../../src/wallet/relay-access.mjs');
const { PURPOSES } = await import('../../src/wallet/challenges.mjs');
const { BUYER_MANDATE_CAP_OS } = await import('../../src/sdk/native-session-capabilities.mjs');
const { claimForAddress } = await import('../../src/wallet/demos-signature.mjs');
const { startHarness } = await import('./harness.mjs');
const { signedPayment } = await import('./paid-readback-world.mjs');
const { NODE_ORIGIN, TRANSPORT_AUTHORITY, tp1Node } = await import('./switch-on-world.mjs');
const { createEphemeralWallet } = await import('../fixtures/wallet.mjs');
const { fixtureListing } = await import('../fixtures/listings.mjs');

export { client, effectBoundary, sellerSessionInputs, sellerSessionParts };
export const MINUTE = 60_000;
// Ahead of any wall clock that runs these tests, so a check against the later of the two clocks reads this one.
export const START = Date.UTC(2096, 0, 1);
export const SELLER_ORIGIN = 'https://seller.example.test';
export const FEE_CAPS = Object.freeze({ receiptFeeCeilings: Object.freeze({ payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }), buyerMandateCapOs: '100000000000' });
export const FIXED_TEXT = Object.freeze({ kind: 'fixed-text' });
const RPC = `${NODE_ORIGIN}/`;
const RECORD = wire.TP1_APPROVED_IDENTITY_RECORD;
const HANDOFF_LIFETIME = 24 * 60 * MINUTE;
const SESSION = wire.DACS_SELLER_SESSION_PATHS;
const DISCOVERY_PATH = '/.well-known/dacs-seller.json';
// The service methods a gated action, a begin action, prepare or the page's automatic recheck can reach.
const RECORDED = [...PURCHASE_SERVICE_ACTIVE, 'agreementBeginRequest', 'agreementBeginAccept', 'verifyDeal'];

export const digest = (value) => sha256Hex(canonicalize(value));
export const iso = (ms) => new Date(ms).toISOString();
const base64url = (value) => Buffer.from(value).toString('base64url');

// The Listing `seller` signs for its public endpoint, valid around `now`.
function signedListing(seller, now) {
  const { signature, ...fixture } = fixtureListing(seller, { now });
  const listing = { ...fixture, seller: { ...fixture.seller, publicEndpoint: SELLER_ORIGIN } };
  return { ...listing, signature: { ...signature, value: base64url(seller.signBytes(signedBytes('dacs-listing:v1:', contentHash(listing)))) } };
}

/** A promise with its own `resolve`, and `reached`, which resolves at the first `take()`. */
export function gateway() {
  let release, arrived;
  const released = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { arrived = resolve; });
  return { reached, release, take: () => { arrived(); return released; } };
}

/**
 * Starts the world on test `t`, which closes it. Live inputs a test may set: `clock`, `stop`, `local` (the node connection
 * the sessions then read), `sale` (answers the Listing verifier in place of the seller's current Listing), `policy` (an expiry
 * in place of the session's own policy), `atFees` (runs before each network fee answer), `resolve` (changes what the delegated resolver returns), `answer` (the seller's command answer),
 * `atEntry` (runs inside the action, before the service) and `connecting` (runs before a seller request's own last checks).
 * What it observed: `trace` (gate reads, verifications, policy checks and service entries in order), `queries` (each Listing
 * verification with its wallet and result), `entries` (each service call with its arguments, scope and outcome), `lookups`
 * (each delegated resolution), `policies` (each policy call, by the gate or the client), `sends` (each seller request), `factory` (each protocol factory call and its protocol) and
 * `forbidden` (calls of a member no test may reach). With `automaticRecheck` the page's `auto/recheck` route is mounted over
 * the composition's own reader; `reserved` then lists each recovery reservation.
 * With `relayed` the buyer's payment source is the client's keyless one, which sends nothing, and a stand-in answers for the relay
 * whether it took a signed payment: `'signed'` once `pay` sent it, else `'unsigned'`; `laneAsked` lists each question. A payment
 * handed to the page then gets the app's own relay capability, and its payment grant in the same transaction, as in the app.
 */
export async function sellerComposition(t, { automaticRecheck = false, relayed = false, recoverable = false } = {}) {
  const world = { clock: START, stop: false, local: null, sale: null, policy: null, resolve: null, answer: null, atEntry: null, atFees: null, connecting: null, nonce: 0, silent: false,
    trace: [], queries: [], entries: [], lookups: [], policies: [], sends: [], factory: { calls: [], protocols: [], fault: null }, forbidden: [], transfers: new Map(), laneAsked: [] };
  globalThis.testSellerComposition = world;
  const now = () => world.clock, stopped = () => world.stop;
  const closers = [];
  const tell = (event) => { if (!world.silent) world.trace.push(event); };
  const forbid = (name) => () => { world.forbidden.push(name); throw new Error(`TEST-forbidden ${name}`); };

  // The grant row is the one that the app's signed admission saves for a payment it hands out; no wallet request signed it yet.
  function grantingRelay(db) {
    const { mint } = createRelayAccess({ db, now });
    const grant = db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
      SELECT ?, o.id, o.account_id, c.from_address, 'pay', c.payload_hash, 'handoff', ? FROM operations o JOIN write_coordinates c ON c.operation_id = o.id WHERE o.id = ?`);
    return { mint(input) {
      const relay = mint(input);
      if (grant.run(relay.capabilityHash, Date.parse(relay.expiresAt), input.operationId).changes !== 1) throw new Error('TEST-no-payment-to-grant');
      return relay;
    } };
  }

  const facade = {};
  const h = await startHarness({ env: automaticRecheck ? { DACS_PORTAL_AUTO_ADVANCE: 'on' } : {}, appOptions: { ...((relayed || recoverable) && { now }), routerFactories: { agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter,
    portal: (inputs) => createPortalRouter(world.portalInputs = { ...inputs, now, purchases: facade, ...(relayed && { relayAccess: grantingRelay(inputs.db) }) }) } } });
  t.after(async () => {
    const errors = [];
    for (const close of [...closers.reverse(), () => h.close()]) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  });
  const { accounts, ops, challenges, coordinates } = h.app.services, { db } = h.app;

  const node = tp1Node();
  const fetchImpl = (input, init) => world.nodeAnswer?.(JSON.parse(init.body).params[0]) ?? node.fetch(input, init);
  const owner = createNodeTransportOwner({ endpoint: RPC, transportAuthority: TRANSPORT_AUTHORITY, fetchImpl });
  closers.push(() => owner.close());

  const seller = createEphemeralWallet(), sellerSession = createEphemeralWallet();
  const listing = signedListing(seller, START), pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const saleOf = (overrides = {}) => ({ transactable: true, disposition: 'verified', checks: [], evidence: { chainMode: 'public-chain-read' }, ...pin,
    anchor: { kind: 'storage-program', locator: `stor-${pin.contentHash.slice(0, 40)}` }, seller: seller.claim, payee: seller.address,
    price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' }, listing, ...overrides });
  Object.assign(world, { h, db, ops, accounts, coordinates, node, owner, seller, sellerSession, listing, pin, saleOf });

  // The seller's own view of the profile; it signs discovery documents and command answers.
  const local = owner.currentLocal();
  const sellerBinding = await wire.bindTp1Profile({ record: RECORD, local, readAuthority: async (scope) => ({ local: { ...scope.local }, chainIdentity: RECORD.chainIdentity,
    provenance: 'TEST-seller', sessionId: scope.sessionId, participants: scope.participants.map((claim) => ({ claim, profile: sellerBinding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })) }) });
  const signer = { claim: seller.claim, sign: (bytes) => seller.signBytes(bytes) };

  const tracedOps = { ...ops, get(...args) { tell('read'); return ops.get(...args); }, getByHandoff(...args) { tell('read'); return ops.getByHandoff(...args); } };
  // The shipped resolver also asks the client whether an ended link still reads; here the session's own service answers that itself.
  const buyerFor = buyerResolver({ ops: tracedOps, accounts, now, readback() {} });
  const build = sessionBuilder(buildSession);
  // The sessions of the shipped composition, with no session source to dispose of: this world's journals close with it.
  const sessions = createBuyerSessions({ live: ({ accountId, wallet, link }) => accounts.walletOwner(wallet) === accountId && accounts.walletLinkGeneration(wallet) === link,
    linkOf: accounts.walletLinkGeneration, shuttingDown: () => false, dispose: async () => {}, build });
  const gate = createSellerActionGate({ db, ops: tracedOps, accounts, now, buyerFor, open: sessions.open, lookup: sessions.lookup, stopped });
  const buildProtocolForBuyer = createProtocolSlot({ sessionOf: gate.sessionOf, createProtocolPurchases(...args) {
    world.factory.calls.push(args);
    if (world.factory.fault) throw world.factory.fault;
    const protocol = client.createProtocolPurchases(...args);
    world.factory.protocols.push(protocol);
    return protocol;
  } });
  const config = { ...h.config, demAmountEncoding: 'os-string', purchaseLimits: { maxUnpaidPerAccount: 99, maxUnpaidPerWallet: 99, maxStartsPerHour: 99 } };
  Object.assign(world, { gate, sessions, build, buildProtocolForBuyer, bound: [] });

  // An enabled app that a test runs over the same files keeps one journal there, which the sessions here then share.
  const journals = new Map(), shared = join(h.dataDir, 'wallet-journal.sqlite');
  function journalOf(wallet) {
    if (!journals.has(wallet)) {
      const journal = openDurableWalletJournal(existsSync(shared) ? { path: shared, mode: 'open' } : { path: join(h.dataDir, `seller-composition-${journals.size}.sqlite`), mode: 'create' });
      journals.set(wallet, journal);
      closers.push(() => journal.close());
    }
    return journals.get(wallet);
  }

  // Runs `read` without leaving a mark in the trace; `observe` answers null for a refusal.
  function quietly(read) {
    const { silent } = world;
    world.silent = true;
    try { return read(); } finally { world.silent = silent; }
  }
  function observe(read) {
    try { return quietly(read); } catch { return null; }
  }
  // Set while a session's service runs, which tells the client's own policy call from the gate's.
  const serving = new AsyncLocalStorage();

  async function verify(wallet, query) {
    const asked = { wallet, query, result: null };
    world.queries.push(asked);
    tell('verify');
    asked.result = world.sale ? await world.sale(query, wallet) : saleOf();
    tell('verified');
    return asked.result;
  }

  // The composition's own resolver of one buyer session. Each call is recorded with what it learned from the gate.
  function resolverFor(record, isCurrent) {
    let lookup;
    const delegatedCommandsFor = createDelegatedCommandsFor({ record, ops, accounts, isCurrent,
      isBuyerRecovery(asked) { lookup.recovering = gate.isBuyerRecovery(asked); return lookup.recovering; },
      readVerifiedSeller(asked) { lookup.captured = quietly(() => gate.readVerifiedSeller(asked)); return lookup.captured; } });
    return (operation) => {
      lookup = { operationId: operation.id, recovering: false, captured: null };
      world.lookups.push(lookup);
      const found = delegatedCommandsFor(operation);
      return world.resolve ? world.resolve(found) : found;
    };
  }

  // The relay's answer for one purchase's payment, by the operation ids `pay` sent for.
  const relaySigned = new Set();
  function signedLane({ operationId, kind }) {
    world.laneAsked.push({ operationId, kind });
    if (kind !== 'native' || typeof operationId !== 'string') throw new TypeError('TEST-unknown-lane-question');
    return relaySigned.has(operationId) ? 'signed' : 'unsigned';
  }

  /** The slot's input for one buyer session, each member built here and none by the slot. */
  async function slotInputs(accountId, wallet, isCurrent = () => true, tieJournal) {
    const claim = claimForAddress(wallet), { owner } = world;
    const binding = await wire.bindTp1Profile({ record: RECORD, local: owner.currentLocal(), readAuthority: client.createAuthorityReader({
      authority: createNodeAuthorityCapability({ owner, claim: () => claim }), identityRecord: RECORD, claim: () => claim, listings: { isRegistered: (asked) => asked === seller.claim },
      purchases: { findByJobId: (jobId) => ops.findByJobId(jobId) },
      participantImplementations: { entriesFor: async (asked) => [{ claim: asked, profile: binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple, evidence: 'TEST-enrollment', revoked: false }] } }) });
    const currentLocal = () => world.local ?? owner.currentLocal();
    const admission = { binding, currentLocal }, authority = await admitTp1Authority(admission), journal = journalOf(wallet);
    tieJournal?.({ owner, authority, binding, journal, buyer: claim });
    const listingVerifier = gate.sessionVerifier({ verify: (query) => verify(wallet, query) }, { accountId, wallet, admission });
    const transport = { expected: { network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion, endpoint: RPC, transportAuthority: TRANSPORT_AUTHORITY },
      transportOwner: owner, journal, fetchImpl, now, fallback: { blockZeroUnavailable: 'literal-error', documentation: RECORD.provenance.documentation },
      blockZeroErrorEnvelope: native.DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE, blockOneLayout: native.DEVNET_NODE2_BLOCK_LAYOUT, reviewedBlockTwoHash: native.TP1_REVIEWED_BLOCK_TWO_HASH,
      boundary: Object.fromEntries(['holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication', 'signerFor'].map((name) => [name, forbid(`native ${name}`)])) };
    const agreement = relayed ? (await createKeylessPurchaseSource({ admission, owner, journal, stopped, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS })).sourceCapability
      : native.createDevnetAgreementTransport(transport);
    closers.push(() => agreement.close());
    const settlement = native.createDevnetSettlementTransport({ ...transport, authorityBinding: binding, settlementPublication: { policy: native.DEVNET_SETTLEMENT_POLICY,
      artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority } });
    closers.push(() => settlement.close());
    const boundary = effectBoundary({ binding, currentLocal, stopped, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
    const { sessionPolicyFor: sessionPolicy, approvalReaderFor } = sellerSessionInputs({ db, accountId, wallet, admission, now, readVerifiedSeller: gate.readVerifiedSeller });
    // The session's one policy, for the gate and the client; its reads leave no mark in the trace.
    const sessionPolicyFor = (operation) => {
      const by = serving.getStore() ? 'client' : 'gate';
      world.policies.push(by);
      if (by === 'gate') tell('policy');
      return world.policy ? Object.freeze({ expiresAt: world.policy(operation) }) : quietly(() => sessionPolicy(operation));
    };
    const transportOptions = { authority, binding, sessionPolicyFor, endpointProofFor: (operation) => { world.forbidden.push('endpointProofFor'); return endpointProofFor(operation); },
      effectBoundary: { signerFor: () => { world.forbidden.push('signerFor'); return boundary.signerFor(); } }, delegatedCommandsFor: resolverFor({ accountId, wallet, admission, approvalReaderFor }, isCurrent) };
    const reader = agreement.chainReader();
    const chain = { network: RECORD.network, pinnedIdentity: RECORD.chainIdentity, networkIdentity: async () => ({ identity: RECORD.chainIdentity, mode: 'public-chain-read' }),
      getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => { await world.atFees?.(); return 1n; }, getAddressNonce: async () => world.nonce, observePurchaseTransfer: reader.observePurchaseTransfer,
      observeTransfer: reader.observeTransfer, getTransaction: reader.getTransaction, findTransferAtNonce: reader.findTransferAtNonce, broadcastTransaction: forbid('broadcastTransaction') };
    const bridge = Object.fromEntries(['anchor', 'resume', 'verifyReceipt'].map((name) => [name, forbid(`bridge ${name}`)]));
    const dacsProtocol = { walletAgreement: { bridgeFor: () => bridge, rpcUrl: RPC, network: RECORD.network, journal, sourceCapability: agreement },
      sellerTransport: client.createSourceDemoSellerTransport(transportOptions), nativeSellerCommitment: client.createDevnetNativeCommitmentCapability({ authority, binding }),
      nativeAgreementPayment: agreement, nativePaymentEvidence: client.createNativePaymentEvidenceConsumer({ rpcUrl: RPC, sourceCapability: settlement, fetchImpl, now }),
      demDeliveryContext: client.createDemDeliveryContextRouteCaller({ authority, binding }),
      nativeDemDelivery: client.createNativeDemDeliveryCapability({ authority, binding, submit: forbid('submit'), reconcile: forbid('reconcile'), read: forbid('read'), verifyReceipt: forbid('verifyReceipt') }),
      ...(relayed && { signedLane }) };
    const buyerAccess = { assertWallet(asked) { if (asked !== wallet) throw new Error('TEST-another-wallet'); } };
    const options = { accountId, wallet, admission, stopped, chain, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, db, store: purchaseStore, ops, coordinates, now, fetchImpl,
      buyerAccess, ...FEE_CAPS, dacsProtocol, listingVerifier, service: FIXED_TEXT };
    return { options, transportOptions, sessionPolicyFor, approvalReaderFor, journal, agreement };
  }

  async function buildSession({ accountId, wallet, key }) {
    const inputs = await slotInputs(accountId, wallet, key.current, recoverable ? key.tieJournal : undefined);
    if (!key.current()) throw new client.OperationError('not_found', 'operation not found');
    const { admission, listingVerifier: verifier, chain, feeCeilingOs } = inputs.options;
    // A restart can use this approval only with the same durable journal and the enabled app's fee limits.
    if (recoverable) Object.assign(inputs.options, { buyerMandateCapOs: BUYER_MANDATE_CAP_OS,
      receiptFeeCeilings: { payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs } });
    const protocol = buildProtocolForBuyer(inputs.options);
    const service = client.createPurchaseService({ db, config, ops, coordinates, accounts, chain, challenges, now, logger: null, store: purchaseStore, purposes: PURPOSES,
      admission, verifier, protocol, stopped, feeCeilingOs });
    const recorded = Object.fromEntries(RECORDED.map((action) => [action, async (args) => {
      const operation = args.operationId && ops.get(accountId, args.operationId), asked = { operation, binding: admission.binding };
      const entry = { action, wallet, args, recovering: gate.isBuyerRecovery(asked), captured: operation ? observe(() => gate.readVerifiedSeller(asked)) : null };
      world.entries.push(entry);
      tell(action);
      await world.atEntry?.(entry);
      try {
        entry.result = await serving.run(true, () => service[action](args));
        return entry.result;
      } catch (error) {
        entry.error = error;
        throw error;
      }
    }]));
    const session = { ...inputs, accountId, wallet, protocol, binding: admission.binding, admission, verifier, service: { ...service, ...recorded } };
    world.bound.push(session);
    return session;
  }

  // The purchase calls as the enabled facade makes them behind its holds: the caller's own buyer, then the shared dispatch.
  const settled = (accountId, wallet) => {
    const service = sessions.settled(accountId, wallet);
    if (!service) throw new client.OperationError('not_found', 'operation not found');
    return service;
  };
  const buyerOf = ({ accountId, terms }) => settled(accountId, terms.buyer.wallet);
  Object.assign(facade, { status: (accountId, id) => buyerOf(ops.get(accountId, id)).status(accountId, id, ops.handoffTokenFor(id)),
    portalEvidence: (operation) => buyerOf(operation).portalEvidence(operation.id, ops.handoffTokenFor(operation.id)), planRunning: (operation) => buyerOf(operation).planRunning(operation),
    portalOperation(operationId, token) {
      const { accountId, wallet } = buyerFor({ operationId, token });
      return settled(accountId, wallet).portalOperation(operationId, token);
    } });
  const dispatch = (through) => async (action, args) => {
    const { accountId, wallet } = buyerFor(args, action);
    return through({ accountId, wallet, action, args });
  };
  const act = dispatch(gate.dispatchBuyerAction);
  for (const action of PURCHASE_SERVICE_ACTIVE) facade[action] = (args) => act(action, args);
  // As the shipped facade does, an approval and a payment handout refuse a withdrawn purchase first.
  for (const action of ['approve', 'prepareHandoff']) {
    facade[action] = async (args) => withWithdrawalGuard({ db, accountId: quietly(() => buyerFor(args)).accountId, operationId: args.operationId, invoke: () => act(action, args) });
  }
  if (automaticRecheck) {
    world.reserved = [];
    facade.verifyDeal = createPassiveReaders({ ops: tracedOps, accounts, now, open: sessions.open, lookup: sessions.lookup, settled: sessions.settled, tokens: new WeakMap(), off: {}, held: new Map(),
      buildReader: () => ({ verifyDeal: forbid('passive verifyDeal') }), admitEffect: (effect) => { world.reserved.push(effect); },
      dispatchRecheck: gate.dispatchBuyerRecheck }).readers.verifyDeal;
  }
  Object.assign(world, { facade, slotInputs, begin: dispatch(gate.dispatchBuyerBegin) });

  /** Links a new wallet to a new account and opens its session. */
  world.buyer = async () => {
    const wallet = createEphemeralWallet();
    const { id: accountId } = accounts.loginWithWallet({ address: wallet.address, challengeId: `TEST-link-${wallet.address}` });
    await sessions.open(accountId, wallet.address);
    return { accountId, wallet };
  };
  world.sessionOf = ({ accountId, wallet }) => sessions.lookup(accountId, wallet.address);
  world.unlink = ({ wallet }) => db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet.address);
  /** Ends the buyer's session by unlinking the wallet, links it again and opens a new session. */
  world.reopen = async (buyer) => {
    const before = world.sessionOf(buyer), { accountId, wallet: { address } } = buyer;
    world.unlink(buyer);
    sessions.lookup(accountId, address);
    accounts.linkWallet({ accountId, address, challengeId: `TEST-relink-${address}` });
    await sessions.open(accountId, address);
    return { before, after: world.sessionOf(buyer) };
  };

  let orders = 0;
  const recovery = relayed && createRecoveryRows({ db, now });
  /** Prepares a real purchase of the seller's Listing for `buyer`, its handoff open well past the approval window. */
  world.order = async (buyer, { key = `TEST-order-${++orders}` } = {}) => {
    const { operation, approvalUrl } = await facade.prepare({ accountId: buyer.accountId, listingId: pin.listingId, version: pin.version, seller: seller.claim, idempotencyKey: key,
      walletAddress: buyer.wallet.address, protocol: 'dacs-sr2-wallet-agreement' });
    db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(iso(START + HANDOFF_LIFETIME), operation.id);
    if (recovery && !recovery.get(operation.id)) recovery.create({ operationId: operation.id, accountId: buyer.accountId,
      wallet: buyer.wallet.address, accounts, currentBindingDigest: () => digest(buyer.wallet.address) });
    return { id: operation.id, buyer, approvalUrl, args: { operationId: operation.id, token: ops.handoffTokenFor(operation.id) } };
  };
  world.row = ({ id, buyer }) => ops.get(buyer.accountId, id);
  /** Saves `protocol` members, and any other `columns`, on the order's row, as a later step of the client would have. */
  world.save = (order, protocol, columns = {}) => {
    const { state: saved } = world.row(order);
    const values = { ...columns, state: JSON.stringify({ ...saved, protocol: { ...saved.protocol, ...protocol } }) };
    db.prepare(`UPDATE operations SET ${Object.keys(values).map((name) => `${name} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(values), order.id);
  };
  /** Runs the two begin steps through the gate, the wallet signing the begin message. */
  world.begun = async (order) => {
    const { wallet } = order.buyer;
    const { message } = await world.begin('agreementBeginRequest', { ...order.args, address: wallet.address });
    return world.begin('agreementBeginAccept', { ...order.args, buyerProofSignature: base64url(wallet.signBytes(message)) });
  };
  // What the chain and the seller hold for each purchase, by job id.
  const jobs = new Map();
  world.jobOf = (order) => jobs.get(world.row(order).terms.protocol.jobId);
  /** Takes the order past begin to its signed Agreement: both parties' signatures, the wallet's delegation, the command capability and the verified CREATE, sent with the account number `createNonce`. */
  world.agreed = async (order, { createNonce = 1 } = {}) => {
    await world.begun(order);
    const { terms, state: { protocol: { sessionBegin } } } = world.row(order), { jobId } = terms.protocol, { wallet } = order.buyer;
    const { scope, approvalSnapshot } = sessionBegin, { expiresAt } = scope;
    const party = (claim) => ({ identityBundle: { bundleVersion: '1', presentedBy: claim, presentedAt: START, claims: [{ ref: claim }], presentation: { kind: 'per-claim', signatures: [{ ref: claim, signature: 'TEST-identity' }] } },
      vetRecordRef: { anchor: { kind: 'storage-program', locator: `TEST-vet-${claim}` }, contentHash: digest(claim) } });
    const signature = (by) => ({ party: by.claim, algorithm: 'ed25519', sign: async (bytes) => by.signBytes(bytes) });
    const agreement = await signFixedPriceAgreement(deriveFixedPriceAgreement({ jobId, verifiedListing: { disposition: 'verified', listing, pin }, buyer: party(wallet.claim), seller: party(seller.claim),
      selectedRail: listing.acceptedRails[0], payoutBindings: [{ railId: 'demos-native:DEM', phaseIndex: 2, payeeAddress: seller.address }], generatedAt: sessionBegin.challengeScope.generatedAt }), signature(wallet), signature(seller));
    const agreementHash = contentHash(agreement), logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
    const content = { from: wallet.address, to: 'stor-agreement',
      transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
      gcr_edits: Array.from({ length: 2 }, () => ({ type: 'balance', operation: 'remove', account: wallet.address, amount: '1000000000' })),
      data: ['storageProgram', { metadata: { logicalAddress, artifactKind: 'Agreement' } }] };
    const create = { hash: sha256Hex(JSON.stringify(content)), content, signature: { type: 'ed25519', data: '00' } };
    const receiptOf = ({ address, hash, writer, txHash, nonce, proofHash }) => ({ receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', logicalAddress: address, contentHash: hash,
      nativeAddress: `stor-${txHash.slice(0, 40)}`, transactionRef: { kind: 'demos-storage-program', value: txHash }, writer, nonce, state: 'finalized', observationDisposition: 'established', observedAt: START,
      blockRef: { id: digest(txHash), height: '1', timestamp: START }, evidence: { kind: 'demos-bft-write-proof-v1', value: base64url(canonicalize({ proofVersion: '1', chainIdentity: RECORD.chainIdentity, writer, operation: 'create',
        signedTransactionHash: proofHash, finalityProofHash: digest(txHash), nativeRead: { programName: logicalToStorageProgramName(address), valueHash: hash, observedAt: START } })) } });
    const anchorReceipt = receiptOf({ address: logicalAddress, hash: agreementHash, writer: wallet.claim, txHash: create.hash, nonce: String(createNonce), proofHash: demosSignedTransactionProofHash(create) });
    const committedAt = START, record = { finalityCommitmentVersion: '1', jobId, agreementHash, listingRef: pin, parties: [wallet.claim, seller.claim], pattern: 'fixed-price', createdAt: committedAt };
    const address = finalityCommitmentAddress(jobId), txHash = digest(record);
    const commitment = { address, ref: { anchor: { kind: 'storage-program', locator: address }, contentHash: digest(record), signer: seller.claim }, contentHash: digest(record), signer: seller.claim, committedAt };
    const anchored = { record, nativeAddress: `stor-${txHash.slice(0, 40)}`, anchorTxRef: { kind: 'storage-program', address, writeTxHash: txHash },
      anchorReceipt: receiptOf({ address, hash: digest(record), writer: seller.claim, txHash, nonce: '1', proofHash: txHash }) };
    const evidence = receiptOf({ address: `dacs4:settlement:${jobId}`, hash: digest('TEST-evidence'), writer: seller.claim, txHash: digest(jobId), nonce: '2', proofHash: digest(jobId) });
    const job = { committable: true, commitment, anchored, anchorReceipt, evidence, sellerReceipt: { agreementHash, reservedMaximumOs: '2500003000' },
      agreement: { agreement, agreementHash, agreementRef: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: agreementHash }, anchorReceipt } };
    jobs.set(jobId, job);
    const { journal } = world.sessionOf(order.buyer);
    await journal.put(`sr2/adapter/TEST-${jobId}`, { stage: 'verified', authorizationProfile: EMBEDDED_CREATE, logicalAddress, writer: wallet.claim, transactionHash: create.hash, hash: agreementHash, authorizedTransaction: create });
    const lane = walletLane({ network: RECORD.network, chainIdentity: RECORD.chainIdentity, address: wallet.address });
    await journal.put(walletLaneKey(lane), { lane, stage: 'broadcast-accepted', nonce: createNonce, hash: create.hash, signedTransaction: { hash: create.hash, content: { from: wallet.address, nonce: createNonce } } });
    world.nonce = createNonce;
    const payload = { version: '1', kind: 'seller-session-delegation', buyer: wallet.claim, sessionPublicKey: sellerSession.address.slice(2), seller: seller.claim, listingPin: pin, jobId, notBefore: START - 30_000, expiresAt, profile: sellerBinding.profile };
    const sessionDelegation = { payload, signature: base64url(wallet.signBytes(await wire.sellerSessionDelegationSigningBytes(payload, sellerBinding, local))) };
    world.save(order, { stage: 'agreement-signing', planned: { plan: { agreementHash }, draft: agreement, anchorAddress: logicalAddress }, signatures: { agreement: 'TEST-retained-contribution' }, sessionDelegation,
      sessionCommandCapability: { token: 'TEST-cap', scope, generation: 1, expiresAt }, agreementBinding: { agreementHash },
      sessionBegin: { ...sessionBegin, approvalSnapshot: { ...approvalSnapshot, signedRev: digest(sessionDelegation) } } });
    return job;
  };
  /** Takes the order past its Agreement to a saved seller commitment, by the real submit step. */
  world.committed = async (order, options) => {
    const job = await world.agreed(order, options);
    await facade.agreementSubmit(order.args);
    return job;
  };
  /** Takes the order past its commitment and the wallet's approval to a payment handoff with saved coordinates. */
  world.handedOff = async (order, options) => {
    const job = await world.committed(order, options), { wallet } = order.buyer;
    const { challengeId, message } = await facade.issueApprovalChallenge({ ...order.args, address: wallet.address });
    await facade.approve({ ...order.args, challengeId, signature: wallet.signHex(message) });
    return job;
  };
  /** Sends the handed-off payment, as the wallet journal keeps it: the node answers it as `state` until `transfers` says otherwise. Returns its hash. */
  world.pay = async (order, state = 'pending') => {
    const { from, target, amountOs, payload, expectedNonce: nonce } = coordinates.get(order.id), { journal, agreement } = world.sessionOf(order.buyer);
    let signedTransaction;
    if (recoverable) signedTransaction = signedPayment({ wallet: order.buyer.wallet, payee: target, amountOs, nonce });
    else {
      // Sign the handed-off payload with the wallet's balance and nonce edits.
      const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
      const content = { ...payload.content, from_ed25519_address: from,
        gcr_edits: [edit('balance', 'remove', from, amountOs), edit('balance', 'add', target, amountOs),
          edit('balance', 'remove', from, '1000000000'), edit('nonce', 'add', from, 1)], reference_block: 6 };
      const hash = sha256Hex(JSON.stringify(content)), signature = { type: 'ed25519', data: order.buyer.wallet.signHex(hash).slice(2) };
      signedTransaction = { hash, content, signature };
    }
    const { hash } = signedTransaction, record = { stage: 'broadcast-accepted', hash, nonce, signedTransaction, networkBinding: await agreement.observeBinding() };
    await journal.put(native.nativeWalletLaneKey(agreement.pins, from), record);
    await journal.put(`devnet/native-transfer/${hash}`, record);
    world.transfers.set(hash, { ...signedTransaction, state });
    relaySigned.add(order.id);
    return hash;
  };
  world.nodeAnswer = ({ message, data }) => {
    const answer = (response) => new Response(JSON.stringify({ result: 200, response, require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } });
    const asked = world.transfers.get(data?.hash), blockNumber = 7;
    if (message === 'getTransactionStatus') return answer(asked?.state === 'included' ? { state: 'included', blockNumber } : { state: asked?.state ?? 'unknown' });
    if (message === 'getTxByHash') return answer({ hash: data.hash, content: asked.content, signature: asked.signature, status: 'confirmed', blockNumber });
    if (message === 'getBlockByNumber' && data.blockNumber === blockNumber) {
      return answer({ number: blockNumber, status: 'confirmed', hash: 'd'.repeat(64), content: { ordered_transactions: [...world.transfers].filter(([, { state }]) => state === 'included').map(([hash]) => hash), timestamp: START / 1000 } });
    }
    return undefined;
  };
  world.exchangeAgreement = async ({ draft }) => ({ disposition: 'anchored', result: jobs.get(draft.jobId).agreement });
  world.readAgreement = async ({ logicalAddress }) => {
    const { anchorReceipt: receipt } = [...jobs.values()].find((job) => job.anchorReceipt.logicalAddress === logicalAddress);
    return { disposition: 'present', native: { nativeAddress: receipt.nativeAddress, txRef: { writeTxHash: receipt.transactionRef.value }, receipt } };
  };
  world.readCommitment = async ({ agreement, signedProjection }) => {
    const { committable, commitment, anchored } = jobs.get(agreement.jobId);
    return committable ? { status: 'verified', ...commitment, anchored, ...(signedProjection ? { chainSignedCreate: signedProjection } : {}) } : { status: 'indeterminate', reason: 'TEST-commitment-not-readable-yet' };
  };
  world.readEvidence = async ({ agreement, signedProjection }) => {
    const { evidence } = jobs.get(agreement.jobId);
    return { disposition: 'present', ref: { anchor: { kind: 'storage-program', locator: evidence.logicalAddress }, contentHash: evidence.contentHash }, receipt: evidence, signedProjection };
  };
  /** Posts `body` with the order's token to its portal purchase route, each on its own connection: one kept open could end as it is reused. */
  world.post = async (order, route, body = {}) => {
    const response = await fetch(`${h.origin}/portal/api/purchase/${order.id}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ token: order.args.token, ...body }) });
    return { status: response.status, body: await response.json() };
  };
  /** Forgets what was observed so far. */
  world.forget = () => { for (const seen of [world.trace, world.queries, world.entries, world.lookups, world.policies, world.sends, world.forbidden]) seen.length = 0; };
  /** The effects and the seller requests since the last `forget()`: service calls, seller request paths and forbidden members. */
  world.effects = () => ({ entered: world.entries.map(({ action }) => action), sent: world.sends.map(({ path }) => path), forbidden: [...world.forbidden] });

  // The seller's answers, by path.
  const discovery = async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: new Uint8Array(await wire.signDiscoveryDocument({ format: wire.DACS_SELLER_DISCOVERY_FORMAT,
    profile: sellerBinding.profile, seller: seller.claim, publicEndpoint: SELLER_ORIGIN, transport: [wire.DACS_SELLER_HTTP_V1], listings: [pin], capabilities: wire.TP1_CAPABILITIES,
    ready: true, issuedAt: now(), expiresAt: now() + 10 * MINUTE }, signer, sellerBinding, local)) });
  function begun({ path, origin, parsed, sentBytes }) {
    const { requestId, scope } = parsed, { buyer, jobId, contextScopeHash, listingPin, expiresAt } = scope;
    const request = { requestId, method: 'POST', path, route: path, bodyHash: digest(parsed), wireBodyHash: null, jobId, buyer, seller: seller.claim, listingPin, contextScopeHash,
      agreementHash: null, nonce: null, expiresAt, generation: null };
    const body = canonicalize({ claim: sellerSession.claim, request });
    const answer = { version: '1', seller: seller.claim, endpoint: origin, path, requestId, requestHash: sha256Hex(sentBytes), status: 200, bodyHash: sha256Hex(body), issuedAt: now(), expiresAt: now() + 30_000 };
    const signature = base64url(seller.signBytes(Buffer.from(`dacs-session-answer:v1:${canonicalize(answer)}`)));
    return { status: 200, headers: { 'content-type': 'application/json', 'x-dacs-session-answer': canonicalize({ ...answer, signature }) }, body: Buffer.from(body) };
  }
  // One delegated command: the seller signs the request with the session key it holds and the answer with its own.
  async function commanded({ parsed, headers }) {
    const { requestId, scope, delegation, body: { route, jobId, payload: inner }, bodyHash } = parsed, { buyer, listingPin, contextScopeHash, agreementHash, expiresAt } = scope;
    const reply = world.answer?.(route, headers);
    if (reply?.body) return reply;
    const { status, answer } = reply ?? { status: 200, answer: commandAnswers[route](jobId) };
    const shared = { method: 'POST', path: route, jobId, buyer, seller: seller.claim, listingPin, nonce: base64url(Buffer.alloc(24, 7)), expiresAt };
    const payload = { ...shared, version: '1', kind: 'request', bodyHash: digest(inner), agreementHash: agreementHash ?? contextScopeHash, profile: sellerBinding.profile };
    const signature = base64url(sellerSession.signBytes(Buffer.from(`${wire.DACS_SELLER_HTTP_DOMAINS.request}${canonicalize(payload)}`)));
    const request = { ...shared, requestId, route, bodyHash, wireBodyHash: payload.bodyHash, contextScopeHash, agreementHash, generation: 1 };
    const text = canonicalize({ request, result: { answer } });
    return { status, body: Buffer.from(text), headers: { 'content-type': 'application/json', 'x-dacs-derived-request': base64url(canonicalize({ envelope: { payload, signature, delegation }, request })),
      [wire.DACS_SELLER_HTTP_HEADER]: await wire.signWireResponse(payload, status, text, { signer, binding: sellerBinding, local, purchaseProfile: sellerBinding.profile, now: now() }) } };
  }
  const signedCreate = (name) => canonicalize({ version: `TEST-${name}` });
  const commandAnswers = {
    [wire.DACS_SELLER_HTTP_PATHS.commitments]: (jobId) => ({ status: 'committed', address: finalityCommitmentAddress(jobId), resumed: false, sellerReceipt: jobs.get(jobId).sellerReceipt,
      publicSignedCreates: { [finalityCommitmentAddress(jobId)]: signedCreate('commitment-create') } }),
    [wire.DACS_SELLER_HTTP_PATHS.payments]: () => ({ status: 'payment-evidenced', delivery: { status: 'pending' }, signedProjection: signedCreate('evidence-create') }),
  };
  const answers = { [DISCOVERY_PATH]: discovery, [SESSION.begin]: begun, [SESSION.commands]: commanded };
  world.send = async ({ origin, path, method, body, headers, beforeTransmit }) => {
    try {
      world.connecting?.();
      beforeTransmit?.();
    } catch (cause) {
      throw Object.assign(new Error('TEST-refused-before-the-first-byte', { cause }), { dispatched: false });
    }
    const sentBytes = body && Buffer.from(body), parsed = sentBytes ? JSON.parse(sentBytes) : null;
    world.sends.push({ origin, path, method, parsed });
    return answers[path]({ origin, path, headers, parsed, sentBytes });
  };
  return world;
}
