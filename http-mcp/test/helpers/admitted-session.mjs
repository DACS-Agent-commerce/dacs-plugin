// The admitted-session test world: the enabled app over the fake TP-1 node with its real durable wallet journal,
// recorders around the client's protocol factory, the node-wallet keyless source, the wallet bridge and the evidence
// recorder, and a signed fixture Listing whose seller endpoint is the origin https://seller.example.
//
// It never lifts the purchase hold. openSession prepares a purchase, which needs no lift. A claimed delivery seed throws
// while the hold stands in the process, so a file that needs one imports ./lift-purchase-hold.mjs first and loads this
// module after it.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';
import { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import * as installedNodeWallet from '@kynesyslabs/dacs-client/node-wallet';
import * as installedReceipts from '@kynesyslabs/dacs-client/dacs/sr2-receipts';
import * as installedBridge from '@kynesyslabs/dacs-client/purchase/wallet-bridge';
import * as installedRecorder from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { CREATE_JOURNAL_HEADER } from '../../src/portal/agreement-create-delivery.mjs';
import { canonicalWithPreserved, createLaneView, walletLane } from '../../src/portal/agreement-create-lane.mjs';
import { checkNativeInputs } from '../../src/sdk/native-session-capabilities.mjs';
import { AGREEMENT_PROFILE, purchasePathHeld } from '../../src/sdk/purchase-hold.mjs';
import { sha256Hex } from '../../src/util/ids.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { linkedUser } from './flows.mjs';
import { startHarness } from './harness.mjs';
import { NODE_ORIGIN, accountOf, recoveryRow, routedFetch, saveRow, switchedOn, tp1Node } from './switch-on-world.mjs';
import { TEST_FEE_LIMIT } from './fee-limits.mjs';

// The client exports no subpath for its stop record, so it is loaded by file next to the package entry.
const { bindHostStop } = await import(new URL('./host-stop.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

const HOLD_STANDS = 'this step needs the hold lifted in this test process';
/** The seller's public endpoint in the fixture Listing: an origin with no path. */
export const SELLER_ENDPOINT = 'https://seller.example';
/** The fixture seller and its signed Listing; the buyer's wallet is never the seller's. */
export const SELLER = createEphemeralWallet();
export const LISTING = fixtureListing(SELLER, { publicEndpoint: SELLER_ENDPOINT });
// The client functions each buyer session's native inputs are made with, by the namespace they are read from.
export const NATIVE_FUNCTIONS = {
  root: ['createDevnetNativeCommitmentCapability', 'createNativePaymentEvidenceConsumer', 'createDemDeliveryContextRouteCaller', 'createNativeDemDeliveryCapability'],
  nodeWallet: ['createKeylessEvidenceSource', 'admitTp1Authority'],
  receipts: ['createAuthenticatedReceiptReader'],
};
/** What the terms of a purchase declare when its session holds every native input. */
export const DECLARATIONS = ['transportBinding', 'agreementContext', 'nativeDelivery', 'sellerCommitment', 'nativePayment', 'nativePaymentEvidence', 'sellerTransport'];
// Node messages the double answers; any other one is counted as an attempted write and refused.
const NODE_READS = new Set(['getBlockByNumber', 'getNetworkInfo', 'getNetworkParameters', 'getAddressInfo', 'searchStoragePrograms', 'getAddressNonce', 'getTransactionHistory']);

/** Converts a decimal DEM price string (up to 9 fractional digits) into decimal OS. */
function demToOs(amount) {
  const [whole, frac = ''] = String(amount).split('.');
  assert.ok(/^\d+$/.test(whole) && /^\d{0,9}$/.test(frac), `invalid DEM amount: ${amount}`);
  return String(BigInt(whole) * 1_000_000_000n + BigInt(frac.padEnd(9, '0')));
}

/** The verified result for `offer` (`{ listing, seller, payee }`), as a listing verifier returns it. */
export function verifiedOffer({ listing, seller, payee }) {
  const { amount, currency } = listing.pricing.price;
  return {
    transactable: true,
    listingId: listing.listingId,
    version: listing.listingVersion,
    seller,
    disposition: 'valid',
    checks: [],
    evidence: { chainMode: 'public-chain-read' },
    contentHash: contentHash(listing),
    anchor: 'fixture',
    price: { amount, currency, amountOs: demToOs(amount) },
    payee,
    listing,
  };
}

/** The verified result for `seller` over LISTING, as a listing verifier returns it. */
export function verifiedListing(seller) {
  return verifiedOffer({ listing: LISTING, seller, payee: SELLER.address });
}

/** The world's listing verifier: it answers every asked seller with verifiedListing (or a registered offer) and records each request in `calls`. */
export function fixtureVerifier(calls = [], { getOffer, hooks } = {}) {
  return {
    calls,
    async verify(args) {
      calls.push(args);
      await hooks?.beforeVerify?.(args);
      const offer = getOffer?.();
      let result;
      if (offer && args.listingId === offer.listing.listingId && args.version === offer.listing.listingVersion) {
        result = args.seller === offer.seller
          ? verifiedOffer(offer)
          : { transactable: false, disposition: 'not-found', checks: [{ name: 'directory-summary', ok: false }] };
      } else {
        result = verifiedListing(args.seller);
      }
      await hooks?.afterVerify?.(args, result);
      return result;
    },
  };
}

/** A listing verifier that accepts the fixture seller's Listing and no other, so a buyer session can be opened without saving a purchase. */
export const sellerVerifier = () => ({ verify: async ({ seller }) => (seller === SELLER.claim ? verifiedListing(seller)
  : { transactable: false, disposition: 'not-found', checks: [{ name: 'directory-summary', ok: false }] }) });

/**
 * Returns `base` (a client root namespace) with its session `createProtocolPurchases` changed: with `listingInputs` the
 * session protocol also gets the fixture verifier and a fixed-text service, and with `recheck` it is a frozen copy whose
 * `recheck` is that function, carrying the production stop record. Passive-only protocols are built unchanged.
 */
export function sessionProtocolClient(base, { listingInputs = false, recheck } = {}) {
  return { ...base, createProtocolPurchases(options) {
    if (options.passiveOnly === true) return base.createProtocolPurchases(options);
    const protocol = base.createProtocolPurchases(listingInputs ? { ...options, listingVerifier: fixtureVerifier(), service: { kind: 'fixed-text' } } : options);
    return recheck ? bindHostStop(Object.freeze({ ...protocol, recheck }), options.stopped) : protocol;
  } };
}

function listingVerifierOption(value, calls, extra) {
  if (value === undefined) return { listingVerifierFactory: () => fixtureVerifier(calls, extra) };
  if (value === null) return {};
  if (typeof value === 'function') return { listingVerifierFactory: value };
  throw new TypeError('listingVerifierFactory is a function, null or absent');
}

// The node double with the storage index and nonce reads the wallet bridge makes; `writes` lists any other message.
function worldNode(node) {
  const answer = node.fetch;
  node.writes = [];
  node.fetch = async (input, init) => {
    const { message } = JSON.parse(init.body).params?.[0] ?? {};
    if (!NODE_READS.has(message)) node.writes.push(message);
    if (message === 'searchStoragePrograms' || message === 'getAddressNonce') {
      node.reads.push(message);
      return Response.json({ result: 200, response: message === 'getAddressNonce' ? 0 : [], require_reply: false, extra: null });
    }
    return answer(input, init);
  };
  return node;
}

// `namespace` with each named function it has forwarding to the real one. `captured.native` gets one `{ name, options, result }`
// per call; `hooks.native(name, make, options)`, when set, answers in place of `make()`, which calls the real function.
function recordedParts(namespace, names, captured, hooks) {
  const recorded = { ...namespace };
  for (const name of names) {
    const real = namespace?.[name];
    if (typeof real !== 'function') continue;
    recorded[name] = (options) => {
      const entry = { name, options }, make = (given = options) => real(given);
      captured.native.push(entry);
      const result = hooks.native ? hooks.native(name, make, options) : make();
      if (typeof result?.then !== 'function') return (entry.result = result);
      return result.then((value) => (entry.result = value));
    };
  }
  return recorded;
}

const countBy = (list) => list.reduce((counts, name) => ({ ...counts, [name]: (counts[name] ?? 0) + 1 }), {});

// The exact body of a browser stage: the signed transaction keeps the member order in which it was signed.
const stageBody = (seed, { lane, record }) => canonicalWithPreserved({ token: seed.handoffToken, op: 'put', lane, record }, record.signedTransaction?.content);

/**
 * Posts one browser stage of a claimed delivery to the mounted journal route, as the page does. `seed` is a claimed seed
 * (`{ operationId, handoffToken, delivery: { journalCapability } }`) and `record` a wallet's own record; nothing here builds or
 * completes one. Resolves `{ status, body }`, also for a refusal.
 */
export async function postBrowserStage(world, seed, { lane, record }) {
  const response = await fetch(`${world.h.origin}/portal/api/purchase/${seed.operationId}/agreement-create/journal`, { method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close', [CREATE_JOURNAL_HEADER]: seed.delivery.journalCapability }, body: stageBody(seed, { lane, record }) });
  return { status: response.status, body: await response.json() };
}

/**
 * Measures the CREATE records of a claimed `seed` in bytes: `issued` lists the canonical journal body of each supported worst-case
 * shape at its larger issued stage, `{ shape, bytes }`, and `finished` is the stored value of the seed's wallet lane once it holds
 * the CREATE's receipt and readback, null before. Posts and writes nothing.
 */
export async function measureBodies(world, seed) {
  const { largeAgreement } = await import('./create-evidence-world.mjs');
  const issued = [];
  for (const [shape, longSchemaUrl] of [['quotes up to the request limit', false], ['escaped schemaUrl', true]]) {
    const { record } = await largeAgreement(longSchemaUrl);
    issued.push({ shape, bytes: Buffer.byteLength(stageBody(seed, { lane: record.lane, record: { ...record, stage: 'broadcast-accepted' } })) });
  }
  const { wallet, request_bytes: bytes } = world.h.app.db.prepare('SELECT wallet, request_bytes FROM agreement_create_deliveries WHERE operation_id = ?').get(seed.operationId);
  const { network, transaction: { content: { chainIdentity } } } = JSON.parse(Buffer.from(bytes));
  const saved = await createLaneView({ journal: world.h.app.services.clientJournal }).get(walletLane({ network, chainIdentity, address: wallet }));
  const isFinished = Boolean(saved?.anchorReceipt) && saved.observation === 'native-read-visible';
  return { issued, finished: isFinished ? Buffer.byteLength(canonicalize(saved)) : null };
}

/**
 * Starts the enabled app at the installed pin over `node` (tp1Node() by default) and returns the world. `appOptions` are
 * further createApp options; its `purchaseClientNamespace` and `receiptsNamespace` are the base under the world's recorder,
 * and its `listingVerifierFactory` is absent (the world's verifier), a function (the caller's) or null (the installed one).
 * `nodeWalletNamespace`, when given, replaces the installed node-wallet namespace; null or one without the keyless
 * source constructor is passed on as it is. Closed after the test.
 */
export async function admittedSessionWorld(t, { node = tp1Node(), settings = {}, configure, appOptions = {}, nodeWalletNamespace = installedNodeWallet } = {}) {
  const captured = { protocols: [], passive: [], services: new Map(), serviceOptions: [], bridgeFors: [], sources: [], bridges: [], walletRequests: [], relays: [], recorders: [], native: [] };
  const hooks = {};
  const verifierCalls = [];
  let registeredOffer = null;
  const { purchaseClientNamespace: base = installedClient, receiptsNamespace = installedReceipts, listingVerifierFactory, ...rest } = appOptions;
  const client = { ...recordedParts(base, NATIVE_FUNCTIONS.root, captured, hooks),
    createProtocolPurchases(options) {
      if (options.passiveOnly === true) {
        captured.passive.push(options);
        return base.createProtocolPurchases(options);
      }
      hooks.beforeProtocol?.(options);
      captured.protocols.push(options);
      captured.bridgeFors.push(options.dacsProtocol.walletAgreement.bridgeFor);
      return base.createProtocolPurchases(options);
    },
    createPurchaseService(options) {
      const service = base.createPurchaseService(options);
      if (options.passiveOnly !== true) {
        captured.services.set(options.protocol, service);
        captured.serviceOptions.push(options);
      }
      return service;
    },
    async createKeylessSignedRelayTransport(options) {
      const entry = { options };
      captured.relays.push(entry);
      entry.relay = await base.createKeylessSignedRelayTransport(options);
      return entry.relay;
    },
  };
  const nodeWallet = typeof nodeWalletNamespace?.createKeylessPurchaseSource !== 'function' ? nodeWalletNamespace : { ...recordedParts(nodeWalletNamespace, NATIVE_FUNCTIONS.nodeWallet, captured, hooks),
    async createKeylessPurchaseSource(options) {
      const entry = { options };
      captured.sources.push(entry);
      await hooks.beforeSource?.(options);
      const result = await nodeWalletNamespace.createKeylessPurchaseSource(options);
      entry.sourceCapability = result.sourceCapability;
      return result;
    } };
  const walletBridgeNamespace = { createPurchaseWalletBridge({ walletFactory }) {
    const built = { configuration: null, requestWallets: 0 };
    captured.bridges.push(built);
    return installedBridge.createPurchaseWalletBridge({ walletFactory() {
      const configuration = walletFactory();
      built.configuration = configuration;
      return { ...configuration, requestWallet(options) {
        built.requestWallets += 1;
        const wallet = configuration.requestWallet(options);
        return { ...wallet, async request(...args) {
          captured.walletRequests.push({ wallet, args });
          await hooks.beforeWalletRequest?.(...args);
          return wallet.request(...args);
        } };
      } };
    } });
  } };
  const recorderNamespace = { createPurchaseEvidenceRecorder(options) {
    captured.recorders.push(options);
    return installedRecorder.createPurchaseEvidenceRecorder(options);
  } };
  const origins = [];
  worldNode(node);
  const h = await startHarness({ fetchImpl: routedFetch(node, origins), configure: configure ?? switchedOn(settings), appOptions: { ...rest, purchaseClientNamespace: client,
    nodeWalletNamespace: nodeWallet, receiptsNamespace: recordedParts(receiptsNamespace, NATIVE_FUNCTIONS.receipts, captured, hooks), walletBridgeNamespace, recorderNamespace,
    ...listingVerifierOption(listingVerifierFactory, verifierCalls, { getOffer: () => registeredOffer, hooks }) } });
  const extraHandles = [];
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const handle of extraHandles.splice(0)) handle.close();
    await h.close();
  }
  t.after(close);

  const sessions = new Map();
  let seeded = 0;
  const sessionParts = (options) => {
    const { journal, sourceCapability, rpcUrl, network } = options.dacsProtocol.walletAgreement;
    return { journal, sourceCapability, rpcUrl, network };
  };
  // The client's own purchase service over `options`, with the other service inputs of the session `opened` holds.
  const serviceOver = ({ serviceOptions }, options) => installedClient.createPurchaseService({ ...serviceOptions, protocol: installedClient.createProtocolPurchases(options) });
  return {
    h, node, origins, captured, hooks, verifierCalls, nodeWalletNamespace: nodeWallet, journalPath: join(h.dataDir, 'wallet-journal.sqlite'),
    counters: {
      get reads() { return countBy(node.reads); },
      get writes() { return countBy(node.writes); },
      get walletRequests() { return captured.walletRequests.length; },
      get sellerRequests() { return origins.filter(origin => ![NODE_ORIGIN, h.chain.url, h.directory.url].includes(origin)).length; },
    },
    /** Links one more buyer wallet to its own account; returns `{ user, accountId, wallet, signBuyerMessage }`. */
    async linkBuyer() {
      const user = await linkedUser(h);
      return {
        user,
        accountId: accountOf(h, user),
        wallet: user.wallet.address,
        signBuyerMessage: (message) => user.wallet.signBytes(Buffer.from(message, 'utf8')).toString('base64url'),
      };
    },
    /** The facade's prepare arguments for `buyer` and the fixture Listing in the Agreement mode; one buyer's default key is always the same. */
    prepareArgs(buyer, idempotencyKey = `open-${buyer.wallet}`) {
      return { accountId: buyer.accountId, listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, idempotencyKey,
        protocol: OFFLINE_AGREEMENT_MODE };
    },
    /**
     * Opens `buyer`'s session by preparing its one purchase of the fixture Listing (or of a registered `offer`), or
     * preparing that purchase again. Asserts the Agreement profile, every declaration and no seller or wallet request;
     * resolves the session's captured parts with `prepared`, the purchase, and its `approvalUrl`.
     */
    async openSession(buyer, { offer, idempotencyKey } = {}) {
      let args;
      if (offer !== undefined) {
        if (registeredOffer !== null) throw new Error('this test world already registered an offer');
        if (!offer || typeof offer !== 'object' || !offer.listing || offer.listing.signature?.signer !== offer.seller) {
          throw new TypeError('the offered Listing must be signed by its seller');
        }
        registeredOffer = offer;
        args = {
          accountId: buyer.accountId,
          listingId: offer.listing.listingId,
          version: offer.listing.listingVersion,
          seller: offer.seller,
          idempotencyKey: idempotencyKey ?? 'native-seller-begin',
          walletAddress: buyer.wallet,
          protocol: OFFLINE_AGREEMENT_MODE,
        };
      } else {
        args = this.prepareArgs(buyer, idempotencyKey);
      }
      const asked = () => [this.counters.sellerRequests, this.counters.walletRequests], before = captured.protocols.length, requests = asked();
      const { operation: prepared, approvalUrl } = await h.app.services.purchases.prepare(args);
      if (captured.protocols.length > before) {
        const options = captured.protocols.at(-1), serviceOptions = captured.serviceOptions.at(-1);
        sessions.set(buyer.wallet, { accountId: buyer.accountId, options, serviceOptions, service: captured.services.get(serviceOptions.protocol) });
      }
      const { protocol } = prepared.terms;
      assert.equal(protocol.profile, AGREEMENT_PROFILE);
      assert.deepEqual(DECLARATIONS.filter((name) => !protocol[name]), [], 'the terms declare every native input');
      assert.deepEqual(asked(), requests, 'preparing asked no seller and no wallet');
      return { ...sessionParts(sessions.get(buyer.wallet).options), prepared, approvalUrl };
    },
    /** The client's purchase service of the session openSession opened for `(accountId, wallet)` or `(wallet)`. */
    sessionService(first, second) {
      const wallet = second === undefined ? first : second;
      const entry = sessions.get(wallet);
      if (!entry || (second !== undefined && entry.accountId !== first)) return undefined;
      return entry.service;
    },
    /**
     * The client's own purchase service over the options of `buyer`'s open session without the protocol inputs in `names`
     * (`buyerAccess` included) and with those in `replaced`. It passes none of this server's checks.
     */
    protocolWithout(buyer, names, replaced = {}) {
      const session = sessions.get(buyer.wallet), { options } = session, dacsProtocol = { ...options.dacsProtocol, ...replaced };
      for (const name of names) delete dacsProtocol[name];
      return serviceOver(session, { ...options, ...(names.includes('buyerAccess') ? { buyerAccess: null } : {}), dacsProtocol });
    },
    /**
     * Prepares a purchase of `buyer` with the open session's own protocol inputs, the input `name` being `value` or, without
     * one, absent: first this server's input check over them, then the client's own service.
     */
    async prepareWithInput(buyer, name, ...value) {
      const session = sessions.get(buyer.wallet), { options } = session, made = { ...options.dacsProtocol }, dacsProtocol = { ...made };
      delete made.walletAgreement;
      if (value.length) [dacsProtocol[name]] = value;
      else delete dacsProtocol[name];
      checkNativeInputs({ session: JSON.stringify([buyer.accountId, buyer.wallet]), made, dacsProtocol });
      return serviceOver(session, { ...options, dacsProtocol }).prepare(this.prepareArgs(buyer, `with-${name}`));
    },
    /**
     * Saves an Agreement purchase of `wallet` for `accountId` in `status`. With `claimedDelivery: true` it first reserves
     * the recovery row, then writes one claimed CREATE delivery through the real delivery and Start stores under that
     * row's ids. Resolves `{ operationId, handoffToken, delivery }`, `delivery` being null without the option and
     * otherwise `{ id, journalCapability, startId, requestHash }`.
     */
    async seedPurchase({ accountId, wallet, status = 'agreement_pending', claimedDelivery } = {}) {
      if (![undefined, false, true].includes(claimedDelivery)) throw new TypeError('claimedDelivery is true or false');
      if (claimedDelivery && purchasePathHeld()) throw new Error(HOLD_STANDS);
      const { ops, switchOn } = h.app.services;
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const { operation, handoffToken } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: `seed-${++seeded}`, request: { seeded },
        status: 'agreement_pending', terms: {}, termsHash: 'pending', state: { protocol: { stage: 'agreement-signing' } }, expiresAt });
      const operationId = operation.id, jobId = `job-${operationId}`;
      const terms = { approvalExpiresAt: expiresAt, buyer: { accountId, wallet }, network: 'demos-testnet', protocol: { profile: AGREEMENT_PROFILE, jobId } };
      h.app.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, job_id = ?, handoff_expires_at = ? WHERE id = ?')
        .run(JSON.stringify(terms), sha256Hex(canonicalize(terms)), jobId, expiresAt, operationId);
      let delivery = null;
      if (claimedDelivery) {
        const { startId, deliveryId } = saveRow(h, { operationId, accountId, wallet });
        const value = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, artifactKind: 'Agreement', network: 'demos-testnet',
          owner: 'did:demos:agent:' + wallet.slice(2), jobId, logicalAddress: 'agreement', contentHash: 'content', envelopeHash: 'envelope',
          transaction: { content: ['exact request'] } };
        const answer = await switchOn.delivery.walletFactoryFor(operationId)().request({ method: 'sendTransaction', params: [value] }, TEST_FEE_LIMIT);
        if (answer?.error?.code !== 'outcome_unknown') throw new Error(`the CREATE request answered ${JSON.stringify(answer)}`);
        const start = switchOn.starts.issue(ops.get(accountId, operationId), wallet);
        if (start.id !== startId) throw new Error('the first Start did not take the reserved id');
        if (switchOn.delivery.bindStart({ operationId, start }) !== true) throw new Error('the Start did not bind the delivery');
        const { journalCapability } = switchOn.delivery.claim({ operationId, start, consume: () => {}, mintRelay: () => null });
        const row = h.app.db.prepare('SELECT delivery_id, request_hash FROM agreement_create_deliveries WHERE operation_id = ?').get(operationId);
        assert.equal(row.delivery_id, deliveryId);
        delivery = { id: row.delivery_id, journalCapability, startId: start.id, requestHash: row.request_hash };
      }
      h.app.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, operationId);
      return { operationId, handoffToken, delivery };
    },
    /**
     * Writes the recovery row of an unfinished Agreement purchase of `buyer` (`seeded`, else a new seedPurchase), unless it has
     * one, and a retained wallet lane record through the app's own journal. Resolves `{ operationId, handoffToken, lane }`.
     */
    async retainedPurchase(buyer, { seeded } = {}) {
      seeded ??= await this.seedPurchase(buyer);
      if (!recoveryRow(h, seeded.operationId)) saveRow(h, { operationId: seeded.operationId, accountId: buyer.accountId, wallet: buyer.wallet });
      const lane = walletLane({ network: 'demos-testnet', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, address: buyer.wallet });
      await createLaneView({ journal: h.app.services.clientJournal }).put(lane, { stage: 'issued', nonce: 1, hash: 'ab'.repeat(32) });
      return { ...seeded, lane };
    },
    /** Opens another handle on the app's journal file; it is closed with the world. */
    async openJournal() {
      const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
      const handle = openDurableWalletJournal({ path: join(h.dataDir, 'wallet-journal.sqlite'), mode: 'open' });
      extraHandles.push(handle);
      return handle;
    },
    /** Restarts the app over the same data directory and journal file, keeping every recorder. */
    restart: () => h.restart(),
    close,
  };
}
