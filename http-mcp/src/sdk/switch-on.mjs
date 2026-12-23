// The SDK purchases on composition.
//
// At startup it binds the SDK's approved TP-1 identity record over the node
// connection DACS_CHAIN_RPC_URL names, once, within 10 s. A refused or timed-out
// binding keeps the server up: passive readers answer as with SDK purchases off,
// and every purchase action refuses with the binding's own tp1_* code until the
// server restarts. The evidence recorder is still built, over a passive-only
// admission that admits no purchase action.
//
// After a successful startup binding, each buyer session (an account and one of
// its linked wallets) gets its own authority reader, binding, listing verifier,
// protocol purchases and purchase service, built on the session's first purchase
// action, lane read or automatic page recheck and never shared. A synchronous read
// uses a live session if available. Cold reads and ChatGPT verification share a
// lazy passive-only service built with the startup binding. A session's claim is
// its wallet's, which the wallet-link challenge proved; a wallet named in a request
// only selects among the account's own linked wallets. A call for a wallet its
// account no longer owns, or by an expired handoff link, answers not_found before
// any session. The paid purchase path is held (./purchase-hold.mjs): every purchase
// action, and the delivery of a saved Agreement CREATE, refuses before a buyer
// session is built. An action on a purchase outside the Agreement mode
// is refused with or without that hold. Both session factories take the same
// synchronous KILL stop, the installed client's paid-write fee ceiling and the
// fee-capable chain reader. The server holds no buyer key. Each passive relay call
// gets a keyless view over the process connection and the app's journal. Signed
// calls use the shared admission and registered transport behind the hold.
// The bridge selector has no wallet context and builds no bridge. A new purchase is refused while the passive-only service, which
// a buyer needs to check the delivery, cannot be built or lacks a reader.
import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import * as installedClient from '@kynesyslabs/dacs-client';
import { OperationError, createAuthorityReader, createListingVerifier } from '@kynesyslabs/dacs-client';
import { createKeylessAgreementTransport, createNodeAuthorityCapability, createNodeTransportOwner, isDevnetAgreementTransport } from '@kynesyslabs/dacs-client/node-wallet';
import { ConfigError } from '../config.mjs';
import { purchaseStore } from '../store/database.mjs';
import { claimForAddress } from '../wallet/demos-signature.mjs';
import { PURPOSES } from '../wallet/challenges.mjs';
import { createRelayAccess, handoffExpiry, RelayAccessError } from '../wallet/relay-access.mjs';
import { createSignedLaneReader, createSignedRelayAdmission } from '../wallet/signed-relay-admission.mjs';
import { createAgreementCreateDelivery } from '../portal/agreement-create-delivery.mjs';
import { bindingDigestOf, createRecoveryReaders, createRecoveryRows, validRecoveryId } from './purchase-recovery.mjs';
import { createStartIntents } from '../portal/start-intent.mjs';
import { PURCHASE_SERVICE_ACTIVE, PURCHASE_SERVICE_PASSIVE, createPurchasesOff, readActivationSeams } from './activation-seams.mjs';
import { loadParticipantEnrollment } from './participant-enrollment.mjs';
import { assertAgreementMode, assertPurchasePathOpen, purchasePathHeld } from './purchase-hold.mjs';

// The deadline for one TP-1 binding, at startup and for each buyer session.
const BINDING_DEADLINE_MS = 10_000;
const TP1_CODE = /^tp1_[a-z0-9_]{1,59}$/;
const LOCAL_BINDING_INVALID = 'tp1_local_binding_invalid';
// Node connections prepared before createApp, each with the configuration object it was prepared for.
const preparedOwners = new WeakMap();
// The operation fields a wallet bridge is bound to; the client reads each from every operation.
const BINDING_FIELDS = Object.freeze(['id', 'accountId', 'wallet', 'jobId']);
// The shipped wallet context: none. No buyer-wallet journal or Agreement source capability is admitted yet.
const HELD_WALLET_CONTEXT = () => null;

const feeCeilingRequired = (why) => new ConfigError(`fee_ceiling_required: ${why}`, 'fee_ceiling_required');

/**
 * Returns the wallet bridge factory: `createPurchaseWalletBridge` of `walletBridgeNamespace` when given (tests), else of
 * the installed client's `@kynesyslabs/dacs-client/purchase/wallet-bridge` subpath, imported here. Rejects ConfigError
 * wallet_bridge_unavailable when the package does not export that subpath or the namespace has no such function; any
 * other import error rejects unchanged.
 */
export async function resolveWalletBridgeFactory({ walletBridgeNamespace } = {}) {
  let namespace = walletBridgeNamespace;
  if (namespace === undefined) {
    try {
      namespace = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
    } catch (error) {
      if (error?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
      namespace = null;
    }
  }
  const { walletBridgeFactory } = readActivationSeams(undefined, { bridgeNamespace: namespace });
  if (!walletBridgeFactory) {
    throw new ConfigError('wallet_bridge_unavailable: the installed client has no wallet bridge subpath with createPurchaseWalletBridge', 'wallet_bridge_unavailable');
  }
  return walletBridgeFactory;
}

/**
 * The SDK purchases on checks createApp runs before it opens the database. In order it rejects ConfigError
 * fee_ceiling_required when `config.chain` is absent (no fee reader can exist); invalid_configuration unless
 * `config.chain.network` is the approved record's network; fee_ceiling_required unless the installed client root
 * (`purchaseClientNamespace` when given) exports PAID_WRITE_FEE_CEILING_OS as a positive decimal OS amount; and
 * resolveWalletBridgeFactory's refusals. Resolves a frozen `{ feeCeilingOs, createPurchaseWalletBridge }`. Opens
 * nothing and builds no reader or session object.
 */
export async function preflightSwitchOn({ config, purchaseClientNamespace = installedClient, walletBridgeNamespace }) {
  if (!config.chain) throw feeCeilingRequired('SDK purchases need a chain reader that reads the network fee');
  if (config.chain.network !== TP1_APPROVED_IDENTITY_RECORD.network) {
    throw new ConfigError(`invalid_configuration: DACS_CHAIN_NETWORK must be ${TP1_APPROVED_IDENTITY_RECORD.network}, the approved record's network`, 'invalid_configuration');
  }
  const { feeCeilingOs } = readActivationSeams(purchaseClientNamespace);
  if (!feeCeilingOs) {
    throw feeCeilingRequired('the installed client exports no positive decimal PAID_WRITE_FEE_CEILING_OS');
  }
  const createPurchaseWalletBridge = await resolveWalletBridgeFactory({ walletBridgeNamespace });
  return Object.freeze({ feeCeilingOs, createPurchaseWalletBridge });
}

// The four binding fields of `operation`, or OperationError wallet_operation_binding_invalid when one is missing or not a string.
function operationBinding(operation) {
  const binding = { id: operation?.id, accountId: operation?.accountId, wallet: operation?.terms?.buyer?.wallet, jobId: operation?.terms?.protocol?.jobId };
  if (BINDING_FIELDS.some((field) => typeof binding[field] !== 'string')) {
    throw new OperationError('wallet_operation_binding_invalid', 'the purchase has no id, account, buyer wallet or job id to bind a wallet bridge to');
  }
  return Object.freeze(binding);
}

/**
 * Returns the session protocol's `bridgeFor(operation)`: one wallet bridge per operation id, built with
 * `createPurchaseWalletBridge({ walletFactory })`, whose callback returns `{ rpcUrl, network, journal, sourceCapability,
 * requestWallet }` with the journal and source capability `contextOf()` answers and `requestWalletFor(operation.id)`.
 * A later call for the same id whose id, account, buyer wallet and job id are equal strings returns the same bridge.
 * Throws OperationError wallet_operation_binding_invalid for a missing or non-string field,
 * wallet_operation_binding_changed when a field differs from the cached bridge's (which is kept), and
 * wallet_context_unavailable when `contextOf()` answers no context; none of them builds a bridge.
 */
export function createBridgeSelector({ createPurchaseWalletBridge, contextOf, requestWalletFor, rpcUrl, network }) {
  const bridges = new Map();
  return function bridgeFor(operation) {
    const binding = operationBinding(operation);
    const cached = bridges.get(binding.id);
    if (cached) {
      if (BINDING_FIELDS.some((field) => cached.binding[field] !== binding[field])) {
        throw new OperationError('wallet_operation_binding_changed', 'the purchase no longer matches the wallet bridge built for it');
      }
      return cached.bridge;
    }
    const context = contextOf();
    if (!context) throw new OperationError('wallet_context_unavailable', 'no buyer wallet journal or Agreement source is admitted, so no wallet bridge is built');
    const { journal, sourceCapability } = context;
    const bridge = createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl, network, journal, sourceCapability, requestWallet: requestWalletFor(binding.id) }) });
    bridges.set(binding.id, { binding, bridge });
    return bridge;
  };
}

/**
 * Returns the TP-1 node endpoint for `config`: the chain RPC URL's origin and
 * `/`, the root form the client's node connection accepts. Throws
 * OperationError tp1_local_binding_invalid when the URL is missing, is not
 * https, or has credentials, a path, a query or a fragment.
 */
export function tp1EndpointFromConfig(config) {
  let url = null;
  try {
    url = new URL(config.chain?.rpcUrl);
  } catch { /* refused below */ }
  if (url?.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new OperationError(LOCAL_BINDING_INVALID, 'DACS_CHAIN_RPC_URL must be an https root with no credentials, path, query or fragment');
  }
  return `${url.origin}/`;
}

/**
 * Opens the process's TP-1 node connection for `config` ahead of createApp
 * and returns an opaque handle, which createApp takes once and only with the
 * same configuration object. Throws OperationError tp1_local_binding_invalid,
 * with the client's refusal as its cause, for an invalid endpoint or
 * DACS_TP1_TRANSPORT_AUTHORITY.
 */
export function prepareSwitchOnOwner({ config, fetchImpl }) {
  let owner;
  try {
    owner = createNodeTransportOwner({ endpoint: tp1EndpointFromConfig(config), transportAuthority: config.tp1TransportAuthority, fetchImpl });
  } catch (error) {
    throw new OperationError(LOCAL_BINDING_INVALID, 'the TP-1 node connection settings are invalid', undefined, { cause: error });
  }
  const handle = Object.freeze({});
  preparedOwners.set(handle, { config, owner });
  return handle;
}

/** Closes the node connection behind a prepared `handle` that was never taken; does nothing for any other value. */
export function releasePreparedOwner(handle) {
  const prepared = preparedOwners.get(handle);
  preparedOwners.delete(handle);
  prepared?.owner.close();
}

// The connection prepared for this very `config`, taken once; otherwise a new one (one for another config is closed).
function ownerFor(handle, config, fetchImpl) {
  let taken = handle;
  if (preparedOwners.get(taken)?.config !== config) {
    releasePreparedOwner(taken);
    taken = prepareSwitchOnOwner({ config, fetchImpl });
  }
  const { owner } = preparedOwners.get(taken);
  preparedOwners.delete(taken);
  return owner;
}

/** Resolves what `work()` resolves, rejecting OperationError tp1_authority_timeout after the deadline; the first result wins. */
async function withinDeadline(work) {
  let timer;
  const deadline = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new OperationError('tp1_authority_timeout', 'the TP-1 binding did not finish in time')), BINDING_DEADLINE_MS);
  });
  try {
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// A failure's own tp1_* code; any other failure (a node that could not be read, a closed connection) is tp1_authority_failed.
const tp1Code = (error) => (TP1_CODE.test(error?.code) ? error.code : 'tp1_authority_failed');

// Buyer sessions belong to one wallet link. A new challenge invalidates the old session even for the same account.
// Check the link again after binding, before handing the service to a waiting reader.
function createBuyerSessions({ live, linkOf, build }) {
  const sessions = new Map();
  function open(accountId, wallet, { forRelay = false } = {}) {
    const key = JSON.stringify([accountId, wallet]);
    if (sessions.has(key) && !live(sessions.get(key))) sessions.delete(key);
    if (!sessions.has(key)) {
      for (const [other, session] of sessions) if (!live(session)) sessions.delete(other);
      const entry = { accountId, wallet, link: linkOf(wallet), objects: build(wallet), bound: null, relay: false };
      sessions.set(key, entry);
      entry.objects.then(bound => {
        if (sessions.get(key) === entry) entry.bound = bound;
      }, () => {
        if (sessions.get(key) === entry) sessions.delete(key);
      });
    }
    const entry = sessions.get(key);
    return entry.objects.then(({ service }) => {
      const current = sessions.get(key) === entry && live(entry);
      if (!forRelay && !current) throw notFound();
      // A reader may share the service. Only a purchase action can enable the relay's session lookup.
      if (forRelay && current) entry.relay = true;
      return service;
    });
  }
  // The relay compares this session's binding on every check and drops a session whose wallet has moved.
  function lookup(accountId, wallet) {
    const key = JSON.stringify([accountId, wallet]);
    const entry = sessions.get(key);
    if (entry && !live(entry)) sessions.delete(key);
    else if (entry?.relay) return entry.bound;
    return null;
  }
  function settled(accountId, wallet) {
    const entry = sessions.get(JSON.stringify([accountId, wallet]));
    return entry?.bound && live(entry) ? entry.bound.service : null;
  }
  return { open, lookup, settled };
}

const notFound = () => new OperationError('not_found', 'operation not found');
const handoffOpen = (operation, now) => handoffExpiry(operation.handoffExpiresAt) > Math.max(now(), Date.now());

function owned(accounts, accountId, wallet) {
  if (typeof wallet !== 'string' || accounts.walletOwner(wallet) !== accountId) throw notFound();
  return { accountId, wallet };
}

// The linked wallet a purchase call acts for, or OperationError not_found. A call naming an operation acts for that
// operation's buyer wallet: by handoff token (portal), whose handoff must still be open, or by account (MCP). prepare
// acts for the requested or only wallet of the account. Either way the account must own the wallet. The answer carries
// the named operation, if any.
function buyerResolver({ ops, accounts, now }) {
  return (args = {}) => {
    if (args.operationId !== undefined) {
      const byHandoff = Object.hasOwn(args, 'token');
      const operation = byHandoff ? ops.getByHandoff(args.operationId, args.token) : ops.get(args.accountId, args.operationId);
      if (!operation || (byHandoff && !handoffOpen(operation, now))) throw notFound();
      return { ...owned(accounts, operation.accountId, operation.terms?.buyer?.wallet), operation };
    }
    const wallets = accounts.listWallets(args.accountId).map((w) => w.address);
    const wallet = args.walletAddress ?? (wallets.length === 1 ? wallets[0] : null);
    if (!wallets.includes(wallet)) throw notFound();
    return owned(accounts, args.accountId, wallet);
  };
}

// Only snapshots returned by this facade carry access to evidence and plan state.
// Re-read the stored row for a plan check: a diagnostic snapshot omits private state.
// Neither reader waits for the hold. The lane read opens a buyer session and only reads through it. The page's recheck
// can continue a signed Agreement in a buyer session, so under the hold it gets the passive reader and opens none.
// `present()` says whether the process reader is really there: it can be built and has every passive member.
function createPassiveReaders({ ops, accounts, now, open, settled, buildReader, tokens, off, held, admitEffect }) {
  let reader;
  function requireReader(name) {
    reader ??= buildReader();
    if (typeof reader[name] !== 'function') off[name]();
    return reader;
  }
  function present() {
    try { reader ??= buildReader(); } catch { return false; }
    return PURCHASE_SERVICE_PASSIVE.every((name) => typeof reader[name] === 'function');
  }
  function sessionMember(name, service) {
    if (typeof service[name] !== 'function') off[name]();
    return service;
  }
  function livePurchase(operation, id) {
    if (!operation || operation.id !== id || operation.kind !== 'purchase' || !handoffOpen(operation, now)) throw notFound();
    return operation;
  }
  function buyer(operation) {
    return owned(accounts, operation.accountId, operation.terms?.buyer?.wallet);
  }
  function byLink(id, token) {
    const operation = livePurchase(ops.getByHandoff(id, token), id);
    buyer(operation);
    return operation;
  }
  function authenticated(snapshot) {
    const token = tokens.get(snapshot);
    if (!token) throw notFound();
    const operation = ops.getByHandoff(snapshot.id, token);
    if (!operation || operation.kind !== 'purchase') throw notFound();
    return { operation, token };
  }
  function sessionFor(name, operation) {
    requireReader(name);
    const service = settled(operation.accountId, operation.terms?.buyer?.wallet);
    return service && sessionMember(name, service);
  }
  const readers = {
    portalOperation(id, token) {
      const operation = byLink(id, token);
      tokens.set(operation, token);
      return operation;
    },
    async nativePaymentLaneRead({ operationId, token, key }) {
      const operation = byLink(operationId, token);
      requireReader('nativePaymentLaneRead');
      const service = await open(operation.accountId, operation.terms.buyer.wallet);
      byLink(operationId, token);
      const result = await sessionMember('nativePaymentLaneRead', service).nativePaymentLaneRead({ operationId, token, key });
      byLink(operationId, token);
      return result;
    },
    status(accountId, id) {
      const operation = livePurchase(ops.get(accountId, id), id);
      const token = ops.handoffTokenFor(id);
      const service = sessionFor('status', operation) ?? reader;
      const result = service.status(accountId, id, token);
      tokens.set(result.operation, token);
      return result;
    },
    portalEvidence(snapshot) {
      const { operation, token } = authenticated(snapshot);
      const service = sessionFor('portalEvidence', operation) ?? reader;
      return service.portalEvidence(operation.id, token);
    },
    planRunning(snapshot) {
      const { operation } = authenticated(snapshot);
      const service = sessionFor('planRunning', operation);
      return service ? service.planRunning(operation) : false;
    },
    async verifyDeal({ accountId, operationId, txHash, attachOnly }) {
      const admit = () => buyer(livePurchase(ops.get(accountId, operationId), operationId));
      const { wallet } = admit();
      let service = requireReader('verifyDeal');
      const token = ops.handoffTokenFor(operationId);
      const request = { accountId, operationId, token, txHash };
      // Only the page may attach a result. A normal service can continue a signed Agreement, so the page's session is
      // opened only with the path open and the purchase not held, and only after the recovery gate reserved it.
      if (attachOnly === true && !purchasePathHeld() && !held.has(operationId)) {
        admitEffect({ operationId, accountId, wallet, effect: 'protocolRecheck' });
        const session = await open(accountId, wallet);
        admit();
        service = sessionMember('verifyDeal', session);
        request.attachOnly = true;
      }
      const result = await service.verifyDeal(request);
      admit();
      tokens.set(result.operation, token);
      return result;
    },
  };
  return { readers, present };
}

/**
 * Builds the SDK purchases on composition after binding at startup.
 *
 * Returns its frozen process descriptor: `startupResult` (frozen
 * `{ ok, binding, failureCode }`) and `bindingState`, its /health view
 * (`{ state: 'bound', recordId }` or `{ state: 'refused', code }`); `owner`, the
 * one node connection (null if it could not be built); `listings`
 * (`{ isRegistered(seller) }`) and `verifier`, the listing verifier for
 * get_listing; `purchases`, frozen with the client service's member names;
 * `startupRefusal(operationId, token)`, the startup failure's error for a
 * purchase its token authenticates, else null; the one `starts`, `delivery` and
 * `relayAccess`; `createSwitchOnEvidencePorts`, `createNativeTransportFor`,
 * `createTp1Relay` and `createSignedAdmission({ tp1Relay })` (the signed relay
 * admission over that relay, or null); and `close`, which closes relay views before the connection. `preparedOwner` is a prepareSwitchOnOwner handle and
 * `recorderNamespace` the evidence recorder's subpath namespace, or null;
 * `listingVerifierFactory` replaces the client's createListingVerifier.
 * `preflight` is preflightSwitchOn's result; `stopped` the synchronous KILL
 * stop. Each buyer session's protocol purchases and purchase service, from
 * `purchaseClientNamespace` (the installed client root by default), take that
 * one `stopped`, the preflight's `feeCeilingOs` and `chain`; the protocol's
 * wallet bridge selector answers no wallet context. The process reader uses
 * startup admission and the same stop and chain without a fee ceiling.
 * Rejects ConfigError
 * fee_ceiling_required, before anything is built, when `chain` has no
 * getTransactionFees. Never rejects for a failed binding; otherwise rejects
 * only with a database error.
 */
export async function composeSdkPurchasesOn({ config, db, accounts, ops, coordinates, challenges, directory, chain, fetchImpl, now, logger, stopped, preflight,
  held = new Map(), purchaseClientNamespace = installedClient, preparedOwner = null, recorderNamespace = null, listingVerifierFactory = createListingVerifier }) {
  // Both purchase factories compare each paid write's network fee with the ceiling, so the chain reader must read it.
  if (typeof chain?.getTransactionFees !== 'function') throw feeCeilingRequired('the chain reader does not read the network fee');
  const { feeCeilingOs, createPurchaseWalletBridge } = preflight;
  const { createPurchaseService, createProtocolPurchases } = purchaseClientNamespace;
  const shared = { db, config, ops, coordinates, accounts, chain, challenges, now, logger, store: purchaseStore, purposes: PURPOSES };
  const registered = new Set();
  const listings = Object.freeze({ isRegistered: (seller) => registered.has(seller) });
  const purchasesByJob = { findByJobId: (jobId) => ops.findByJobId(jobId) };
  let owner = null;
  let participantImplementations = null;
  const bind = (claim) => bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(),
    readAuthority: createAuthorityReader({ authority: createNodeAuthorityCapability({ owner, claim }), identityRecord: TP1_APPROVED_IDENTITY_RECORD,
      claim, listings, purchases: purchasesByJob, participantImplementations }) });
  let startup;
  let startupCause = null;
  try {
    owner = ownerFor(preparedOwner, config, fetchImpl);
    const binding = await withinDeadline(async () => {
      participantImplementations = await loadParticipantEnrollment({ dataDir: config.dataDir });
      return bind(() => null);
    });
    startup = { ok: true, binding, failureCode: null };
  } catch (error) {
    startup = { ok: false, binding: null, failureCode: tp1Code(error) };
    startupCause = error?.cause?.code ?? error?.code ?? 'unknown';
    logger.warn('tp1_startup_binding_refused', { code: startup.failureCode, cause: startupCause });
  }
  const startupResult = Object.freeze(startup);
  // The failure's own code, as details.cause: for example transport_mismatch or unavailable.
  const refused = () => new OperationError(startupResult.failureCode, 'the TP-1 binding at startup failed, so purchase actions are refused until the server restarts',
    { cause: startupCause });
  // A verified Listing registers its seller; nothing else does.
  const registering = (verifier) => Object.freeze({
    async verify(args) {
      const result = await verifier.verify(args);
      if (result?.transactable === true && result.seller === args?.seller) registered.add(result.seller);
      return result;
    },
  });
  const objectsFor = (binding) => {
    const admission = { binding, currentLocal: () => owner.currentLocal() };
    return { admission, verifier: registering(listingVerifierFactory({ admission, directory, chain })) };
  };
  const atStartup = startupResult.ok ? objectsFor(startupResult.binding) : null;

  const { open, lookup, settled } = createBuyerSessions({
    linkOf: accounts.walletLinkGeneration,
    live: ({ accountId, wallet, link }) => accounts.walletOwner(wallet) === accountId && accounts.walletLinkGeneration(wallet) === link,
    async build(wallet) {
      const claim = claimForAddress(wallet);
      let binding;
      try {
        binding = await withinDeadline(() => bind(() => claim));
      } catch (error) {
        throw new OperationError(tp1Code(error), 'the TP-1 binding for this purchase session failed', undefined, { cause: error });
      }
      const objects = objectsFor(binding);
      const { rpcUrl, network } = config.chain;
      const bridgeFor = createBridgeSelector({ createPurchaseWalletBridge, contextOf: HELD_WALLET_CONTEXT, requestWalletFor: (operationId) => delivery.walletFactoryFor(operationId),
        rpcUrl, network });
      // One protocol per session, built with the service's own stop, ceiling and chain; no journal or source is admitted.
      const protocol = createProtocolPurchases({ admission: objects.admission, db, ops, coordinates, store: purchaseStore, fetchImpl, now, stopped, feeCeilingOs, chain,
        dacsProtocol: { walletAgreement: { bridgeFor, rpcUrl, network, journal: null, sourceCapability: null } } });
      // A new purchase needs portalEvidence to return its approval link. Keep the
      // client's admission, stop and Listing checks, but refuse before funding
      // reads or an insert unless the process's passive reader is there. Rechecks
      // name their existing purchase and still use the session's verifier.
      const verifier = { async verify(request) {
        const result = await objects.verifier.verify(request);
        if (result.transactable && request.purchaseId === undefined && !passive.present()) {
          throw new OperationError('not_configured', 'sdk_part_missing: P19', { part: 'P19' });
        }
        return result;
      } };
      return { binding, service: createPurchaseService({ ...shared, admission: objects.admission, verifier, protocol, stopped, feeCeilingOs }) };
    },
  });
  const rows = createRecoveryRows({ db, now });
  const digest = startupResult.ok && bindingDigestOf(startupResult.binding);
  function currentBindingDigest() {
    if (!startupResult.ok) throw refused();
    return digest;
  }
  const reserveEffectIds = args => rows.reserve({ ...args, accounts, currentBindingDigest });
  let beforeAdmittedEffect;
  function installRecoveryGate(gate) {
    if (beforeAdmittedEffect) throw new TypeError('recovery_gate_already_installed');
    if (!gate || !Object.hasOwn(gate, 'beforeAdmittedEffect') || typeof gate.beforeAdmittedEffect !== 'function' || Reflect.ownKeys(gate).length !== 1) {
      throw new TypeError('expected only beforeAdmittedEffect');
    }
    beforeAdmittedEffect = gate.beforeAdmittedEffect;
  }
  // The gate is installed after this composition returns, so it is looked up at each call.
  function admitEffect({ operationId, accountId, wallet, effect }) {
    if (!beforeAdmittedEffect) throw new OperationError('recovery_gate_missing', 'purchase admission is not ready');
    return beforeAdmittedEffect({ operationId, accountId, wallet, effect });
  }
  const buyerFor = buyerResolver({ ops, accounts, now });
  const tokens = new WeakMap();
  const off = createPurchasesOff();
  function buildReader() {
    const options = { admission: atStartup.admission, stopped, passiveOnly: true };
    const protocol = createProtocolPurchases({ ...options, db, ops, coordinates, store: purchaseStore, fetchImpl, now, chain });
    return createPurchaseService({ ...shared, ...options, verifier: atStartup.verifier, protocol });
  }
  const passive = atStartup ? createPassiveReaders({ ops, accounts, now, open, settled, buildReader, tokens, off, held, admitEffect }) : { readers: off, present: () => false };
  const facade = {};
  for (const name of PURCHASE_SERVICE_PASSIVE) facade[name] = passive.readers[name];
  // Every member that is not a passive reader is a purchase action: it needs the Agreement mode and an open purchase path
  // before any buyer session, node read or client call.
  for (const name of PURCHASE_SERVICE_ACTIVE) {
    facade[name] = async (args) => {
      if (!startupResult.ok) throw refused();
      if (name !== 'prepare' && !validRecoveryId(args?.operationId)) {
        throw new OperationError('invalid_request', 'a purchase id is required');
      }
      const { accountId, wallet, operation } = buyerFor(args);
      assertAgreementMode(name, { args, operation });
      assertPurchasePathOpen();
      // Behind the hold, so a held server reserves nothing.
      if (name !== 'prepare') admitEffect({ operationId: args.operationId, accountId, wallet, effect: name });
      const service = await open(accountId, wallet, { forRelay: true });
      const result = await service[name](args);
      // This member needs action admission but returns only a wallet lane read.
      if (name === 'nativePaymentLane') buyerFor(args);
      const answered = result?.operation;
      if (answered && typeof answered === 'object') {
        tokens.set(answered, Object.hasOwn(args, 'token') ? args.token : ops.handoffTokenFor(answered.id));
      }
      return result;
    };
  }
  const purchases = Object.freeze(facade);
  const starts = createStartIntents({ purchases, accounts, chain, now, reservedStartId: id => rows.get(id)?.start_id ?? null });
  const relayAccess = createRelayAccess({ db, now });
  const recoveryHeld = id => held.has(id);
  const signedLane = createSignedLaneReader({ db });
  const delivery = createAgreementCreateDelivery({ db, starts, now, signedLane, gates: {
    purchasesOn: () => true, stopped, bindingCause: () => startupResult.failureCode, pathHeld: purchasePathHeld,
    recoveryHeld, followStart: rows.followStart,
    deliveryIdFor(id) {
      const row = rows.get(id);
      if (!row) throw new OperationError('recovery_row_missing', 'delivery requires a purchase reservation');
      return row.delivery_id;
    },
  } });
  const recorderFactory = readActivationSeams(undefined, { recorderNamespace }).evidenceRecorderFactory;
  // The admission handed to the evidence recorder after a failed startup binding. The plugin establishes only this: the
  // admission and its binding are frozen, binding.state is 'refused' with the startup failure code, and currentLocal
  // throws the startup refusal. The admission goes to the recorder factory alone, never to a purchase factory. What
  // the recorder checks is the client's, not the plugin's: the plugin relies on the client's recorder checking only the
  // admission's shape. With no recorder factory or no journal, no recorder is built and nothing checks this admission.
  const passiveOnlyAdmission = () => Object.freeze({ binding: Object.freeze({ state: 'refused', code: startupResult.failureCode }),
    currentLocal: () => { throw refused(); } });
  // The startup and buyer bindings are separate wire objects for the same local connection.
  const { binding } = startupResult;
  const local = binding && owner.currentLocal();
  const admission = binding && { binding, currentLocal: owner.currentLocal };
  const closeViews = new Set();
  let signedTransport, closing = false;
  function currentBinding() {
    try {
      if (!closing && local && owner.currentLocal() === local) return { current: true, binding };
    } catch { /* The process connection has closed. */ }
    return { current: false, code: 'tp1_local_binding_changed' };
  }

  async function createTp1Relay({ journal }) {
    if (!currentBinding().current) return null;
    try {
      const relay = await purchaseClientNamespace.createKeylessSignedRelayTransport({ admission, owner, journal, stopped, feeCeilingOs });
      signedTransport = relay.nativeTransport;
      return Object.freeze({ nativeTransport: signedTransport, currentBinding });
    } catch { return null; }
  }

  // Admission for the signed phases over `tp1Relay`'s registered transport and binding verdict. A missing or malformed
  // relay, or an admission that refuses its inputs, gives null (logged by its code), so the signed phases stay refused.
  function createSignedAdmission({ tp1Relay }) {
    try {
      if (tp1Relay === null || typeof tp1Relay !== 'object' || !Object.isFrozen(tp1Relay) || typeof tp1Relay.nativeTransport !== 'object'
        || tp1Relay.nativeTransport === null || typeof tp1Relay.currentBinding !== 'function') throw new TypeError('signed_relay_input_invalid');
      return createSignedRelayAdmission({ db, relayAccess, accounts, delivery, signedLane, recoveryHeld, registeredNativeTransport: tp1Relay.nativeTransport,
        currentBinding: tp1Relay.currentBinding, stopped, clientNamespace: purchaseClientNamespace, feeCeilingOs, now });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      logger.warn('signed_relay_admission_unavailable', { code: error.message });
      return null;
    }
  }

  // Include pending constructors in shutdown. The request and shutdown share one close promise.
  function trackView(pending) {
    let closed;
    const dispose = () => closed ??= pending.then(view => view.close(), () => {}).finally(() => closeViews.delete(dispose));
    closeViews.add(dispose);
    return dispose;
  }

  // Keep the registered SDK object intact. Its checks and lifetime belong to the queued request.
  function createNativeTransportFor({ journal, delivery }) {
    return async function nativeTransportFor({ accountId, operationId, wallet }, request) {
      const { phase, hash, admit } = request;
      const session = lookup(accountId, wallet);
      const readback = phase === 'readback';
      function check() {
        if (!currentBinding().current) throw new RelayAccessError();
        const access = admit();
        if (access.operationId !== operationId || access.accountId !== accountId || access.wallet !== wallet) throw new RelayAccessError();
        const operation = ops.get(accountId, operationId);
        if (operation?.accountId !== accountId || operation.kind !== 'purchase' || operation.terms?.buyer?.wallet !== wallet) throw new RelayAccessError();
        if (session) {
          if (lookup(accountId, wallet) !== session || session.binding.localDigest !== binding.localDigest
            || session.binding.recordDigest !== binding.recordDigest) throw new RelayAccessError();
        } else if (!readback || accounts.walletOwner(wallet) !== accountId) throw new RelayAccessError();
      }
      check();
      if (readback && (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))) throw new RelayAccessError();
      const pending = createKeylessAgreementTransport({ admission, owner, journal, walletAddress: wallet });
      request.close = trackView(pending);
      request.check = check;
      const view = await pending;
      check();
      if (!isDevnetAgreementTransport(view)) throw new RelayAccessError();
      if (readback) {
        // Only a node-supplied chain id can admit a domain signature. A bare hash needs none.
        let chainId;
        try {
          const info = await view.rpc({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }, {});
          const id = info?.response?.chainId;
          if (info?.result === 200 && Number.isSafeInteger(id) && id >= 0) chainId = id;
        } catch { /* The SDK also holds this read when purchase admission is held. */ }
        check();
        // Anything but true refuses, a rejection included.
        request.verify = async () => {
          if (await delivery.hasReadbackHash({ operationId, wallet, hash, chainId }).catch(() => false) !== true) throw new RelayAccessError();
          check();
        };
        await request.verify();
      }
      return view;
    };
  }

  async function close() {
    closing = true;
    await Promise.all([...closeViews].map(dispose => dispose()));
    await signedTransport?.close();
    owner?.close();
  }

  let ports = null;
  return Object.freeze({
    reserveEffectIds, installRecoveryGate, currentBindingDigest, ...createRecoveryReaders({ db, accounts }),
    startupResult, owner, listings, purchases, starts, delivery, relayAccess,
    bindingState: startupResult.ok ? { state: 'bound', recordId: TP1_APPROVED_IDENTITY_RECORD.recordId } : { state: 'refused', code: startupResult.failureCode },
    verifier: atStartup?.verifier ?? Object.freeze({ verify: async () => { throw refused(); } }),
    startupRefusal: (operationId, token) => (!startupResult.ok && ops.getByHandoff(operationId, token) ? refused() : null),
    /**
     * Returns the frozen evidence ports `{ delivery, starts, purchases, readPurchase, recorder, chain, journal }`, the
     * process's own members by reference. `readPurchase(operationId, token)` is the purchase its handoff token
     * authenticates, or null. `recorder` is built once, over `journal` and the startup admission (a passive-only one
     * when the startup binding failed or timed out), when the recorder subpath and a journal are both given; else
     * null. A repeat call returns the same ports; throws TypeError for another journal.
     */
    createSwitchOnEvidencePorts({ journal = null } = {}) {
      if (ports && ports.journal !== journal) throw new TypeError('the evidence ports are already bound to another journal');
      ports ??= Object.freeze({ delivery, starts, purchases, chain, journal, readPurchase: (operationId, token) => ops.getByHandoff(operationId, token),
        recorder: recorderFactory && journal ? recorderFactory({ admission: atStartup?.admission ?? passiveOnlyAdmission(), journal }) : null });
      return ports;
    },
    createNativeTransportFor, createTp1Relay, createSignedAdmission, close,
  });
}
