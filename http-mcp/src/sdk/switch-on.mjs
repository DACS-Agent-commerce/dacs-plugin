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
// gets a keyless view over the process connection and the app's journal. The signed
// facade stays separate. The purchase bridge selector has no wallet context and
// builds no bridge. A new purchase is refused while the installed client has no
// passive reader for its approval link.
//
// Every action that can reach a seller passes one gate in its buyer session. A
// step of a new order needs a fresh Listing verification by that session, read
// back against the saved purchase, and a seller session policy inside the approval
// window; no policy is installed, so no new order step runs. A purchase whose
// seller commitment is saved needs neither, so its payment can still be read back
// and completed after the sale or the window has ended.
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { canonicalize } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import * as installedClient from '@kynesyslabs/dacs-client';
import { OperationError, createAuthorityReader, createListingVerifier } from '@kynesyslabs/dacs-client';
import { createKeylessAgreementTransport, createNodeAuthorityCapability, createNodeTransportOwner, isDevnetAgreementTransport } from '@kynesyslabs/dacs-client/node-wallet';
import { ConfigError } from '../config.mjs';
import { purchaseStore } from '../store/database.mjs';
import { claimForAddress } from '../wallet/demos-signature.mjs';
import { PURPOSES } from '../wallet/challenges.mjs';
import { createRelayAccess, handoffExpiry, RelayAccessError } from '../wallet/relay-access.mjs';
import { sha256Hex } from '../util/ids.mjs';
import { CLOSED_PURCHASE_STATUSES, createAgreementCreateDelivery } from '../portal/agreement-create-delivery.mjs';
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
// The shipped seller session policy: none, so no step of a new order passes the gate.
const HELD_SESSION_POLICY = () => {
  throw new OperationError('seller_session_policy_missing', 'no seller session policy is installed, so no new seller action runs');
};
// The two private steps that open a seller session. Neither is a facade member.
const BEGIN_ACTIONS = Object.freeze(['agreementBeginRequest', 'agreementBeginAccept']);
// The steps of an order up to its seller commitment, the begin steps and the Start flow's own steps included.
const ORDER_ACTIONS = new Set([...BEGIN_ACTIONS, 'issueApprovalChallenge', 'agreementIdentity', 'agreementPlan', 'agreementSubmit',
  'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept']);
const COMPLETION_ACTIONS = new Set(['completionRequest', 'completionCountersign']);
// These continue a paid purchase once its seller commitment is saved; before it, a recheck continues the order.
const COMMITTED_ACTIONS = new Set(['reportWalletResult', 'cancel', 'protocolRecheck']);
// The private seller-session parts of each composed facade, keyed by that facade: its begin entry, its protocol factory
// slot and the delegated effect boundary. No route or tool reaches them.
const sellerSessionParts = new WeakMap();
const DECIMAL_OS = /^(?:0|[1-9][0-9]*)$/;
// The two service declarations the client's protocol factory takes.
const TP1_SERVICES = Object.freeze([
  Object.freeze({ kind: 'fixed-text' }),
  Object.freeze({ kind: 'pure-synchronous-text-module', configured: true, pure: true, deterministic: true, synchronous: true }),
]);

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

// The buyer sessions, keyed by account and wallet. Building a new one first sweeps those whose account no longer owns
// the wallet; a failed binding is dropped. A call that already holds a session's objects keeps them.
function createBuyerSessions({ live, build }) {
  const sessions = new Map();
  function open(accountId, wallet) {
    const key = JSON.stringify([accountId, wallet]);
    if (!sessions.has(key)) {
      for (const [other, session] of sessions) if (!live(session)) sessions.delete(other);
      const entry = { accountId, wallet, objects: build(accountId, wallet), bound: null };
      sessions.set(key, entry);
      entry.objects.then(bound => {
        if (sessions.get(key) === entry) entry.bound = bound;
      }, () => {
        if (sessions.get(key) === entry) sessions.delete(key);
      });
    }
    return sessions.get(key).objects.then(({ service }) => service);
  }
  // The relay compares this session's binding on every check and drops a session whose wallet has moved.
  function lookup(accountId, wallet) {
    const key = JSON.stringify([accountId, wallet]);
    const entry = sessions.get(key);
    if (entry && !live(entry)) sessions.delete(key);
    else if (entry?.bound) return entry.bound;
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

const bindingChanged = (cause) => new OperationError('tp1_local_binding_changed', 'the buyer session or its node connection changed, so this purchase action is refused',
  undefined, { cause });
const sellerUnverified = (why) => new OperationError('seller_listing_unverified', `${why}; nothing was signed or sent`);
const isObject = (value) => typeof value === 'object' && value !== null;

// Throws tp1_local_binding_changed unless the session's node connection is still the one its binding was made over.
function assertCurrentLocal({ binding, admission }) {
  let digest;
  try {
    digest = sha256Hex(canonicalize(admission.currentLocal()));
  } catch (error) {
    throw bindingChanged(error);
  }
  if (digest !== binding.localDigest) throw bindingChanged();
}

// How the gate treats `action` on the stored `operation`: 'recovery', 'order', or null for an action outside the gate.
function gateClassOf(action, operation) {
  if (COMPLETION_ACTIONS.has(action)) return 'recovery';
  if (COMMITTED_ACTIONS.has(action) && isObject(operation.state?.protocol?.commitment)) return 'recovery';
  return action === 'protocolRecheck' || ORDER_ACTIONS.has(action) ? 'order' : null;
}

// Whether a verified Listing `result` is the one the purchase saved: its id, version, pin, anchor, seller and endpoint.
function isSavedSeller(result, { terms, state }) {
  const endpoint = result.listing?.seller?.publicEndpoint;
  return isDeepStrictEqual([result.listingId, result.version, result.contentHash, result.anchor, result.seller],
    [terms.listing?.listingId, terms.listing?.version, terms.listing?.contentHash, terms.listing?.anchor, terms.seller?.claim])
    && URL.canParse(endpoint) && endpoint === state?.protocol?.listing?.seller?.publicEndpoint && new URL(endpoint).origin === terms.protocol?.sellerAgent;
}

/**
 * Returns the gate of every action that can reach a seller, over the buyer sessions `open` and `lookup` answer.
 *
 * - `dispatchBuyerAction({ accountId, wallet, action, args })` opens the buyer's session, reads the purchase again through
 *   the caller's own credential and runs the session service's `action` once with `args` unchanged, through
 *   `dispatchBuyerProtocolAction` when the action needs the gate. Throws not_found when the purchase is no longer this
 *   buyer's.
 * - `dispatchBuyerBegin` does the same for the two begin steps only and throws TypeError for any other action.
 * - `dispatchBuyerProtocolAction({ operation, binding, action, invoke })` is the gate. A new order step calls `invoke`
 *   only after the session's own fresh verification of the saved Listing, its read-back and the policy check pass; a
 *   committed purchase's recovery calls it at once. Returns or throws what `invoke` does; throws TypeError for an action
 *   outside the gate and tp1_local_binding_changed for a session that is not the live one.
 * - `readVerifiedSeller({ operation, binding })` returns the verified Listing result this dispatch captured, after checking
 *   it against the current purchase and live session; throws seller_listing_unverified, not_found, invalid_state or
 *   tp1_local_binding_changed, and a failed check drops the capture.
 * - `preflightSellerAction({ operation, binding, action })` throws seller_session_policy_invalid unless
 *   `sessionPolicyFor(operation).expiresAt` is a safe integer no later than the approval deadline, and session_key_expired
 *   once it is not after now.
 * - `isBuyerRecovery({ operation, binding })` is true only inside the matching committed recovery call of a live session.
 * - `sessionVerifier(verifier, session)` wraps a new session's verifier so that the gate can capture its answer, and
 *   `sessionOf(verifier)` returns the `{ accountId, wallet, admission }` a wrapped verifier was made for.
 */
function createSellerActionGate({ ops, accounts, now, buyerFor, open, lookup, sessionPolicyFor }) {
  const dispatches = new AsyncLocalStorage();
  const sessionsByVerifier = new WeakMap();

  function liveSession(accountId, wallet, binding) {
    owned(accounts, accountId, wallet);
    const session = lookup(accountId, wallet);
    if (!session || session.binding !== binding) throw bindingChanged();
    assertCurrentLocal(session);
    return session;
  }

  // The live dispatch running in this call when it is for this very purchase and session, else null.
  function dispatchFor(operation, binding) {
    const dispatch = dispatches.getStore();
    return dispatch?.live && dispatch.binding === binding && dispatch.operationId === operation?.id && dispatch.accountId === operation.accountId
      && dispatch.wallet === operation.terms?.buyer?.wallet ? dispatch : null;
  }

  function sessionVerifier(verifier, session) {
    const wrapped = Object.freeze({
      async verify(args) {
        const dispatch = dispatches.getStore();
        const result = await verifier.verify(args);
        // Only the gate's own request fills the capture, never another verification by the client or the startup reader.
        if (dispatch?.live && dispatch.query === args && result?.transactable === true) dispatch.capture = result;
        return result;
      },
    });
    sessionsByVerifier.set(wrapped, session);
    return wrapped;
  }

  // Every route into a new order step authenticates by the purchase's approval link, so the link must still be open.
  function readVerifiedSeller({ operation, binding }) {
    const dispatch = dispatchFor(operation, binding);
    if (!dispatch?.capture) throw sellerUnverified('this action verified no Listing for the purchase');
    const { capture } = dispatch;
    dispatch.capture = null;
    const current = ops.get(operation.accountId, operation.id);
    if (current?.kind !== 'purchase' || !handoffOpen(current, now)) throw notFound();
    if (CLOSED_PURCHASE_STATUSES.has(current.status)) throw new OperationError('invalid_state', `operation is ${current.status}`, { status: current.status });
    liveSession(current.accountId, current.terms?.buyer?.wallet, binding);
    if (!isSavedSeller(capture, current)) throw sellerUnverified('the verified Listing is not the one this purchase saved');
    dispatch.capture = capture;
    return capture;
  }

  function preflightSellerAction({ operation, action }) {
    const expiresAt = sessionPolicyFor(operation)?.expiresAt;
    if (!Number.isSafeInteger(expiresAt) || !(expiresAt <= Date.parse(operation.terms.approvalExpiresAt))) {
      throw new OperationError('seller_session_policy_invalid', `the seller session policy is not within the approval window, so ${action} is refused`);
    }
    if (expiresAt <= now()) throw new OperationError('session_key_expired', `the approval window has ended, so ${action} is refused`);
  }

  async function admitOrder(dispatch, operation, session) {
    const { listing, seller } = operation.terms;
    if (!listing || !seller) throw sellerUnverified('the purchase saved no Listing to verify');
    dispatch.query = Object.freeze({ listingId: listing.listingId, version: listing.version, seller: seller.claim, fresh: true });
    const { transactable, checks, disposition } = await session.verifier.verify(dispatch.query);
    if (transactable !== true) throw new OperationError('listing_not_transactable', 'the Listing no longer verifies, so no new seller action runs', { checks, disposition });
    readVerifiedSeller({ operation, binding: dispatch.binding });
    preflightSellerAction({ operation, binding: dispatch.binding, action: dispatch.action });
  }

  async function dispatchBuyerProtocolAction({ operation, binding, action, invoke }) {
    const gateClass = gateClassOf(action, operation);
    if (!gateClass) throw new TypeError(`${action} is not a gated seller action`);
    const { id: operationId, accountId } = operation, wallet = operation.terms?.buyer?.wallet;
    const session = liveSession(accountId, wallet, binding);
    const dispatch = { live: true, recovering: false, action, binding, operationId, accountId, wallet, query: null, capture: null };
    return dispatches.run(dispatch, async () => {
      try {
        if (gateClass === 'order') await admitOrder(dispatch, operation, session);
        dispatch.recovering = gateClass === 'recovery';
        return await invoke();
      } finally {
        // A callback that outlives the action still holds this object, so it is ended here and not only left behind.
        Object.assign(dispatch, { live: false, recovering: false, capture: null });
      }
    });
  }

  function isBuyerRecovery({ operation, binding }) {
    const dispatch = dispatchFor(operation, binding);
    if (!dispatch?.recovering) return false;
    try {
      liveSession(dispatch.accountId, dispatch.wallet, binding);
      return true;
    } catch {
      return false;
    }
  }

  async function dispatchBuyerAction({ accountId, wallet, action, args }) {
    const service = await open(accountId, wallet);
    if (!ORDER_ACTIONS.has(action) && !COMPLETION_ACTIONS.has(action) && !COMMITTED_ACTIONS.has(action)) return service[action](args);
    // Opening a session can take seconds, so the purchase and the credential are read again before the class is fixed.
    const { operation, ...buyer } = buyerFor(args);
    if (!operation || buyer.accountId !== accountId || buyer.wallet !== wallet) throw notFound();
    if (!gateClassOf(action, operation)) return service[action](args);
    const session = lookup(accountId, wallet);
    if (!session) throw notFound();
    return dispatchBuyerProtocolAction({ operation, binding: session.binding, action, invoke: () => session.service[action](args) });
  }

  async function dispatchBuyerBegin({ accountId, wallet, action, args }) {
    assertBeginAction(action);
    return dispatchBuyerAction({ accountId, wallet, action, args });
  }

  return { sessionVerifier, sessionOf: (verifier) => sessionsByVerifier.get(verifier), readVerifiedSeller, preflightSellerAction,
    dispatchBuyerProtocolAction, isBuyerRecovery, dispatchBuyerAction, dispatchBuyerBegin };
}

function assertBeginAction(action) {
  if (!BEGIN_ACTIONS.includes(action)) throw new TypeError(`${action} does not begin a seller session`);
}

const isSyncFunction = (value) => typeof value === 'function' && Object.prototype.toString.call(value) !== '[object AsyncFunction]';
const isOsText = (value) => typeof value === 'string' && DECIMAL_OS.test(value);

// The names of the inputs the protocol factory must not be called with.
function invalidProtocolInputs({ stopped, chain, feeCeilingOs, db, store, ops, coordinates, now, fetchImpl, buyerAccess, receiptFeeCeilings, buyerMandateCapOs,
  dacsProtocol, service }) {
  const valid = {
    stopped: typeof stopped === 'function', chain: typeof chain?.getTransactionFees === 'function', feeCeilingOs: isOsText(feeCeilingOs) && feeCeilingOs !== '0',
    db: isObject(db), store: isObject(store), ops: isObject(ops), coordinates: isObject(coordinates), now: typeof now === 'function', fetchImpl: typeof fetchImpl === 'function',
    // With a native seller commitment the client refuses every step of a session without buyer access.
    buyerAccess: buyerAccess === null ? isObject(dacsProtocol) && dacsProtocol.nativeSellerCommitment === undefined : isSyncFunction(buyerAccess?.assertWallet),
    receiptFeeCeilings: isOsText(receiptFeeCeilings?.payFeeCeilingOs) && isOsText(receiptFeeCeilings.anchorFeeCeilingOs),
    buyerMandateCapOs: isOsText(buyerMandateCapOs),
    dacsProtocol: isObject(dacsProtocol) && !('sellerEndpoint' in dacsProtocol) && !('buyerAccess' in dacsProtocol),
    service: TP1_SERVICES.some((shape) => isDeepStrictEqual(service, shape)),
  };
  return Object.keys(valid).filter((name) => !valid[name]);
}

/**
 * Returns `buildProtocolForBuyer(options)`, the one place a buyer session with a seller transport builds its protocol
 * purchases. It calls `createProtocolPurchases` once with `{ admission, stopped, chain, feeCeilingOs, db, store, ops,
 * coordinates, now, fetchImpl, buyerAccess, receiptFeeCeilings, buyerMandateCapOs, dacsProtocol, listingVerifier, service }`,
 * each member the caller's own, and returns that protocol; the factory's own error propagates. Throws TypeError before
 * that call when an input is missing or malformed, `dacsProtocol` names `sellerEndpoint` or `buyerAccess`, or
 * `listingVerifier` and `admission` are not those `sessionOf` knows for `accountId` and `wallet`. `buyerAccess` is null
 * only without a native seller commitment.
 */
function createProtocolSlot({ createProtocolPurchases, sessionOf }) {
  return function buildProtocolForBuyer({ accountId, wallet, admission, stopped, chain, feeCeilingOs, db, store, ops, coordinates, now, fetchImpl,
    buyerAccess, receiptFeeCeilings, buyerMandateCapOs, dacsProtocol, listingVerifier, service }) {
    const options = { admission, stopped, chain, feeCeilingOs, db, store, ops, coordinates, now, fetchImpl, buyerAccess, receiptFeeCeilings, buyerMandateCapOs,
      dacsProtocol, listingVerifier, service };
    const session = sessionOf(listingVerifier);
    if (!session || session.accountId !== accountId || session.wallet !== wallet || session.admission.binding !== admission?.binding
      || session.admission.currentLocal !== admission.currentLocal) {
      throw new TypeError('the listing verifier and admission are not those of this buyer session');
    }
    const invalid = invalidProtocolInputs(options);
    if (invalid.length > 0) throw new TypeError(`invalid protocol purchase inputs: ${invalid.join(', ')}`);
    return createProtocolPurchases(options);
  };
}

/**
 * Returns the frozen effect boundary of a seller transport whose seller holds the session key: `signerFor()` always throws
 * OperationError session_signer_unsupported, since this buyer has no key to sign a seller request with. Takes the
 * session's own admitted binding, local reader, stop and fee ceiling, and throws TypeError when one is missing. It keeps
 * none of them, opens nothing and grants nothing.
 */
function effectBoundary({ binding, currentLocal, stopped, feeCeilingOs }) {
  if (!isObject(binding) || typeof currentLocal !== 'function' || typeof stopped !== 'function' || !isOsText(feeCeilingOs)) {
    throw new TypeError('the effect boundary needs the session binding, local reader, stop and fee ceiling');
  }
  return Object.freeze({
    signerFor() {
      throw new OperationError('session_signer_unsupported', 'the seller holds the session key, so this buyer signs no seller request');
    },
  });
}

// Only snapshots returned by this facade carry access to evidence and plan state.
// Re-read the stored row for a plan check: a diagnostic snapshot omits private state.
// Neither reader waits for the hold. The lane read opens a buyer session and only reads through it. The page's recheck
// can continue a signed Agreement in a buyer session, so under the hold it gets the passive reader and opens none.
function createPassiveReaders({ ops, accounts, now, open, settled, buildReader, tokens, off }) {
  let reader;
  function requireReader(name) {
    reader ??= buildReader();
    if (typeof reader[name] !== 'function') off[name]();
    return reader;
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
  return {
    // Not a facade member: throws the missing-reader refusal unless the client's passive service has `name`.
    requireReader,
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
      return sessionMember('nativePaymentLaneRead', service).nativePaymentLaneRead({ operationId, token, key });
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
      // Only the page may attach a result. A normal service can continue a signed Agreement.
      if (attachOnly === true && !purchasePathHeld()) {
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
 * `relayAccess`; `createSwitchOnEvidencePorts`, `createNativeTransportFor` and
 * `createTp1Relay`; and `close`, which closes relay views before the connection. `preparedOwner` is a prepareSwitchOnOwner handle and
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
    live: ({ accountId, wallet }) => accounts.walletOwner(wallet) === accountId,
    async build(accountId, wallet) {
      const claim = claimForAddress(wallet);
      let binding;
      try {
        binding = await withinDeadline(() => bind(() => claim));
      } catch (error) {
        throw new OperationError(tp1Code(error), 'the TP-1 binding for this purchase session failed', undefined, { cause: error });
      }
      const { admission, verifier: listingVerifier } = objectsFor(binding);
      // A new purchase needs portalEvidence to return its approval link. Keep the
      // client's admission, stop and Listing checks, but refuse before funding
      // reads or an insert while the client has no such passive reader. Rechecks
      // name their existing purchase and still use the session's verifier. The
      // seller gate's own query names none, so without that reader it refuses too.
      const verifier = sellerGate.sessionVerifier({ async verify(request) {
        const result = await listingVerifier.verify(request);
        if (result.transactable && request.purchaseId === undefined) passive.requireReader('portalEvidence');
        return result;
      } }, { accountId, wallet, admission });
      const { rpcUrl, network } = config.chain;
      const bridgeFor = createBridgeSelector({ createPurchaseWalletBridge, contextOf: HELD_WALLET_CONTEXT, requestWalletFor: (operationId) => delivery.walletFactoryFor(operationId),
        rpcUrl, network });
      // One protocol per session, built with the service's own stop, ceiling and chain; no journal or source is admitted.
      const protocol = createProtocolPurchases({ admission, db, ops, coordinates, store: purchaseStore, fetchImpl, now, stopped, feeCeilingOs, chain,
        dacsProtocol: { walletAgreement: { bridgeFor, rpcUrl, network, journal: null, sourceCapability: null } } });
      return { binding, admission, verifier, service: createPurchaseService({ ...shared, admission, verifier, protocol, stopped, feeCeilingOs }) };
    },
  });
  const buyerFor = buyerResolver({ ops, accounts, now });
  const sellerGate = createSellerActionGate({ ops, accounts, now, buyerFor, open, lookup, sessionPolicyFor: HELD_SESSION_POLICY });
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
  const tokens = new WeakMap();
  const off = createPurchasesOff();
  function buildReader() {
    const options = { admission: atStartup.admission, stopped, passiveOnly: true };
    const protocol = createProtocolPurchases({ ...options, db, ops, coordinates, store: purchaseStore, fetchImpl, now, chain });
    return createPurchaseService({ ...shared, ...options, verifier: atStartup.verifier, protocol });
  }
  const passive = atStartup ? createPassiveReaders({ ops, accounts, now, open, settled, buildReader, tokens, off }) : off;
  const facade = {};
  for (const name of PURCHASE_SERVICE_PASSIVE) facade[name] = passive[name];
  // A purchase action needs the Agreement mode and an open purchase path before any buyer session, node read or client
  // call. Returns the buyer the action acts for.
  function admitAction(name, args) {
    if (!startupResult.ok) throw refused();
    if (name !== 'prepare' && !validRecoveryId(args?.operationId)) {
      throw new OperationError('invalid_request', 'a purchase id is required');
    }
    const { accountId, wallet, operation } = buyerFor(args);
    assertAgreementMode(name, { args, operation });
    assertPurchasePathOpen();
    // Behind the hold, so a held server reserves nothing.
    if (name !== 'prepare') {
      if (!beforeAdmittedEffect) throw new OperationError('recovery_gate_missing', 'purchase admission is not ready');
      beforeAdmittedEffect({ operationId: args.operationId, accountId, wallet, effect: name });
    }
    return { accountId, wallet };
  }
  // Every member that is not a passive reader is a purchase action; one that can reach a seller passes the gate.
  for (const name of PURCHASE_SERVICE_ACTIVE) {
    facade[name] = async (args) => {
      const result = await sellerGate.dispatchBuyerAction({ ...admitAction(name, args), action: name, args });
      const answered = result?.operation;
      if (answered && typeof answered === 'object') {
        tokens.set(answered, Object.hasOwn(args, 'token') ? args.token : ops.handoffTokenFor(answered.id));
      }
      return result;
    };
  }
  const purchases = Object.freeze(facade);
  // A seller session's two begin steps for the buyer `accountId` and `wallet`, behind the same admission as a purchase
  // action; throws TypeError for any other action and not_found when the purchase is another buyer's.
  async function dispatchBuyerBegin({ accountId, wallet, action, args }) {
    assertBeginAction(action);
    const buyer = admitAction(action, args);
    if (buyer.accountId !== accountId || buyer.wallet !== wallet) throw notFound();
    return sellerGate.dispatchBuyerBegin({ accountId, wallet, action, args });
  }
  // The slot takes only the verifier and admission of a session this facade opened.
  const buildProtocolForBuyer = createProtocolSlot({ createProtocolPurchases, sessionOf: sellerGate.sessionOf });
  sellerSessionParts.set(purchases, Object.freeze({ dispatchBuyerBegin, buildProtocolForBuyer, effectBoundary }));
  const starts = createStartIntents({ purchases, accounts, chain, now, reservedStartId: id => rows.get(id)?.start_id ?? null });
  const delivery = createAgreementCreateDelivery({ db, starts, now, gates: {
    purchasesOn: () => true, stopped, bindingCause: () => startupResult.failureCode, pathHeld: purchasePathHeld,
    recoveryHeld: id => held.has(id), followStart: rows.followStart,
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
        request.verify = async () => {
          if (await delivery.hasReadbackHash({ operationId, wallet, hash, chainId }) !== true) throw new RelayAccessError();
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
    startupResult, owner, listings, purchases, starts, delivery, relayAccess: createRelayAccess({ db, now }),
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
    createNativeTransportFor, createTp1Relay, close,
  });
}
