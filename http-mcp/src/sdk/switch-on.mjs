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
// its linked wallets) gets its own authority reader, binding, listing verifier, keyless source
// capability, native inputs, protocol purchases and purchase service, built on the
// session's first purchase action, lane read or automatic page recheck and never
// shared. The session's protocol and every wallet bridge it selects take the one
// process wallet journal and that source (./session-wallet-parts.mjs); the node
// address and network are the source's own pins. No seller address is stored or
// passed: the client reads it from the verified Listing at prepare. A synchronous
// read uses a live session if available. Cold reads and ChatGPT verification share a
// lazy passive-only service built with the startup binding. A session's claim is
// its wallet's, which the wallet-link challenge proved; a wallet named in a request
// only selects among the account's own linked wallets. A call for a wallet its
// account no longer owns, or outside the scope of its handoff link, answers not_found before
// any session. An action on a purchase outside the Agreement mode (./purchase-hold.mjs)
// is refused before a buyer session is built. An action on a purchase
// held after a restart is refused by the recovery gate before a session opens. An
// authenticated lane read may open a session, also for a held purchase, and only
// reads through it. An eligible purchase action or automatic
// page recheck opens its session first, then passes the recovery gate. Both
// session factories take the same synchronous KILL stop, the installed client's
// paid-write fee ceiling and the fee-capable chain reader. The server holds no buyer
// key. A session also has its own seller transport, whose seller holds the session
// key, and the resolver that says which seller address and approval reader a purchase
// gets. The session's protocol takes that transport and the session's own native inputs
// (./native-session-capabilities.mjs), and is not built when one is missing or another
// session's. Each passive relay call gets a keyless view over the process connection and
// the app's journal. Signed calls use the shared admission and registered transport.
// Closing ends every finished session at once, waits for every session's evidence
// source and then its Agreement source to close, then closes the relay views, the signed relay transport
// and the node connection; the app closes the journal and the database after that.
// A new purchase is refused while the passive-only service, which a buyer needs to
// check the delivery, cannot be built or lacks a reader.
//
// Every purchase action that can reach a seller passes one gate in its buyer session.
// A step of a new order needs a fresh Listing verification by that session, read
// back against the saved purchase, and the session's own seller session policy
// inside the approval window (./seller-transport-inputs.mjs). A purchase whose
// seller commitment is saved needs neither, so its payment can still be read back
// and completed after the sale or the window has ended. The page's automatic recheck
// passes the seller gate as a recheck when the session has a seller transport. An
// approval and a payment handoff also refuse a purchase whose approval the buyer
// withdrew (./approval-withdrawal.mjs).
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { contentHash, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile, isPublicEndpoint, verifySellerSessionDelegation } from '@kynesyslabs/dacs/wire';
import * as installedClient from '@kynesyslabs/dacs-client';
import { OperationError, createAuthorityReader, createDelegatedPurchaseApprovalReader, createListingVerifier } from '@kynesyslabs/dacs-client';
import { admitTp1Authority, createKeylessAgreementTransport, createNodeAuthorityCapability, createNodeTransportOwner, isDevnetAgreementTransport, tieBuyerJournal } from '@kynesyslabs/dacs-client/node-wallet';
import { ConfigError } from '../config.mjs';
import { purchaseStore, transaction } from '../store/database.mjs';
import { claimForAddress } from '../wallet/demos-signature.mjs';
import { PURPOSES } from '../wallet/challenges.mjs';
import { paymentReports, purchaseLinkAccess } from '../operations.mjs';
import { createRelayAccess, handoffExpiry, RelayAccessError } from '../wallet/relay-access.mjs';
import { leaseNeverUsed } from '../wallet/lease-return.mjs';
import { createConfirmedCopyReader, createPaymentClose, createSignedLaneReader, createSignedRelayAdmission, hasPayGrant } from '../wallet/signed-relay-admission.mjs';
import { assertJournalRoom } from '../wallet/relay-journal-room.mjs';
import { createHandoutMarks } from '../wallet/payment-handout-mark.mjs';
import { CLOSED_PURCHASE_STATUSES, createAgreementCreateDelivery } from '../portal/agreement-create-delivery.mjs';
import { BINDING_DEADLINE_MS, bindingDigestOf, createRecoveryReaders, createRecoveryRows, savedChainMatches, validRecoveryId } from './purchase-recovery.mjs';
import { createStartIntents } from '../portal/start-intent.mjs';
import { markOwnRefusal } from '../portal/start-disposition.mjs';
import { PURCHASE_SERVICE_ACTIVE, PURCHASE_SERVICE_PASSIVE, SESSION_BEGIN_ACTIONS, SESSION_RENEWALS, createPurchasesOff, readActivationSeams } from './activation-seams.mjs';
import { loadParticipantEnrollment } from './participant-enrollment.mjs';
import { assertAgreementMode } from './purchase-hold.mjs';
import { SIMULATED, SIMULATION_HEADER, createDemosChainReader, isLoopbackRpc, readNode } from './chain-reader.mjs';
import { checkNativeInputs, createNativeSessionCapabilities } from './native-session-capabilities.mjs';
import { createSessionWalletParts } from './session-wallet-parts.mjs';
import { anchorStands, endAgreement, endRetired, lastAnchorEvent, paymentRefused, releaseUnsentAgreement, shownPurchase, withWalletRelease } from './unsent-agreement.mjs';
import { createFetchedRequestCheck } from './fetched-request.mjs';
import { withWithdrawalGuard } from './approval-withdrawal.mjs';
import { assertCurrentLocal, bindingChanged, createSessionPolicyFor, endpointProofFor } from './seller-transport-inputs.mjs';
import { alreadyCancelledText, createRepeatedCancel } from './repeated-cancel.mjs';
import { createRestartCancel, RECORDED_ORDER_CANCEL_REASON, withPaymentReport } from './restart-readback.mjs';
import { paymentIsOut } from './restart-payment-cancel.mjs';
import { createPaymentNotSent } from './payment-not-sent.mjs';
import { PAYMENT_OPEN_STATUSES, paymentKeptText, recordedOrderEndedText } from './purchase-refusals.mjs';
import { unissuedPurchase, unpaidPurchase } from './unissued-purchase.mjs';

// The refusal of the store's trigger native_payment_cancel_proven, and nothing else that the store refuses.
const SQLITE_CONSTRAINT_TRIGGER = 1811, CANCEL_UNPROVEN = 'native_payment_cancel_unproven';
const isUnprovenCancel = (error) => error?.code === 'ERR_SQLITE_ERROR' && error.errcode === SQLITE_CONSTRAINT_TRIGGER && error.message === CANCEL_UNPROVEN;
const TP1_CODE = /^tp1_[a-z0-9_]{1,59}$/;
const LOCAL_BINDING_INVALID = 'tp1_local_binding_invalid';
// Node connections prepared before createApp, each with the configuration object it was prepared for.
const preparedOwners = new WeakMap();
// The asking purchase id for a session call, so sessionChainReader scopes confirmed-copy lookups to that purchase.
const askingOperation = new AsyncLocalStorage();
const runAsPurchase = (args, call) => askingOperation.run(typeof args?.operationId === 'string' && args.operationId ? args.operationId : undefined, call);
// Node connections with an answer marked simulated; the native source's own reader does not see that mark.
const simulatedOwners = new WeakSet();
// The operation fields a wallet bridge is bound to; the client reads each from every operation.
const BINDING_FIELDS = Object.freeze(['id', 'accountId', 'wallet', 'jobId']);
// The two steps that approve or hand out a payment, which a withdrawn purchase refuses.
const WITHDRAWABLE_ACTIONS = new Set(['approve', 'prepareHandoff']);
// The steps of an order up to its seller commitment, the begin steps and the Start flow's own steps included.
const ORDER_ACTIONS = new Set([...SESSION_BEGIN_ACTIONS, 'issueApprovalChallenge', 'agreementIdentity', 'agreementPlan', 'agreementSubmit',
  'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept']);
const COMPLETION_ACTIONS = new Set(['completionRequest', 'completionCountersign']);
// These continue a paid purchase once its seller commitment is saved; before it, a recheck continues the order.
const COMMITTED_ACTIONS = new Set(['reportWalletResult', 'cancel', 'protocolRecheck']);
// How often and how long a wallet report waits for a running check of its payment: five seconds in all.
const REPORT_WAIT_TURNS = 25, REPORT_WAIT_MS = 200;
// The private seller-session parts of each composed facade, keyed by that facade: its begin entry, its protocol factory
// slot and the delegated effect boundary. No route or tool reaches them. A closing composition takes its own out.
const sellerSessionParts = new WeakMap();
const DECIMAL_OS = /^(?:0|[1-9][0-9]*)$/;
// The two service declarations the client's protocol factory takes.
const TP1_SERVICES = Object.freeze([
  Object.freeze({ kind: 'fixed-text' }),
  Object.freeze({ kind: 'pure-synchronous-text-module', configured: true, pure: true, deterministic: true, synchronous: true }),
]);

const feeCeilingRequired = (why) => new ConfigError(`fee_ceiling_required: ${why}`, 'fee_ceiling_required');

/**
 * Runs a seller session's begin step on the running composition whose `purchases` this very object is. `request` is
 * `{ accountId, wallet, action, args }`. Rejects TypeError for a copy of it, for any other value and once that composition
 * started to close; otherwise it resolves or rejects as the admitted step does. No route or tool calls it.
 */
export async function invokeBuyerBegin(purchases, request) {
  const parts = sellerSessionParts.get(purchases);
  if (!parts) throw new TypeError('a begin step needs the purchases of a running server');
  return parts.dispatchBuyerBegin(request);
}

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
export function prepareSwitchOnOwner({ config, fetchImpl = globalThis.fetch }) {
  let owner;
  let loopback = false;
  const observed = (response) => { if (loopback && response.headers.get(SIMULATION_HEADER)) simulatedOwners.add(owner); return response; };
  try {
    const endpoint = tp1EndpointFromConfig(config);
    loopback = isLoopbackRpc(endpoint);
    owner = createNodeTransportOwner({ endpoint, transportAuthority: config.tp1TransportAuthority, fetchImpl: async (...request) => observed(await fetchImpl(...request)) });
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

/**
 * Returns one buyer session's chain reader: the reads of the process reader `chain`, and for a transfer, its status and its body those of
 * the session's own `sourceCapability`, which can compare an included payment with a signed copy in the wallet journal. When
 * the source omits `sourceDisposition`, the purchase read also checks the purchase's saved confirmation. Only these
 * wait for the node connection, which any wallet's signature holds until its broadcast or for up to 30 seconds. Throws
 * tp1_local_binding_changed when the source's pins are not the node, network and chain of the process reader `chain`. Every read
 * refuses not_found once the session `key` is not current.
 */
function sessionChainReader({ chain, owner, sourceCapability, key, timeoutMs, db, wallet }) {
  const { endpoint, network, chainIdentity } = sourceCapability.pins;
  if (!isDeepStrictEqual([new URL(endpoint).origin, network, chainIdentity], [chain.rpcOrigin, chain.network, chain.pinnedIdentity])) throw bindingChanged();
  const { observeTransfer, observePurchaseTransfer, getTransaction } = sourceCapability.chainReader();
  const chainReads = { ...chain, observeTransfer, observePurchaseTransfer, getTransaction, get evidenceMode() { return simulatedOwners.has(owner) ? SIMULATED : chain.evidenceMode; } };
  const confirmedCopy = (hash) => {
    const id = askingOperation.getStore();
    return createConfirmedCopyReader({ db, wallet, ...(id ? { operationId: id } : {}) })(hash);
  };
  const transactionStatus = (hash, options) => readNode(sourceCapability, 'getTransactionStatus', { hash }, options?.signal);
  return createDemosChainReader({ rpcUrl: endpoint, network, timeoutMs, fetchImpl: owner.fetchImpl, chainReads, confirmedCopy, transactionStatus, assertCurrent() { if (!key.current()) throw notFound(); } });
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

const notFound = () => new OperationError('not_found', 'operation not found');

// A session builder: takes one `{ accountId, wallet, key }` object, so an account and a wallet cannot change places. A
// missing or unknown member rejects TypeError before `build` runs.
const SESSION_MEMBERS = Object.freeze(['accountId', 'key', 'wallet']);
function sessionBuilder(build) {
  return async (request, ...rest) => {
    const members = isObject(request) ? Reflect.ownKeys(request) : [];
    if (rest.length > 0 || members.length !== SESSION_MEMBERS.length || SESSION_MEMBERS.some((name) => !members.includes(name) || request[name] === undefined)) {
      throw new TypeError(`a buyer session is built from one object with exactly ${SESSION_MEMBERS.join(', ')}`);
    }
    return build(request);
  };
}

// The buyer sessions, keyed by account and wallet. Each build gets its own `key = { session, current, retired, tieJournal }`; `current()`
// is true until shutdown starts and while that very entry is in the map and `live`. `retired()` is true once a finished
// session left the map; a build that is still running is stopped by `current()` instead, so it can close what it opened.
// `openRecord` shares one build per session and answers its whole record, `open` only that record's service, and
// `retireAll` drops every finished session for shutdown. Building a new one first sweeps those
// that are not live. A removed entry is dropped once: deleted and handed to `dispose(session)` in the same turn, so a
// later entry for the same key never shares its parts. A stale build answers not_found and publishes nothing; a failed
// one waits for its own cleanup and keeps its error. A call that already holds a session's objects stops at its next connection check.
// An entry keeps the wallet link it was made for (`linkOf`), so a wallet linked again gets a new session, not the old one.
function createBuyerSessions({ live, linkOf, shuttingDown, build, dispose }) {
  const sessions = new Map();
  function drop(entry) {
    if (sessions.get(entry.key.session) === entry) {
      sessions.delete(entry.key.session);
      entry.journalTie?.release();
      // The record's resolver and policy refuse from here on; it also never makes another approval reader.
      if (entry.bound) Object.assign(entry.bound, { approvalReaderFor: null, boundary: null });
      entry.disposal = dispose(entry.key.session);
    }
    return entry.disposal;
  }
  function openRecord(accountId, wallet, { forRelay = false } = {}) {
    const session = JSON.stringify([accountId, wallet]);
    let entry = sessions.get(session);
    if (entry && !live(entry)) drop(entry);
    entry = sessions.get(session);
    if (!entry) {
      for (const other of [...sessions.values()]) if (!live(other)) drop(other);
      const created = { accountId, wallet, link: linkOf(wallet), bound: null, relay: false };
      const listed = () => sessions.get(session) === created;
      created.key = Object.freeze({ session, retired: () => created.bound !== null && !listed(), current: () => !shuttingDown() && listed() && live(created),
        // The entry owns the tie even while its protocol and service are being constructed.
        tieJournal(options) { created.journalTie = tieBuyerJournal(options); } });
      sessions.set(session, created);
      created.objects = build({ accountId, wallet, key: created.key }).then((bound) => {
        if (!created.key.current()) throw notFound();
        created.bound = bound;
        return bound;
      }).catch(async (error) => {
        await drop(created);
        throw error;
      });
      entry = created;
    }
    return entry.objects.then((record) => {
      // Recheck each waiter, including one reusing an already resolved session.
      if (sessions.get(session) !== entry || !live(entry)) throw notFound();
      // Shutdown drops every finished session first, so the check above already refuses then.
      // This one stays as a second refusal: no new build, reader or relay access after shutdown started.
      const closing = shuttingDown();
      if (!forRelay && closing) throw notFound();
      // A session without a seller transport serves passive reads only: no action and no relay access.
      if (forRelay && record.transport === null) throw record.transportRefusal;
      if (forRelay && !closing) entry.relay = true;
      return record;
    });
  }
  const open = (...args) => openRecord(...args).then(({ service }) => service);
  // The relay compares this session's binding on every check and drops a session whose wallet has moved.
  function lookup(accountId, wallet, { forRelay = false } = {}) {
    const entry = sessions.get(JSON.stringify([accountId, wallet]));
    if (entry && !live(entry)) drop(entry);
    else if (entry?.bound && (!forRelay || entry.relay)) return entry.bound;
    return null;
  }
  function settled(accountId, wallet, { acting = false } = {}) {
    const entry = sessions.get(JSON.stringify([accountId, wallet]));
    return entry?.bound && live(entry) && !(acting && entry.bound.transport === null) ? entry.bound.service : null;
  }
  function retireAll() {
    for (const entry of [...sessions.values()]) if (entry.bound) drop(entry);
  }
  return { open, openRecord, lookup, settled, retireAll };
}

const handoffOpen = (operation, now) => purchaseLinkAccess(operation, now) === 'live';
const readsPayment = (action, args) => (action === 'reportWalletResult' || action === 'protocolRecheck')
  && args.resume === undefined && args.resumeSuspensionId === undefined;

// A saved report can be ready while the buyer is still waiting for delivery evidence.
export function purchaseReadAccess(operation, now) {
  let at;
  const access = purchaseLinkAccess(operation, () => { at = now(); return at; });
  if (access === 'live' || operation?.kind !== 'purchase') return access;
  const expiry = handoffExpiry(operation.handoffExpiresAt);
  if (!(expiry > handoffExpiry(operation.createdAt))) return null;
  if (access === 'readback') return access;
  const protocol = operation.state?.protocol;
  if (operation.status !== 'settled_verified' || !operation.terms?.protocol || protocol?.stage !== 'delivery-ready'
    || !protocol.delivery?.report) return null;
  let wall;
  try { wall = Date.now(); } catch { return null; }
  return [at, wall].every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 8640000000000000)
    && expiry <= Math.max(at, wall) ? 'readback' : null;
}

// A check may finish the purchase it was admitted to read. Only its own saved result can answer that call.
export function closingPurchase({ initial, operation, token, ops, accounts, now }) {
  if (purchaseReadAccess(initial, now) !== 'readback') return false;
  const stage = operation?.state?.protocol?.stage;
  const final = ['payment_failed', 'payment_mismatch', 'superseded', 'cancelled'].includes(operation?.status)
    || (operation?.status === 'settled_verified' && (['delivered', 'awaiting-countersignature', 'completed'].includes(stage)
      || (typeof stage === 'string' && /-(rejected|failed)$/.test(stage))));
  if (!final) return false;
  const saved = ops.getByHandoff(initial.id, token);
  if (!saved || saved.accountId !== initial.accountId || saved.kind !== 'purchase' || saved.id !== initial.id
    || saved.handoffExpiresAt !== initial.handoffExpiresAt || saved.createdAt !== initial.createdAt
    || saved.termsHash !== initial.termsHash || !isDeepStrictEqual(saved.terms, initial.terms)
    || !isDeepStrictEqual(operation, saved)) throw notFound();
  owned(accounts, saved.accountId, saved.terms.buyer.wallet);
  return true;
}

// The link no longer opens the client reader. Project the saved handoff and
// observation under the same limits as the payment page.
export function closingEvidence(operation, coordinates, ops) {
  const saved = coordinates.get(operation.id), observation = saved?.observation;
  const paymentMode = observation?.chainMode ?? null, transfer = observation?.observation;
  const reportedTxHash = saved?.reportedTxHash ?? null, at = transfer?.includedAt;
  const prepared = operation.state?.preparedVerification?.evidence;
  const listingMode = prepared?.chainMode ?? null, directoryMode = prepared?.directoryMode ?? null;
  const commitment = ops.history(operation.id).findLast(event => event.type === 'payment_handoff')?.data?.commitment ?? null;
  const blockNumber = transfer?.blockNumber ?? null;
  const includedAt = Number.isSafeInteger(at) && at >= 0 && at <= 8640000000000000 ? new Date(at).toISOString() : null;
  const receipt = operation.status === 'settled_verified' && saved?.verifiedAt && observation ? {
    txHash: transfer?.txHash ?? reportedTxHash, blockNumber, includedAt,
    amountOs: transfer?.amountOs ?? null, chainMode: paymentMode, verifiedAt: saved.verifiedAt,
    observationScope: 'single-rpc', finality: 'not-established', attribution: 'tuple-only', fulfillment: 'not-triggered',
    rpcOrigin: observation.rpcOrigin ?? null, commitmentOnChain: false,
  } : null;
  return { linkClosed: true, listingMode, directoryMode, paymentMode, reportedTxHash, commitment, receipt, blockNumber, includedAt,
    networkIdentity: installedClient.networkIdentityLabel(operation.terms.domain),
    simulated: [listingMode, directoryMode, paymentMode].includes('simulated-fixture'),
    protocol: installedClient.protocolView(operation), next: installedClient.purchaseNext(operation, paymentMode) };
}

function owned(accounts, accountId, wallet) {
  if (typeof wallet !== 'string' || accounts.walletOwner(wallet) !== accountId) throw notFound();
  return { accountId, wallet };
}

// The linked wallet a purchase call acts for, or OperationError not_found. A call naming an operation acts for that
// operation's buyer wallet: by handoff token (portal), whose handoff must still be open, or by account (MCP). prepare
// acts for the requested or only wallet of the account. Either way the account must own the wallet. The answer carries
// the named operation, if any.
function buyerResolver({ ops, accounts, now, readback }) {
  return (args = {}, action) => {
    if (args.operationId !== undefined) {
      const byHandoff = Object.hasOwn(args, 'token');
      const operation = byHandoff ? ops.getByHandoff(args.operationId, args.token) : ops.get(args.accountId, args.operationId);
      if (!operation || (args.accountId !== undefined && args.accountId !== operation.accountId)) throw notFound();
      if (byHandoff) {
        const access = purchaseReadAccess(operation, now);
        if (!access || (access === 'readback' && !readsPayment(action, args))) throw notFound();
        if (access === 'readback') readback(operation.id, args.token);
        if (access === 'readback' && action === 'reportWalletResult' && operation.status === 'settled_verified') {
          throw new OperationError('invalid_report', 'a settled purchase takes no new wallet report');
        }
      }
      return { ...owned(accounts, operation.accountId, operation.terms?.buyer?.wallet), operation };
    }
    const wallets = accounts.listWallets(args.accountId).map((w) => w.address);
    const wallet = args.walletAddress ?? (wallets.length === 1 ? wallets[0] : null);
    if (!wallets.includes(wallet)) throw notFound();
    return owned(accounts, args.accountId, wallet);
  };
}

const sellerUnverified = (why) => new OperationError('seller_listing_unverified', `${why}; nothing was signed or sent`);
const isObject = (value) => typeof value === 'object' && value !== null;

// The seller inputs of one buyer session: its policy, and a new reader of a purchase's approval at each lookup. The reader
// takes the session's own account and binding object, which the client compares by identity.
function sellerSessionInputs({ db, accountId, wallet, admission: { binding, currentLocal }, now, readVerifiedSeller }) {
  return {
    sessionPolicyFor: createSessionPolicyFor({ db, accountId, wallet, binding, currentLocal, now, readVerifiedSeller }),
    approvalReaderFor: (operation) => createDelegatedPurchaseApprovalReader({ db, accountId, purchaseId: operation.id, binding }),
  };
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
 * - `dispatchBuyerRecheck({ operation, invoke })` runs `invoke(service)` of the buyer's open session as the gated action
 *   protocolRecheck. Throws not_found without an open session.
 * - `dispatchBuyerProtocolAction({ operation, binding, action, invoke })` is the gate. A new order step calls `invoke`
 *   only after the session's own fresh verification of the saved Listing, its read-back and the policy check pass; a
 *   committed purchase's recovery calls it at once. Returns or throws what `invoke` does; throws TypeError for an action
 *   outside the gate and tp1_local_binding_changed for a session that is not the live one.
 * - `readVerifiedSeller({ operation, binding })` returns the verified Listing result this dispatch captured, after checking
 *   it against the current purchase and live session; throws seller_listing_unverified, not_found, invalid_state or
 *   tp1_local_binding_changed, and a failed check drops the capture.
 * - `preflightSellerAction({ operation, binding, action })` asks the live session's own `sessionPolicyFor`. It throws
 *   seller_session_policy_missing for a session without one, what that policy throws, seller_session_policy_invalid unless
 *   its `expiresAt` is a safe integer no later than the approval deadline, and session_key_expired once it is not after now.
 * - `isBuyerRecovery({ operation, binding })` is true only inside the matching committed recovery call of a live session.
 * - `sessionVerifier(verifier, session)` wraps a new session's verifier so that the gate can capture its answer, and
 *   `sessionOf(verifier)` returns the `{ accountId, wallet, admission }` a wrapped verifier was made for.
 */
function createSellerActionGate({ db, ops, accounts, now, buyerFor, open, lookup, stopped }) {
  const dispatches = new AsyncLocalStorage();
  const sessionsByVerifier = new WeakMap();

  function liveSession(accountId, wallet, binding) {
    owned(accounts, accountId, wallet);
    const session = lookup(accountId, wallet);
    if (!session || session.binding !== binding) throw bindingChanged();
    assertCurrentLocal({ binding, currentLocal: session.admission.currentLocal });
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

  function preflightSellerAction({ operation, binding, action }) {
    const { sessionPolicyFor } = liveSession(operation.accountId, operation.terms.buyer.wallet, binding);
    if (typeof sessionPolicyFor !== 'function') throw new OperationError('seller_session_policy_missing', `this buyer session has no seller session policy, so ${action} is refused`);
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

  // A running check of the same payment holds the claim that keeps two callers from telling the seller at once. A wallet report that meets
  // it is never answered as taken without the client: the page would not give its hash again. Past the link's end the client only saves the
  // hash and reads the chain, so that report needs no claim. Before it, the report waits for the check, and is refused when that takes too long.
  // After each wait the stop, the purchase and its link count as they are then (`reread` authenticates the caller again).
  async function takeWalletReport({ operation, binding, invoke, reread }) {
    let current = operation;
    for (let turn = 0; ; turn += 1) {
      if (purchaseReadAccess(current, now) === 'readback') return invoke();
      let asked = false;
      const answer = await withPaymentReport(db, now, current, () => { asked = true; return invoke(); });
      if (asked) return answer;
      if (current.status === 'settled_verified' && paymentRefused(current.state.protocol)) throw new OperationError('invalid_report', 'a settled purchase takes no new wallet report');
      if (turn >= REPORT_WAIT_TURNS) throw new OperationError('report_busy', 'another check of this purchase is still running, so this report was not saved; report it again');
      await sleep(REPORT_WAIT_MS);
      if (stopped()) throw new OperationError('writes_stopped', 'host stop refused: writes_stopped');
      current = reread();
      if (!current) throw notFound();
      liveSession(current.accountId, current.terms.buyer.wallet, binding);
    }
  }

  async function dispatchBuyerProtocolAction({ operation, binding, action, invoke, reread = () => ops.get(operation.accountId, operation.id) }) {
    const gateClass = gateClassOf(action, operation);
    if (!gateClass) throw new TypeError(`${action} is not a gated seller action`);
    const { id: operationId, accountId } = operation, wallet = operation.terms?.buyer?.wallet;
    const session = liveSession(accountId, wallet, binding);
    if (session.transportRefusal) throw session.transportRefusal;
    const dispatch = { live: true, recovering: false, action, binding, operationId, accountId, wallet, query: null, capture: null };
    return dispatches.run(dispatch, async () => {
      try {
        if (gateClass === 'order') await admitOrder(dispatch, operation, session);
        dispatch.recovering = gateClass === 'recovery';
        if (action === 'reportWalletResult') return await takeWalletReport({ operation, binding, invoke, reread });
        if (action === 'protocolRecheck') return await withPaymentReport(db, now, operation, invoke);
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

  async function dispatchBuyerAction({ accountId, wallet, action, args, relinkCancel = (call) => call() }) {
    const service = await open(accountId, wallet, { forRelay: true }), invoke = () => relinkCancel(() => service[action](args));
    if (!ORDER_ACTIONS.has(action) && !COMPLETION_ACTIONS.has(action) && !COMMITTED_ACTIONS.has(action)) {
      if (Object.hasOwn(args, 'token')) buyerFor(args, action);
      return invoke();
    }
    // Opening a session can take seconds, so the purchase and the credential are read again before the class is fixed.
    const { operation, ...buyer } = buyerFor(args, action);
    if (!operation || buyer.accountId !== accountId || buyer.wallet !== wallet) throw notFound();
    if (!gateClassOf(action, operation)) return invoke();
    const session = lookup(accountId, wallet);
    if (session?.service !== service) throw notFound();
    return dispatchBuyerProtocolAction({ operation, binding: session.binding, action, invoke, reread: () => buyerFor(args, action).operation });
  }

  async function dispatchBuyerBegin({ accountId, wallet, action, args }) {
    assertBeginAction(action);
    return dispatchBuyerAction({ accountId, wallet, action, args });
  }

  async function dispatchBuyerRecheck({ operation, invoke }) {
    const session = lookup(operation.accountId, operation.terms.buyer.wallet);
    if (!session) throw notFound();
    return dispatchBuyerProtocolAction({ operation, binding: session.binding, action: 'protocolRecheck', invoke: () => invoke(session.service) });
  }

  return { sessionVerifier, sessionOf: (verifier) => sessionsByVerifier.get(verifier), readVerifiedSeller, preflightSellerAction,
    dispatchBuyerProtocolAction, isBuyerRecovery, dispatchBuyerAction, dispatchBuyerBegin, dispatchBuyerRecheck };
}

function assertBeginAction(action) {
  if (!SESSION_BEGIN_ACTIONS.includes(action)) throw new TypeError(`${action} does not begin a seller session`);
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
 * coordinates, now, fetchImpl, buyerAccess, receiptFeeCeilings, buyerMandateCapOs, dacsProtocol, listingVerifier, service, onAgreementCreateClaimed }`,
 * adding the host claim hook only for the web approval flow. The factory's own error propagates. Throws TypeError before
 * that call when an input is missing or malformed, `dacsProtocol` names `sellerEndpoint` or `buyerAccess`, or
 * `listingVerifier` and `admission` are not those `sessionOf` knows for `accountId` and `wallet`. `buyerAccess` is null
 * only without a native seller commitment.
 */
function createProtocolSlot({ createProtocolPurchases, sessionOf, onAgreementCreateClaimed }) {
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
    if (onAgreementCreateClaimed) options.onAgreementCreateClaimed = onAgreementCreateClaimed;
    return createProtocolPurchases(options);
  };
}

// What a call of the client's own purchase service threw. Every other error of a purchase call is a refusal of this server.
const clientErrors = new WeakSet();
const fromClient = async (call) => {
  try { return await call(); } catch (error) {
    if (error instanceof OperationError) clientErrors.add(error);
    throw error;
  }
};
const markRefusals = (action) => async (args) => {
  try { return await action(args); } catch (error) {
    if (!clientErrors.has(error)) markOwnRefusal(error);
    throw error;
  }
};
const rawVerifyDeals = new WeakMap();
// A buyer session's own purchase service: the client's, each member called for its own purchase.
// With a `refusal` of the session's seller transport, every member that is no passive reader and verifyDeal, which can save a result, reject with it.
function heldService(service, refusal) {
  const guards = ([name, member]) => typeof member === 'function' && (!PURCHASE_SERVICE_PASSIVE.includes(name) || (refusal && name === 'verifyDeal'));
  const wrapped = Object.freeze({ ...service, ...Object.fromEntries(Object.entries(service).filter(guards).map(([name]) => [name, async (args) => {
    if (refusal) throw refusal;
    return runAsPurchase(args, () => fromClient(() => service[name](args)));
  }])) });
  rawVerifyDeals.set(wrapped, (args) => runAsPurchase(args, () => fromClient(() => service.verifyDeal(args))));
  return wrapped;
}

// What binds a purchase to its buyer, job, Listing and seller. Throws for a row that lacks one of the objects.
function sellerScope({ id, kind, accountId, terms, state }) {
  const { buyer, listing, protocol, seller } = terms;
  return [id, kind, accountId, buyer.accountId, buyer.wallet, protocol.jobId, protocol.sellerAgent, seller.claim,
    listing.listingId, listing.version, listing.contentHash, listing.anchor, state.protocol.listing.seller.publicEndpoint];
}

// Whether both rows of a committed purchase retain the same whole seller commitment and the very Listing its terms pin.
function sameCommitment(given, saved) {
  const { listing, commitment } = saved.state.protocol;
  return [commitment.contentHash, commitment.signer, commitment.committedAt].every((value) => value !== undefined && value !== null)
    && isDeepStrictEqual([given.state.protocol.listing, given.state.protocol.commitment], [listing, commitment]) && contentHash(listing) === saved.terms.listing.contentHash;
}

/**
 * Returns `delegatedCommandsFor(operation)` of one session `record`: where the client may send a purchase's seller request,
 * and the approval it must read first. It answers `{ endpoint, approval }` only for this buyer's own stored purchase, when the
 * given row names the same job, Listing and seller. The endpoint is the saved one, admitted by the Listing this very action
 * verified or, inside the recovery of a committed purchase, by the Listing and commitment both rows retain. `approval` is a
 * new reader for that one purchase, not called here. Anything else, a session that ended or changed included, answers
 * undefined. It is synchronous, reads the stored purchase once, writes and sends nothing and never throws.
 */
function createDelegatedCommandsFor({ record, ops, accounts, isCurrent, readVerifiedSeller, isBuyerRecovery }) {
  const { accountId, wallet, admission: { binding, currentLocal } } = record;
  function stands() {
    assertCurrentLocal({ binding, currentLocal });
    return isCurrent() === true && accounts.walletOwner(wallet) === accountId && record.admission.binding === binding;
  }
  function select(operation) {
    if (!stands()) return undefined;
    const current = ops.get(accountId, operation.id), scope = sellerScope(current), { buyer } = current.terms;
    if (current.kind !== 'purchase' || current.accountId !== accountId || buyer.accountId !== accountId || buyer.wallet !== wallet) return undefined;
    if (scope.some((value) => value === undefined || value === null) || !isDeepStrictEqual(sellerScope(operation), scope)) return undefined;
    const recovering = isBuyerRecovery({ operation: current, binding });
    if (recovering === false) {
      const verified = readVerifiedSeller({ operation: current, binding });
      if (verified?.transactable !== true || !isSavedSeller(verified, current)) return undefined;
    } else if (recovering !== true || !sameCommitment(operation, current)) return undefined;
    const endpoint = current.state.protocol.listing.seller.publicEndpoint;
    if (!isPublicEndpoint(endpoint) || new URL(endpoint).origin !== current.terms.protocol.sellerAgent) return undefined;
    const approval = record.approvalReaderFor(current);
    // Checked again after the readers above, with nothing in between.
    return stands() ? { endpoint, approval } : undefined;
  }
  return function delegatedCommandsFor(operation) {
    try { return select(operation); } catch { return undefined; }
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
// The lane read opens a buyer session, also for a purchase held after a restart, and only reads through it. The page's
// recheck can continue a signed Agreement in a buyer session, so for a held purchase it gets the passive reader and opens none. The recovery gate precedes payment
// readback and seller dispatch. A held purchase's status, evidence and plan come from
// the passive reader, and its status says so.
// `present()` says whether the process reader is really there: it can be built and has every passive member.
const REPORT_STAGES = new Set(['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'bundle-rejected']);
function restoreVerifiedReport(result, operation) {
  const delivery = result?.protocol?.delivery, saved = operation?.state?.protocol?.delivery, report = saved?.report;
  const hash = delivery?.deliverableRef?.contentHash;
  if (!delivery || typeof delivery !== 'object' || !REPORT_STAGES.has(result.protocol.stage)
    || result.protocol.layers?.service !== 'test-report-delivered-and-verified'
    || !/^[0-9a-f]{64}$/.test(hash ?? '') || saved?.deliverableRef?.contentHash !== hash
    || !report || typeof report !== 'object' || Array.isArray(report)) return result;
  try { if (contentHash(report) !== hash) return result; } catch { return result; }
  const clean = { ...report };
  delete clean.signature; delete clean.signatures;
  return { ...result, protocol: { ...result.protocol, delivery: { ...delivery, report: clean } } };
}
function createPassiveReaders({ ops, accounts, coordinates, now, open, lookup, settled, buildReader, tokens, off, held, linkChanged, canOpenSession, admitEffect, dispatchRecheck, mayRecheckBindingChanged, claimedRelink }) {
  const finalReads = new WeakMap();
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
  function livePurchase(operation, id, token) {
    const access = purchaseReadAccess(operation, now);
    if (!access || operation.id !== id) throw notFound();
    // A read past the approval window also needs the client's own portal admission.
    if (access === 'readback') {
      buyer(operation);
      try {
        const admitted = requireReader('portalOperation').portalOperation(id, token ?? ops.handoffTokenFor(id));
        if (admitted?.id !== id || admitted.accountId !== operation.accountId) throw notFound();
      } catch (error) {
        if (error?.code === 'not_found') throw notFound();
        throw error;
      }
    }
    return operation;
  }
  function buyer(operation) {
    return owned(accounts, operation.accountId, operation.terms?.buyer?.wallet);
  }
  function byLink(id, token) {
    const operation = livePurchase(ops.getByHandoff(id, token), id, token);
    buyer(operation);
    return operation;
  }
  function authenticated(snapshot) {
    const token = tokens.get(snapshot);
    if (!token) throw notFound();
    const operation = livePurchase(ops.getByHandoff(snapshot.id, token), snapshot.id, token);
    return { operation, token };
  }
  function sessionFor(name, operation) {
    requireReader(name);
    if (held.has(operation.id)) return null;
    const service = settled(operation.accountId, operation.terms?.buyer?.wallet, { acting: true });
    return service && sessionMember(name, service);
  }
  const readers = {
    portalOperation(id, token) {
      const operation = byLink(id, token);
      tokens.set(operation, token);
      return operation;
    },
    nativePaymentLaneRead: markRefusals(async ({ operationId, token, key }) => {
      const operation = byLink(operationId, token);
      requireReader('nativePaymentLaneRead');
      const service = await open(operation.accountId, operation.terms.buyer.wallet);
      byLink(operationId, token);
      if (settled(operation.accountId, operation.terms.buyer.wallet) !== service) throw notFound();
      const result = await fromClient(() => sessionMember('nativePaymentLaneRead', service).nativePaymentLaneRead({ operationId, token, key }));
      byLink(operationId, token);
      return result;
    }),
    status(accountId, id) {
      const operation = livePurchase(ops.get(accountId, id), id);
      const token = ops.handoffTokenFor(id);
      const service = sessionFor('status', operation) ?? reader;
      const result = service.status(accountId, id, token);
      tokens.set(result.operation, token);
      return { ...result, recoveryHeld: held.has(id), linkChanged: linkChanged(id) };
    },
    portalEvidence(snapshot) {
      const final = finalReads.get(snapshot);
      if (final) {
        finalReads.delete(snapshot);
        if (!closingPurchase({ ...final, operation: snapshot, ops, accounts, now })) throw notFound();
        return closingEvidence(snapshot, coordinates, ops);
      }
      const { operation, token } = authenticated(snapshot);
      const service = sessionFor('portalEvidence', operation) ?? reader;
      const result = service.portalEvidence(operation.id, token);
      return service === reader ? restoreVerifiedReport(result, operation) : result;
    },
    planRunning(snapshot) {
      const { operation } = authenticated(snapshot);
      const service = sessionFor('planRunning', operation);
      return service ? service.planRunning(operation) : false;
    },
    verifyDeal: markRefusals(async ({ accountId, operationId, txHash, attachOnly }) => {
      function admit() {
        const operation = livePurchase(ops.get(accountId, operationId), operationId);
        return { operation, wallet: buyer(operation).wallet };
      }
      const { operation: initial, wallet } = admit();
      const readback = purchaseReadAccess(initial, now) === 'readback';
      const service = requireReader('verifyDeal');
      const token = ops.handoffTokenFor(operationId);
      const request = { accountId, operationId, token, txHash };
      let result;
      // Only the page may attach a result. A normal service can continue a signed Agreement, so the page's session is used
      // for an unheld purchase, a verified node change or a claimed delivery after a wallet relink. The recovery
      // gate checks the purchase's row before anything is read back, whether that session is open already or opens here. With a
      // seller transport the seller gate then refuses the call for an order without a saved seller commitment, as it does a
      // recheck. Without one only an open payment is read back, and everything else gets the refusal of the transport.
      const plain = attachOnly === true && ((held.get(operationId) === 'recovery_binding_changed' && mayRecheckBindingChanged?.({ operationId, accountId, wallet }) === true)
        || claimedRelink?.({ operationId, accountId, wallet }) === true);
      if (attachOnly === true && (!held.has(operationId) || plain)) {
        const assertReadable = (record, { status }) => { if (record?.transportRefusal && !PAYMENT_OPEN_STATUSES.includes(status)) throw record.transportRefusal; };
        const current = lookup(accountId, wallet);
        assertReadable(current, initial);
        const input = { operationId, accountId, wallet, effect: 'protocolRecheck' }, marks = plain ? { plain: true } : undefined;
        const checkFirst = !current && canOpenSession?.(input, marks) === false;
        if (checkFirst) admitEffect(input, marks);
        const session = await open(accountId, wallet);
        const { operation, wallet: currentWallet } = admit();
        if (currentWallet !== wallet || settled(accountId, wallet) !== session) throw notFound();
        const opened = lookup(accountId, wallet);
        assertReadable(opened, operation);
        if (!checkFirst) admitEffect(input, marks);
        result = opened?.transportRefusal
          ? await rawVerifyDeals.get(opened.service)({ ...request, attachOnly: true })
          : await dispatchRecheck({ operation, invoke: (service) => runAsPurchase(request, () => fromClient(() => sessionMember('verifyDeal', service).verifyDeal({ ...request, attachOnly: true }))) });
      } else result = await fromClient(() => service.verifyDeal(request));
      if (readback && closingPurchase({ initial, operation: result.operation, token, ops, accounts, now })) {
        finalReads.set(result.operation, { initial, token });
        return { ...result, linkClosed: true };
      }
      admit();
      tokens.set(result.operation, token);
      return result;
    }),
  };
  return { readers, present };
}

/**
 * The reader a session's protocol asks before it frees a wallet: whether the signed relay took a signed step for a purchase's
 * payment. The client's `'native'` is this server's `'pay'`; any other kind throws TypeError signed_lane_kind_unknown. The
 * answer or error of `signedLane` passes unchanged, and without a reader the call throws. Only the exact answer `'unsigned'`
 * lets the client free the wallet.
 */
export function clientLaneReader(signedLane) {
  return ({ operationId, kind }) => {
    if (kind !== 'native') throw new TypeError('signed_lane_kind_unknown');
    return signedLane({ operationId, kind: 'pay' });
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
 * purchase its token authenticates, else null; `endPurchase`, a buyer's No or a
 * page that ran out; `shownPurchase`, the status the page and the chat show; the one `starts`, `delivery` and `relayAccess`; `createSwitchOnEvidencePorts`, `createNativeTransportFor`,
 * `createTp1Relay` and `createSignedAdmission({ tp1Relay })` (the signed relay
 * admission over that relay, or null); `admittedBindingFor(operation)`, the binding of the
 * buyer session of a purchase `readPurchase` returned, or null; and `close`, which ends the
 * sessions and closes their sources and the relay views before the connection. `preparedOwner` is a prepareSwitchOnOwner handle and
 * `recorderNamespace` the evidence recorder's subpath namespace, or null;
 * `nodeWalletNamespace` and `receiptsNamespace` the node-wallet and receipt subpath namespaces
 * the keyless sources and native inputs are made from (the installed ones when undefined);
 * `listingVerifierFactory` replaces the client's createListingVerifier, and `paymentCloseFactory` createPaymentClose: when it
 * throws, every purchase action rejects not_configured.
 * `preflight` is preflightSwitchOn's result; `stopped` the synchronous KILL
 * stop. Each buyer session's protocol purchases and purchase service, from
 * `purchaseClientNamespace` (the installed client root by default), take that
 * one `stopped`, the preflight's `feeCeilingOs` and its own chain reader. The protocol's
 * wallet agreement and every bridge it selects get the journal the evidence
 * ports bound and the session's keyless source capability, built over the
 * same `owner`, `stopped` and `feeCeilingOs`; a session refuses
 * wallet_journal_unavailable before a journal is bound. It also gets the one
 * signed lane reader the delivery and the relay use. The process reader uses
 * startup admission and the same stop and chain without a fee ceiling.
 * `close()` returns one promise for every call; it never rejects. It closes the
 * session sources, then the relay views, the signed relay transport and the
 * node connection, each step running even if an earlier one failed (a failure
 * is logged as switch_on_close_failed). Rejects ConfigError
 * fee_ceiling_required, before anything is built, when `chain` has no
 * getTransactionFees. Never rejects for a failed binding; otherwise rejects
 * only with a database error.
 */
export async function composeSdkPurchasesOn({ config, db, accounts, ops, coordinates, challenges, directory, chain, fetchImpl, now, logger, stopped, stoppedNow = null, preflight,
  held = new Map(), purchaseClientNamespace = installedClient, preparedOwner = null, recorderNamespace = null, nodeWalletNamespace, receiptsNamespace, listingVerifierFactory = createListingVerifier,
  paymentCloseFactory = createPaymentClose }) {
  // Both purchase factories compare each paid write's network fee with the ceiling, so the chain reader must read it.
  if (typeof chain?.getTransactionFees !== 'function') throw feeCeilingRequired('the chain reader does not read the network fee');
  const { feeCeilingOs, createPurchaseWalletBridge } = preflight;
  const { createPurchaseService, createProtocolPurchases, createSourceDemoSellerTransport } = purchaseClientNamespace;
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
  // A buyer session's own reader refuses once that session is retired, so a client call that still holds it stops there.
  const objectsFor = (binding, key) => {
    const admission = { binding, currentLocal() {
      if (key?.retired()) throw bindingChanged();
      return owner.currentLocal();
    } };
    return { admission, verifier: registering(listingVerifierFactory({ admission, directory, chain })) };
  };
  const atStartup = startupResult.ok ? objectsFor(startupResult.binding) : null;
  // The one seam read: the evidence recorder, the keyless source and the native session functions, with the missing list their factories check.
  const { evidenceRecorderFactory: recorderFactory, keylessPurchaseSource, missing, ...nativeParts } = readActivationSeams(purchaseClientNamespace, { recorderNamespace, nodeWalletNamespace, receiptsNamespace });
  // The journal the evidence ports bound, or null before that.
  let boundJournal = null;
  const walletParts = createSessionWalletParts({ journalOf: () => boundJournal, owner, stopped, feeCeilingOs, keylessPurchaseSource, missing, logger });
  const nativeCapabilities = createNativeSessionCapabilities({ ...nativeParts, accounts, owner, stopped, feeCeilingOs, missing, logger });

  // The authority token of one buyer session. A build that lost its session meanwhile answers not_found either way.
  async function admitSession({ binding, currentLocal }, key) {
    try {
      const token = await admitTp1Authority({ binding, currentLocal });
      if (!key.current()) throw notFound();
      return token;
    } catch (error) {
      if (!key.current()) throw notFound();
      if (error?.code === 'profile_not_admitted') throw error;
      throw new OperationError(tp1Code(error), 'the TP-1 authority of this purchase session was not admitted', undefined, { cause: error });
    }
  }
  // The operation store of one buyer session: a purchase it creates is saved together with its recovery row, or not at all when the
  // session is no longer current. A repeated prepare gets the saved purchase and writes no row, also when that one has none. A
  // cancel that passed a new wallet link is decided again when the client reads its purchase: without payment coordinates the
  // client saves the end in that same tick.
  const preparingOps = ({ accountId, wallet, key }) => Object.create(ops, { createIdempotent: { enumerable: true, value: (input) => transaction(db, () => {
    const saved = ops.createIdempotent(input);
    if (!saved.created) return saved;
    // Recheck inside the insert transaction after listing verification. Count this new row just once.
    if (boundJournal) assertJournalRoom({ journal: boundJournal, db, accountId, operationId: saved.operation.id, phase: 'start', now });
    if (!key.current()) throw notFound();
    if ((stoppedNow ?? stopped)?.()) throw new OperationError('writes_stopped', 'host stop refused: writes_stopped');
    rows.create({ operationId: saved.operation.id, accountId, wallet, accounts, currentBindingDigest });
    return saved;
  }) }, get: { enumerable: true, value: (owner, id) => {
    const passed = relinkedCancels.getStore();
    if (passed?.operationId === id && !mayCancelRelinked(passed)) {
      const code = held.has(id) ? 'recovery_held' : 'recovery_generation_changed';
      throw new OperationError(code, code);
    }
    return ops.get(owner, id);
  } } });
  // Whether a session still has the binding and node connection it was admitted with; true while it is being built.
  function stillAdmitted({ bound }) {
    if (!bound) return true;
    const { admission: { binding, currentLocal }, admitted } = bound;
    try { assertCurrentLocal(admitted); } catch { return false; }
    return binding === admitted.binding && currentLocal === admitted.currentLocal;
  }
  // Keep the buyer protocol private to its service and the read-only CREATE check.
  const createReaders = new WeakMap();
  const { open, openRecord, lookup, settled, retireAll } = createBuyerSessions({
    live: (entry) => accounts.walletOwner(entry.wallet) === entry.accountId && accounts.walletLinkGeneration(entry.wallet) === entry.link && stillAdmitted(entry),
    linkOf: accounts.walletLinkGeneration,
    // Set by close() below, before its first await.
    shuttingDown: () => closing,
    // Both are detached in this turn; the evidence source closes first.
    dispose: (session) => walletParts.closeSession(session, nativeCapabilities.closeSession(session)),
    build: sessionBuilder(async ({ accountId, wallet, key }) => {
      const claim = claimForAddress(wallet);
      let binding;
      try {
        binding = await withinDeadline(() => bind(() => claim));
      } catch (error) {
        throw new OperationError(tp1Code(error), 'the TP-1 binding for this purchase session failed', undefined, { cause: error });
      }
      if (!key.current()) throw notFound();
      const { admission, verifier: listingVerifier } = objectsFor(binding, key);
      const parts = await walletParts.partsFor({ session: key.session, admission }), { journal, sourceCapability, rpcUrl, network } = parts;
      if (!key.current()) throw notFound();
      const sessionChain = sessionChainReader({ chain, owner, sourceCapability, key, timeoutMs: config.chain.timeoutMs, db, wallet });
      const token = await admitSession(admission, key);
      // A new purchase needs portalEvidence to return its approval link. Keep the
      // client's admission, stop and Listing checks, but refuse before funding
      // reads or an insert unless the process's passive reader is there. Rechecks
      // name their existing purchase and still use the session's verifier. The
      // seller gate's own query names none, so without that reader it refuses too.
      const verifier = sellerGate.sessionVerifier({ async verify(request) {
        const result = await listingVerifier.verify(request);
        if (result.transactable && request.purchaseId === undefined && !passive.present()) {
          throw new OperationError('not_configured', 'sdk_part_missing: P19', { part: 'P19' });
        }
        return result;
      } }, { accountId, wallet, admission });
      const bridgeFor = createBridgeSelector({ createPurchaseWalletBridge, contextOf: () => ({ journal, sourceCapability }),
        requestWalletFor: (operationId) => delivery.walletFactoryFor(operationId), rpcUrl, network });
      const { readVerifiedSeller, isBuyerRecovery } = sellerGate, { currentLocal } = admission;
      const record = { accountId, wallet, binding, admission, admitted: Object.freeze({ ...admission }), verifier, token, sources: null,
        boundary: effectBoundary({ binding, currentLocal, stopped, feeCeilingOs }), ...sellerSessionInputs({ db, accountId, wallet, admission, now, readVerifiedSeller }) };
      const { boundary: effects, sessionPolicyFor } = record;
      const delegatedCommandsFor = createDelegatedCommandsFor({ record, ops, accounts, isCurrent: key.current, readVerifiedSeller, isBuyerRecovery });
      // Without an admitted transport alone, the session still opens for passive reads, so a payment that may be out can be read back.
      let transport = null, transportRefusal = null;
      try { transport = createSourceDemoSellerTransport({ authority: token, binding, sessionPolicyFor, endpointProofFor, effectBoundary: effects, delegatedCommandsFor }); } catch (error) {
        if (error?.code !== 'profile_not_admitted') throw error;
        transportRefusal = error;
      }
      if (!transportRefusal && (transport.sessionPolicyFor !== sessionPolicyFor || transport.effectBoundary !== effects || transport.delegatedCommandsFor !== delegatedCommandsFor)) {
        throw new TypeError('the seller transport does not carry the inputs of this buyer session');
      }
      const { buyerAccess, receiptFeeCeilings, buyerMandateCapOs, ...native } = await nativeCapabilities.forSession({ session: key.session, accountId, wallet, admission, parts });
      if (!key.current()) throw notFound();
      try {
        if (sourceCapability.journal !== journal || typeof journal?.journalId !== 'string' || !journal.journalId) throw bindingChanged();
        key.tieJournal({ owner, authority: token, binding, journal, buyer: claim });
      } catch (error) {
        throw new OperationError('buyer_journal_tie_refused', 'Nothing was sent by this step. Do not pay again. Try again later.', undefined, { cause: error });
      }
      // One protocol per session, built with the service's own stop, ceiling and chain over the session's own inputs. Without
      // its delivery inputs the client would prepare a purchase whose delivery nobody can check, so they are checked here.
      const made = { ...native, sellerTransport: transport };
      const ownPurchase = (id) => {
        const operation = typeof id === 'string' ? ops.get(accountId, id) : null;
        if (operation?.kind !== 'purchase' || operation.accountId !== accountId || operation.terms?.buyer?.wallet !== wallet) throw notFound();
      };
      const sessionLane = (query) => {
        ownPurchase(query.operationId);
        return signedLane(query);
      };
      // The closing action compares the account and the payer it is given with the purchase, so this session closes only its own payments.
      const sessionClose = Object.freeze((input) => {
        ownPurchase(input?.operationId);
        return closePayment(input);
      });
      const dacsProtocol = { walletAgreement: { bridgeFor, rpcUrl, network, journal, sourceCapability, readAgreementDelivery: delivery.releaseRecord }, closePayment: closePayment && sessionClose, ...made, signedLane: clientLaneReader(sessionLane) };
      checkNativeInputs({ session: key.session, made, dacsProtocol });
      const protocol = buildProtocolForBuyer({ accountId, wallet, admission, stopped, chain: sessionChain, feeCeilingOs, db, store: purchaseStore, ops, coordinates, now, fetchImpl,
        buyerAccess, receiptFeeCeilings, buyerMandateCapOs, dacsProtocol, listingVerifier: verifier, service: TP1_SERVICES[0] });
      const feeLimits = { feeCeilingOs, receiptFeeCeilings, buyerMandateCapOs };
      const verifyCreate = (operation, input) => bridgeFor(operation).verifyReceipt(input);
      createReaders.set(record, { protocol, verifyCreate, feeLimits });
      return Object.assign(record, { delegatedCommandsFor, transport, transportRefusal, service: heldService(createPurchaseService({ ...shared, ops: preparingOps({ accountId, wallet, key }), chain: sessionChain, admission, verifier, protocol, stopped, feeCeilingOs }), transportRefusal) });
    }),
  });
  const buyerFor = buyerResolver({ ops, accounts, now, readback: (id, token) => passive.readers.portalOperation(id, token) });
  const sellerGate = createSellerActionGate({ db, ops, accounts, now, buyerFor, open, lookup, stopped: () => (stoppedNow ?? stopped)?.() });
  const rows = createRecoveryRows({ db, now, provenUnfetched: id => delivery.provenUnfetched(id) });
  const digest = startupResult.ok && bindingDigestOf(startupResult.binding);
  function currentBindingDigest() {
    if (!startupResult.ok) throw refused();
    return digest;
  }
  const reserveEffectIds = args => rows.reserve({ ...args, accounts, currentBindingDigest });
  // Of the causes of a hold only the restart itself and the new link pass. Every other one refuses, as in the cancel after a restart.
  const RELINK_CAUSES = [undefined, 'recovery_readback_only', 'recovery_generation_changed'];
  const onlyRelinked = (args, holds) => RELINK_CAUSES.includes(held.get(args.operationId)) && rows.onlyRelinked({ ...args, accounts, currentBindingDigest }, holds);
  // Whether the buyer's cancel may pass a new link of the same wallet: nothing of the purchase waits at a wallet or was paid. On a
  // purchase held after a restart a saved pause refuses it, as it refuses every other cancel there (createRestartCancel).
  const savedPause = db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ? LIMIT 1');
  const mayCancelRelinked = ({ accountId, operationId, wallet }) => onlyRelinked({ accountId, operationId, wallet }, () => !(held.has(operationId) && savedPause.get(operationId))
    && unissuedPurchase({ db, coordinates, delivery, signedLane, accountId, operationId }));
  // Whether the purchase is paid and verified, so that its delivery may be checked under a new link of the same wallet.
  const mayRecheckRelinked = args => onlyRelinked(args, () => ops.get(args.accountId, args.operationId).status === 'settled_verified' && Boolean(coordinates.get(args.operationId)?.verifiedAt));
  const mayDeliverRelinked = args => Boolean(savedPause.get(args.operationId)) && mayRecheckRelinked(args);
  function claimedRelink(args) {
    const report = paymentReports.getStore();
    return report?.restart && report.db === db && report.id === args.operationId && mayDeliverRelinked(args);
  }
  // Whether a purchase held after a node change shares the server's proven chain and may be read back without lifting its hold.
  const termsRow = db.prepare("SELECT terms, terms_hash FROM operations WHERE id = ? AND kind = 'purchase'");
  // The result of this server's latest network check is for display only.
  const unprovenChains = new Set();
  const isNodeChangedReadback = ({ operationId }) => {
    if (!chain || held.get(operationId) !== 'recovery_binding_changed') return false;
    try {
      const row = termsRow.get(operationId);
      return Boolean(row) && savedChainMatches(JSON.parse(row.terms), row.terms_hash, { network: chain.network, chainIdentity: chain.pinnedIdentity });
    } catch { return false; }
  };
  const mayRecheckBindingChanged = ({ accountId, operationId, wallet }) => {
    if (!isNodeChangedReadback({ operationId })) return false;
    try {
      const row = rows.get(operationId);
      if (!row || !['active', 'recovered', 'recovering'].includes(row.state) || row.account_id !== accountId || row.wallet !== wallet
        || accounts.walletOwner(wallet) !== accountId || accounts.walletLinkGeneration(wallet) !== row.binding_generation) return false;
      return ops.get(accountId, operationId).status === 'settled_verified' && Boolean(coordinates.get(operationId)?.verifiedAt);
    } catch { return false; }
  };
  // The cancel that passed a new wallet link, for the client call that runs it; the session's operation store asks for it.
  const relinkedCancels = new AsyncLocalStorage();
  const relinkDecision = args => mayCancelRelinked(args) ? Object.freeze({ relinkCancel: call => relinkedCancels.run(args, call) }) : undefined;
  let beforeAdmittedEffect;
  function installRecoveryGate(gate) {
    if (beforeAdmittedEffect) throw new TypeError('recovery_gate_already_installed');
    if (!gate || !Object.hasOwn(gate, 'beforeAdmittedEffect') || typeof gate.beforeAdmittedEffect !== 'function' || Reflect.ownKeys(gate).length !== 1) {
      throw new TypeError('expected only beforeAdmittedEffect');
    }
    beforeAdmittedEffect = gate.beforeAdmittedEffect;
  }
  // The gate is installed after this composition returns, so it is looked up at each call. The mark `plain` is a recheck that ends no
  // pause and attaches nothing, the only one that passes a new wallet link; `resume` is the buyer's click that ends one.
  function admitEffect({ operationId, accountId, wallet, effect }, marks) {
    if (!beforeAdmittedEffect) throw new OperationError('recovery_gate_missing', 'purchase admission is not ready');
    return beforeAdmittedEffect({ operationId, accountId, wallet, effect }, marks);
  }
  // Only open a passive session ahead of the gate for a purchase that can proceed. A missing row, a restart
  // hold or a new wallet link still gets the gate's own refusal before a bind. The gate decides every effect.
  function canOpenSession({ operationId, accountId, wallet, effect }, marks) {
    if (!beforeAdmittedEffect) return false;
    const row = rows.get(operationId);
    if (!row) return false;
    if (!held.has(operationId) && row.binding_generation === accounts.walletLinkGeneration(wallet)) {
      if (row.account_id !== accountId || row.wallet !== wallet || row.startup_binding_digest !== digest) return false;
      if (row.state === 'active') return true;
    }
    const buyer = { operationId, accountId, wallet };
    if (effect === 'cancel') return mayCancelRelinked(buyer);
    if (effect === 'protocolRecheck') return (marks?.plain === true && mayRecheckRelinked(buyer))
      || ((marks?.plain === true || marks?.resume === true) && mayRecheckBindingChanged(buyer));
    try { return effect === 'retireUnsentAgreementPlan' && row.startup_binding_digest === digest && delivery.provenUnfetched(operationId); } catch { return false; }
  }
  const tokens = new WeakMap();
  const off = createPurchasesOff();
  function buildReader() {
    const options = { admission: atStartup.admission, stopped, passiveOnly: true };
    // Without a buyer access the client refuses to read a purchase that declares a seller commitment. This reader signs
    // and sends nothing, and the readers above check the account and, where it matters, the wallet's link.
    const buyerAccess = Object.freeze({ assertWallet() {} });
    const protocol = createProtocolPurchases({ ...options, db, ops, coordinates, store: purchaseStore, fetchImpl, now, chain, buyerAccess });
    return createPurchaseService({ ...shared, ...options, verifier: atStartup.verifier, protocol });
  }
  const passive = atStartup ? createPassiveReaders({ ops, accounts, coordinates, now, open, lookup, settled, buildReader, tokens, off, held,
    linkChanged: id => {
      try {
        const row = rows.get(id);
        return Boolean(row) && (accounts.walletOwner(row.wallet) !== row.account_id || accounts.walletLinkGeneration(row.wallet) !== row.binding_generation);
      } catch { return true; }
    }, canOpenSession, admitEffect,
    dispatchRecheck: sellerGate.dispatchBuyerRecheck, mayRecheckBindingChanged, claimedRelink }) : { readers: off, present: () => false };
  const facade = {};
  for (const name of PURCHASE_SERVICE_PASSIVE) facade[name] = passive.readers[name];
  // A purchase action needs the Agreement mode before any buyer session, node read or client
  // call. Returns the buyer the action acts for.
  function admitBuyer(name, args) {
    if (!startupResult.ok) throw refused();
    if (!closePayment) throw new OperationError('not_configured', 'this server cannot close a stopped payment, so no purchase can start', { part: 'closePayment' });
    if (name === 'prepare' && relayMissing) throw new OperationError('not_configured', 'this server cannot take a signed request from a wallet, so no purchase can start', { part: 'signedRelay' });
    if (name !== 'prepare' && !validRecoveryId(args?.operationId)) {
      throw new OperationError('invalid_request', 'a purchase id is required');
    }
    const { accountId, wallet, operation } = buyerFor(args, name);
    assertAgreementMode(name, { args, operation });
    return { accountId, wallet };
  }
  // Dispatch in the same turn as admission, including after a shared session build.
  async function admitAction(name, args, invoke, begin) {
    const { accountId, wallet } = admitBuyer(name, args);
    if (begin && (begin.accountId !== accountId || begin.wallet !== wallet)) throw notFound();
    // Another wallet than the purchase's own is refused before anything is saved or read.
    if (!begin && name !== 'prepare' && args.address !== undefined && args.address !== wallet) {
      throw new OperationError('wrong_wallet', 'connect the wallet bound to this purchase');
    }
    let decision;
    // Only an action that was admitted above reserves anything.
    if (name !== 'prepare') {
      if ((stoppedNow ?? stopped)?.()) throw new OperationError('writes_stopped', 'host stop refused: writes_stopped');
      // A repeated cancel can answer from the saved cancellation, including when its recovery row has ended.
      const current = lookup(accountId, wallet), ended = name === 'cancel' && ops.get(accountId, args.operationId)?.status === 'cancelled';
      if (current?.transportRefusal && !ended) throw current.transportRefusal;
      const input = { operationId: args.operationId, accountId, wallet, effect: name };
      const marks = { plain: name === 'protocolRecheck' && args.resume === undefined && args.resumeSuspensionId === undefined, resume: name === 'protocolRecheck' && args.resume === true };
      const opens = !current && !ended && canOpenSession(input, marks);
      if (opens) {
        const opened = WITHDRAWABLE_ACTIONS.has(name)
          ? await withWithdrawalGuard({ db, accountId, operationId: input.operationId, invoke: () => openRecord(accountId, wallet) })
          : await openRecord(accountId, wallet);
        const buyer = admitBuyer(name, args);
        if (buyer.accountId !== accountId || buyer.wallet !== wallet || args.operationId !== input.operationId || lookup(accountId, wallet) !== opened) throw notFound();
        if ((stoppedNow ?? stopped)?.()) throw new OperationError('writes_stopped', 'host stop refused: writes_stopped');
        if (opened.transportRefusal) throw opened.transportRefusal;
      }
      try { decision = admitEffect(input, begin ? undefined : marks); } catch (error) {
        // A payment that was handed out while the session of its cancel opened gets no grant any more, also when the cancel is refused.
        if (opens && name === 'cancel') closeHandout(args.operationId);
        throw error;
      }
    } else {
      const current = lookup(accountId, wallet);
      if (current?.transportRefusal) throw current.transportRefusal;
    }
    return invoke({ accountId, wallet, ...(name === 'cancel' && decision?.relinkCancel ? { relinkCancel: decision.relinkCancel } : {}) });
  }
  // The buyer's `cancel` and `prepare` also free the wallet of an ended purchase whose Agreement never reached it. The release
  // goes through `act` itself, so the other purchase passes every step of its own.
  const act = (name, args) => admitAction(name, args, buyer => {
    const invoke = () => sellerGate.dispatchBuyerAction({ ...buyer, action: name, args });
    return WITHDRAWABLE_ACTIONS.has(name) ? withWithdrawalGuard({ db, accountId: buyer.accountId, operationId: args.operationId, invoke }) : invoke();
  });
  const end = args => {
    let paymentSigned = false;
    const ended = endAgreement({ ...args, db, ops, delivery, now, signedLane(input) {
      const lane = signedLane(input);
      paymentSigned = lane === 'signed';
      return lane;
    } });
    return paymentSigned ? { ...ended, paymentSigned } : ended;
  };
  const release = buyer => releaseUnsentAgreement({ ...buyer, act, end, retireFetched: fetchedRequest.retireFetched, delivery, signedLane, ops, now, stopped: () => (stoppedNow ?? stopped)?.() });
  // A handout that still waits for its grant gets none from here on, so the cancel frees no wallet whose payment is on its way.
  // When this cannot be read or saved the cancel ends here with that error, and the client is not asked.
  const unclosed = new WeakSet();
  function closeHandout(operationId) {
    try { transaction(db, () => { if (!hasPayGrant(db, operationId)) handoutMarks.close(operationId); }); }
    catch (error) {
      logger.warn('payment_handout_close_failed', { operationId, cause: error?.code ?? 'unknown' });
      unclosed.add(error);
      throw error;
    }
  }
  const actAndRelease = (name, args) => admitAction(name, args, async buyer => {
    await open(buyer.accountId, buyer.wallet, { forRelay: true });
    if (name === 'cancel') {
      const { operationId } = args, { accountId } = buyer;
      const purchase = ops.get(accountId, operationId);
      if (['agreement_pending', 'awaiting_approval', 'approved'].includes(purchase?.status)
        && (signedLane({ operationId, kind: 'pay' }) !== 'unsigned'
          || (purchase.status === 'agreement_pending' && !delivery.releaseRecord({ operationId, accountId }).complete))) {
        throw new OperationError('recovery_held', 'It is not known whether the wallet signed or sent this request. Do not approve it again.');
      }
      let payLane = 'unknown';
      try { payLane = signedLane({ operationId, kind: 'pay' }); } catch { /* Unreadable relay records keep the payment held. */ }
      if (paymentIsOut(purchase?.status) && payLane === 'unknown') {
        return keepPaymentHeld(args, { refusal: new OperationError('recovery_held', 'The payment outcome is unknown.') });
      }
      closeHandout(operationId);
    }
    // At `prepare` the release runs first, so the room of an ended purchase is free when it is asked.
    const answer = await withWalletRelease(name, () => {
      if (name === 'prepare' && boundJournal) {
        try {
          assertJournalRoom({ journal: boundJournal, db, accountId: buyer.accountId, phase: 'start', now });
        } catch (error) {
          if (error?.code !== 'journal_capacity' && error?.code !== 'prepared_purchase_limit') throw error;
          // A repeat needs no new room and adds no preparation. The client still checks the saved request.
          const key = args.idempotencyKey;
          if (typeof key !== 'string' || !key || !ops.findByKey(buyer.accountId, 'purchase', key)) throw error;
        }
      }
      return sellerGate.dispatchBuyerAction({ ...buyer, action: name, args });
    }, () => release(buyer));
    if (name === 'cancel' && answer.cancelled === false && paymentIsOut(answer.operation?.status)) return keepPaymentHeld(args, { answer });
    return answer;
  });
  /**
   * Ends a purchase whose Agreement request no wallet fetched (`endAgreement`), or whose fetched request is proven spent or unused.
   * A view can check an expired unused request. Resolves `{ ended, walletRelease }`, the release being null when there
   * was none to make. It opens no session of its own, and rejects with the refusal of a purchase action before it writes.
   */
  async function endPurchase({ accountId, operationId, why }) {
    const buyer = admitBuyer('cancel', { accountId, operationId });
    if (why === 'agreement' && held.get(operationId) === 'recovery_readback_only'
      && ['awaiting_approval', 'approved'].includes(ops.get(accountId, operationId)?.status)) {
      const answer = await cancelHeld({ ...buyer, operationId });
      return { ended: { state: 'ended', page: 'agreement', recordedOrder: true, message: answer.message }, walletRelease: null };
    }
    if (why === 'agreement' && ops.get(accountId, operationId)?.status === 'cancelled'
      && repeatedCancel({ accountId, operationId })
      && ops.history(operationId).at(-1)?.data?.reason === RECORDED_ORDER_CANCEL_REASON) {
      if ((stoppedNow ?? stopped)?.()) throw new OperationError('writes_stopped', 'writes are stopped, so this purchase was not cancelled');
      const row = rows.get(operationId);
      if (row?.account_id !== accountId || row.wallet !== buyer.wallet || accounts.walletOwner(buyer.wallet) !== accountId
        || row.binding_generation !== accounts.walletLinkGeneration(buyer.wallet)) {
        throw new OperationError('recovery_held', 'the saved recovery context changed, so the purchase stays held');
      }
      held.delete(operationId);
      return { ended: { state: 'ended', page: 'agreement', recordedOrder: true, message: recordedOrderEndedText(operationId) }, walletRelease: null };
    }
    let ended = end({ accountId, operationId, why });
    if (ended.state === 'already-started' && (why !== 'expired' || delivery.unsignedRequest(operationId)?.mark)
      && await fetchedRequest.retireFetched(operationId, why === 'agreement')) ended = { state: 'ended', page: 'agreement', retired: true };
    if (ended.retired && delivery.releaseRecord({ accountId, operationId }).delivery?.signer === 'closed-unused') ended.unused = true;
    return { ended, walletRelease: ended.state === 'ended' && anchorStands(lastAnchorEvent(ops, operationId)) ? await release(buyer) : null };
  }
  // The relay records a signature lease against this purchase's approved payload.
  const leasedPayment = db.prepare(`SELECT 1 FROM signed_relay_grants WHERE operation_id=? AND account_id=? AND kind='pay'
    AND lane_stage='signed' AND approved_hash=? AND lease_hash IS NOT NULL AND confirmed_hash IS NULL`);
  // Record an unresolved cancel once. Re-read the payment under the lock in case another action finished it.
  const keepPaymentHeld = ({ accountId, operationId }, { refusal, answer }) => transaction(db, () => {
    const unreadable = error => {
      const code = error?.code;
      logger.warn('purchase_recovery_lane_unreadable', { operationId, code: typeof code === 'string' && /^[\w-]{1,64}$/.test(code) ? code : 'unknown' });
    };
    let operation;
    try { operation = ops.get(accountId, operationId); }
    catch (error) {
      unreadable(error);
      // Recheck only the buyer's saved operation under this lock. Its current status is required.
      operation = ops.get(accountId, operationId);
    }
    const { id, status } = operation;
    if (!paymentIsOut(status)) {
      if (answer) {
        const release = answer.walletRelease ? { walletRelease: answer.walletRelease } : {};
        return status === 'cancelled'
          ? { operation, cancelled: true, message: alreadyCancelledText(id), ...release }
          : { operation, cancelled: false, ...release };
      }
      throw refusal;
    }
    let message = paymentKeptText(id);
    try {
      const coords = coordinates.get(id);
      if (answer && (coords?.reportedTxHash || signedLane({ operationId, kind: 'pay' }) === 'unsigned')) return { ...answer, operation };
      if (coords?.payloadHash && leasedPayment.get(id, accountId, coords.payloadHash)
        && !leaseNeverUsed(db, { operationId, kind: 'pay' })) {
        message = `Not cancelled: the wallet may already have started signing or sending this payment, so it may be on its way. ${id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`;
      }
    } catch (error) {
      unreadable(error);
    }
    return { ...answer, cancelled: false, message, operation: status === 'payment_uncertain' ? operation
      : ops.transition(id, status, 'payment_uncertain', { data: { reason: 'cancel refused: nothing on record proves that this payment can no longer be made; readback only' } }) };
  });
  async function cancelPurchase(name, args) {
    if (!held.has(args?.operationId)) {
      try { return await actAndRelease(name, args); } catch (error) {
        // A payment that is saved as uncertain already stays as it is, so the buyer reads that instead of the store's error.
        const isKept = unclosed.has(error) && ops.get(args.accountId, args.operationId)?.status === 'payment_uncertain';
        if (isKept || isUnprovenCancel(error)) return keepPaymentHeld(args, { refusal: error });
        // A purchase that a cancel ended refuses every later action: its row ended, its link changed, its status is final or its
        // session has no seller transport. Asked again, the cancel only says so.
        if (!['recovery_held', 'recovery_binding_changed', 'recovery_generation_changed', 'invalid_state', 'profile_not_admitted'].includes(error?.code)) throw error;
        const { operation } = buyerFor(args), again = repeatedCancel({ accountId: operation.accountId, operationId: operation.id });
        if (again) return again;
        // A recheck can recover the payment hash from the journal. Only readback can settle that payment.
        if (operation.status === 'broadcast_reported' && error.code === 'invalid_state' && !error.details?.suspensionWriteError) {
          const hash = coordinates.get(operation.id)?.reportedTxHash;
          if (hash && ops.history(operation.id).some(({ type, data }) => type === 'broadcast_reported' && data?.source === 'retained-native-journal' && data.txHash === hash)) {
            return { operation, cancelled: false, message: paymentKeptText(operation.id) };
          }
        }
        if (operation.status !== 'cancelled' || error.details?.cause !== 'terminal') throw error;
        return { operation, cancelled: true, message: alreadyCancelledText(operation.id) };
      }
    }
    let buyer;
    try { buyer = admitBuyer(name, args); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new OperationError('recovery_held', 'the saved purchase state is unreadable, so this purchase was not cancelled',
        { cause: held.get(args.operationId), reason: 'state_unreadable' });
    }
    const purchase = { ...buyer, operationId: args.operationId };
    if (mayCancelRelinked(purchase)) return actAndRelease(name, args);
    try {
      const answer = await cancelHeld(purchase);
      return answer.message ? answer : { ...answer, message: alreadyCancelledText(args.operationId) };
    } catch (error) {
      // The hold stays: only the cancel after a restart ends one, when the record is its own.
      const again = error?.code === 'recovery_held' ? repeatedCancel(purchase) : null;
      if (!again) throw error;
      return again;
    }
  }
  // Every member that is not a passive reader is a purchase action; one that can reach a seller passes the gate.
  for (const name of PURCHASE_SERVICE_ACTIVE) {
    facade[name] = async (args) => {
      if (SESSION_RENEWALS.includes(name)) {
        return admitAction(name, args, () => {
          throw new OperationError('session_gone_reapprove', 'a seller session is never renewed under an earlier approval; prepare the purchase again');
        });
      }
      const result = await (name === 'cancel' ? cancelPurchase : name === 'prepare' ? actAndRelease : act)(name, args);
      // This member needs action admission but returns only a wallet lane read.
      if (name === 'nativePaymentLane') buyerFor(args);
      const answered = result?.operation;
      if (answered && typeof answered === 'object') {
        tokens.set(answered, Object.hasOwn(args, 'token') ? args.token : ops.handoffTokenFor(answered.id));
      }
      return result;
    };
  }
  const purchases = Object.freeze({ ...facade, ...Object.fromEntries(Object.entries(facade)
    .filter(([name]) => PURCHASE_SERVICE_ACTIVE.includes(name)).map(([name, action]) => [name, markRefusals(action)])) });
  // A seller session's two begin steps for the buyer `accountId` and `wallet`, behind the same admission as a purchase
  // action; throws TypeError for any other action, not_found when the purchase is another buyer's, and writes_stopped when
  // the stop check answers true, all before anything is reserved.
  async function dispatchBuyerBegin({ accountId, wallet, action, args }) {
    assertBeginAction(action);
    return admitAction(action, args, buyer => sellerGate.dispatchBuyerBegin({ ...buyer, action, args }), { accountId, wallet });
  }
  // The slot takes only the verifier and admission of a session this facade opened.
  const buildProtocolForBuyer = createProtocolSlot({ createProtocolPurchases, sessionOf: sellerGate.sessionOf,
    onAgreementCreateClaimed: config.intentApproval === 'on' ? claim => delivery.onAgreementCreateClaimed(claim) : undefined });
  sellerSessionParts.set(purchases, Object.freeze({ dispatchBuyerBegin: markRefusals(dispatchBuyerBegin), buildProtocolForBuyer, effectBoundary }));
  // A Start reads and selects through this composition alone; after a failed startup binding it has no purchase to read.
  const starts = createStartIntents({ purchases, accounts, chain, now, reservedStartId: id => rows.get(id)?.start_id ?? null,
    readPurchase: startupResult.ok ? readPurchase : null, admittedBindingFor, paidWriteFeeCeilingOs: feeCeilingOs,
    endWithdrawn: id => delivery.endWithdrawn(id), isAsking: id => delivery.isAsking(id) });
  const cancelHeld = createRestartCancel({ db, ops, accounts, held, starts, journalOf: () => boundJournal, currentBindingDigest, stopped: () => (stoppedNow ?? stopped)?.(), now,
    readRestartProof: id => recoveryReaders.readRestartProof(id),
    coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane,
    // Built below. Without it every purchase action is refused before this cancel (admitBuyer).
    closePayment: () => closePayment, payerNonce: wallet => chain.getAddressNonce(wallet) });
  endPurchase.canCancelRecorded = (purchase) => cancelHeld.canCancelRecorded(purchase);
  const repeatedCancel = createRepeatedCancel({ db, ops });
  const relayAccess = createRelayAccess({ db, now });
  const recoveryHeld = id => held.has(id);
  const signedLane = createSignedLaneReader({ db, now }), handoutMarks = createHandoutMarks({ db, now });
  // Each session's client gets this one action for that session's own purchases. Without it every purchase action is refused (admitBuyer).
  let closePayment = null;
  try {
    const made = paymentCloseFactory({ db, accounts, recovery: rows, binding: currentBindingDigest, signedLane, now, log: logger });
    if (typeof made !== 'function') throw new TypeError('payment_close_missing');
    closePayment = made;
  } catch (error) {
    logger.warn('payment_close_unavailable', { cause: error?.code ?? error?.name ?? 'unknown' });
  }
  const delivery = createAgreementCreateDelivery({ db, starts, now, signedLane, gates: {
    purchasesOn: () => true, stopped, bindingCause: () => startupResult.failureCode,
    recoveryHeld, grantMissing: () => grantMissing, linkCurrent: id => rows.linkCurrent(id, accounts), followStart: rows.followStart, endPurchase,
    endRetired: purchase => endRetired({ ...purchase, ops, signedLane, now }), readRequestProof: (...args) => fetchedRequest.readRequestProof(...args),
    deliveryIdFor(id) {
      const row = rows.get(id);
      if (!row) throw new OperationError('recovery_row_missing', 'delivery requires a purchase reservation');
      return row.delivery_id;
    },
  } });
  const openCreateSource = keylessPurchaseSource && (async (targetJournal = boundJournal) => (await keylessPurchaseSource({ admission: atStartup.admission, owner, journal: targetJournal, stopped, feeCeilingOs })).sourceCapability);
  const fetchedRequest = createFetchedRequestCheck({ delivery, journalOf: () => boundJournal, recorderOf: () => ports?.recorder ?? null,
    openSource: atStartup && openCreateSource, stopped: () => (stoppedNow ?? stopped)?.(), now });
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
  // `relayMissing` is true once the signed relay couldn't be built, and `grantMissing` also when the admission over it refused: a claim
  // gets no grant then. The app builds both before it listens.
  let signedTransport, closing = false, relayMissing = false, grantMissing = false;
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
    } catch (error) {
      // The code alone: the text of an error can hold an address or a key, and so can a code that is long or no word.
      logger.warn('signed_relay_unavailable', { cause: /^\w{1,40}$/.test(error?.code ?? '') ? error.code : 'unknown' });
      return null;
    }
  }

  // Admission for the signed phases over `tp1Relay`'s registered transport and binding verdict. A missing or malformed
  // relay, or an admission that refuses its inputs, gives null (logged by its code), so the signed phases stay refused, and
  // with them a claim challenge and a claim. Without the relay a new purchase is refused too.
  let signedAdmission = null;
  function createSignedAdmission({ tp1Relay }) {
    relayMissing = tp1Relay === null || typeof tp1Relay !== 'object' || !Object.isFrozen(tp1Relay) || typeof tp1Relay.nativeTransport !== 'object'
      || tp1Relay.nativeTransport === null || typeof tp1Relay.currentBinding !== 'function';
    grantMissing = true;
    try {
      if (relayMissing) throw new TypeError('signed_relay_input_invalid');
      const made = signedAdmission = createSignedRelayAdmission({ db, relayAccess, accounts, delivery, signedLane, recoveryHeld, registeredNativeTransport: tp1Relay.nativeTransport,
        currentBinding: tp1Relay.currentBinding, stopped, clientNamespace: purchaseClientNamespace, feeCeilingOs, journalOf: () => boundJournal, now });
      grantMissing = false;
      return made;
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
      const session = lookup(accountId, wallet, { forRelay: true });
      const readback = phase === 'readback';
      function check() {
        if (!currentBinding().current) throw new RelayAccessError();
        const access = admit();
        if (access.operationId !== operationId || access.accountId !== accountId || access.wallet !== wallet) throw new RelayAccessError();
        const operation = ops.get(accountId, operationId);
        if (operation?.accountId !== accountId || operation.kind !== 'purchase' || operation.terms?.buyer?.wallet !== wallet) throw new RelayAccessError();
        if (session) {
          if (lookup(accountId, wallet, { forRelay: true }) !== session || session.binding.localDigest !== binding.localDigest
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

  // One close step: a failure is logged with its code and the next step still runs.
  async function closeStep(step, work) {
    try {
      await work();
    } catch (error) {
      try {
        logger.warn('switch_on_close_failed', { step, cause: error?.code ?? 'unknown' });
      } catch { /* A failed log line must not stop the close. */ }
    }
  }
  let closed = null;
  function close() {
    closing = true;
    sellerSessionParts.delete(purchases);
    retireAll();
    closed ??= (async () => {
      await closeStep('session_sources', () => walletParts.close(nativeCapabilities.close()));
      await closeStep('relay_views', () => Promise.all([...closeViews].map(dispose => dispose())));
      await closeStep('relay_transport', () => signedTransport?.close());
      await closeStep('node_connection', () => owner?.close());
    })();
    return closed;
  }

  // The purchases `readPurchase` answered, each with its buyer and its text at that time. No other object names a purchase here.
  const provenPurchases = new WeakMap();
  const purchaseText = ({ id, accountId, kind, status, termsHash, handoffExpiresAt, terms }) => JSON.stringify([id, accountId, kind, status, termsHash, handoffExpiresAt, terms]);
  function readPurchase(operationId, token) {
    const operation = ops.getByHandoff(operationId, token);
    if (operation) provenPurchases.set(operation, { id: operation.id, accountId: operation.accountId, wallet: operation.terms?.buyer?.wallet, text: purchaseText(operation) });
    return operation;
  }
  /**
   * Resolves the exact TP-1 binding of the buyer session `operation` belongs to, opening that session when needed, or null.
   * `operation` must be the very object this composition's `readPurchase` returned: a copy or any other object answers null
   * before a row is read or a session opened. So do a failed startup binding, a purchase changed since, an ended handoff
   * link and a wallet its account no longer owns, all checked again once the session is open, and one without a seller transport.
   */
  async function admittedBindingFor(operation) {
    const proven = startupResult.ok ? provenPurchases.get(operation) : undefined;
    if (!proven) return null;
    const { id, accountId, wallet, text } = proven;
    function assertStands() {
      const current = ops.get(accountId, id);
      if (closing || current?.kind !== 'purchase' || purchaseText(current) !== text || purchaseText(operation) !== text || !handoffOpen(current, now)) throw notFound();
      owned(accounts, accountId, wallet);
    }
    try {
      assertStands();
      const record = await openRecord(accountId, wallet);
      assertStands();
      return lookup(accountId, wallet) === record && record.transport ? record.admission.binding : null;
    } catch { return null; }
  }

  // The hosted buyer session authenticates the saved claim and the two native records.
  // Never run protocolRecheck here. It can dispatch a seller command.
  async function readCreateSession(operation, receipt, signal) {
    const { id, accountId, terms, termsHash, state: { protocol: p } } = operation;
    const { wallet } = terms.buyer, { jobId } = terms.protocol, seller = terms.seller.claim;
    const session = await openRecord(accountId, wallet);
    const { admission, binding } = session;
    const { protocol, verifyCreate, feeLimits } = createReaders.get(session);
    const { scope, approvalSnapshot: saved } = p.sessionBegin;
    const { buyer, listingPin } = scope;
    const { profile, recordDigest, local: { endpoint, transportAuthority } } = binding;
    const reader = session.approvalReaderFor(operation);
    const current = () => {
      const a = reader.read(id);
      return !closing && lookup(accountId, wallet) === session && session.transport && handoffOpen(operation, now)
        && a.current && a.terminal === false && a.withdrawn === false && a.approvedAt === null
        && a.rev === saved.signedRev && a.purchaseId === id && saved.purchaseId === id && a.buyer === buyer && saved.buyer === buyer
        && a.originalDeadline === saved.originalDeadline && a.currentDeadline === saved.currentDeadline && saved.expiresAt === scope.expiresAt
        && now() < Math.min(a.originalDeadline, a.currentDeadline, saved.expiresAt, p.sessionDelegation.payload.expiresAt)
        && saved.recoveryDigest === contentHash({ journalId: boundJournal.journalId, buyer, profile, recordDigest, endpoint, transportAuthority })
        && saved.valuesDigest === contentHash({ terms, termsHash, feeLimits });
    };
    if (!current()) throw new OperationError('recovery_conflict', 'the saved session approval changed');
    await verifySellerSessionDelegation(Buffer.from(JSON.stringify(p.sessionDelegation)), {
      binding, local: admission.currentLocal(), buyer, seller, listingPin, jobId, time: now(), deadline: p.planned.draft.terms.deadline });
    protocol.assertBuyerAccess(wallet, operation);
    const found = await protocol.readClaimedCreate(operation, { signal });
    const { logicalAddress, artifact, writer: expectedWriter, artifactKind } = p.walletAnchor;
    if (!found) throw new OperationError('recovery_held', 'the session cannot verify the claimed CREATE');
    if (found.txHash !== receipt.transactionRef.value || String(found.nonce) !== receipt.nonce
      || await verifyCreate(operation, { receipt, logicalAddress, artifact, expectedWriter, artifactKind }) !== 'valid') return null;
    const address = finalityCommitmentAddress(jobId), signedProjection = p.chainReadback?.[address];
    const commitment = signedProjection && await protocol.chainReadback.readCommitment({ agreement: artifact, listing: p.listing, seller, signedProjection, fresh: true });
    if (signedProjection !== undefined && (commitment?.status !== 'verified' || commitment.signer !== seller || commitment.address !== address)) return null;
    return { current, commitment };
  }

  let ports = null;
  const portsWith = (journal, recorder) => Object.freeze({ delivery, starts, purchases, chain, journal,
    readPurchase, recorder });
  const recoveryReaders = createRecoveryReaders({ db, accounts, releaseRecord: delivery.releaseRecord, signedLane, hasPayGrant });
  const provenNotSent = createPaymentNotSent({ db, statusOf: purchases.status, signedLane, hasPaymentGrant: id => signedAdmission.hasPaymentGrant(id) });
  // Whether the client says itself that its purchase actions are held. It says so of the moment it is built, so it is built for this.
  const clientHeld = () => { try { return Boolean(atStartup) && buildReader().actionsAdmitted === false; } catch { return false; } };
  // A held client cannot tell what became of an open payment. Saved records that prove it verified, cancelled or not sent still do.
  const unknownByHold = ({ accountId, operationId, status }) => PAYMENT_OPEN_STATUSES.includes(status) && PAYMENT_OPEN_STATUSES.includes(ops.get(accountId, operationId)?.status)
    && !coordinates.get(operationId)?.verifiedAt && clientHeld() && !provenNotSent({ id: operationId, accountId });
  return Object.freeze({
    reserveEffectIds, relinkDecision, mayRecheckRelinked, mayRecheckBindingChanged, isNodeChangedReadback, installRecoveryGate, currentBindingDigest, ...recoveryReaders,
    startupResult, owner, listings, purchases, starts, delivery, relayAccess, signedLane,
    // What the check after a restart reads and saves with, or null without a startup binding. No protocol: no step can follow.
    restartParts: atStartup && Object.freeze({
      chain: createDemosChainReader({ rpcUrl: config.chain.rpcUrl, network: chain.network, timeoutMs: config.chain.timeoutMs, fetchImpl: owner.fetchImpl,
        chainReads: { ...chain, get evidenceMode() { return simulatedOwners.has(owner) ? SIMULATED : chain.evidenceMode; } } }),
      noteChainProof(operationId, proven) {
        if (proven) unprovenChains.delete(operationId);
        else unprovenChains.add(operationId);
      },
      openSource: async () => (await nativeParts.keylessEvidenceSource({ admission: atStartup.admission, owner, journal: boundJournal, stopped, feeCeilingOs })).evidenceSourceCapability,
      openCreateSource, createPurchaseWalletBridge, readCreateSession, mayDeliverRelinked,
      recovery: { ...recoveryReaders, currentBindingDigest,
        unpaid: input => unpaidPurchase({ db, coordinates, signedLane, ...input }) },
      verifyDealOver: (stores) => createPurchaseService({ ...shared, ...stores, ...atStartup, stopped, feeCeilingOs }).verifyDeal }),
    bindingState: startupResult.ok ? { state: 'bound', recordId: TP1_APPROVED_IDENTITY_RECORD.recordId } : { state: 'refused', code: startupResult.failureCode },
    verifier: atStartup?.verifier ?? Object.freeze({ verify: async () => { throw refused(); } }),
    startupRefusal: (operationId, token) => (!startupResult.ok && ops.getByHandoff(operationId, token) ? refused() : null),
    endPurchase,
    // `clientHeld` says that the outcome is unknown only because the client is held, `held` whether the purchase is on hold, `earlierVersion` that it is so for its missing recovery row, except one whose payment is verified.
    shownPurchase({ accountId, operationId, status }) {
      const shown = { ...shownPurchase({ ops, delivery, signedLane, accountId, operationId, status, now }), held: held.has(operationId) };
      if (purchaseReadAccess(ops.get(accountId, operationId), now) === 'readback') shown.linkReadbackOnly = true;
      if (!shown.outcomeUnknown && unknownByHold({ accountId, operationId, status })) Object.assign(shown, { outcomeUnknown: true, paymentUnknown: true, clientHeld: true });
      // A cancelled purchase without a payment handed out has nothing left to read back.
      if (isNodeChangedReadback({ operationId }) && !(shown.status === 'cancelled' && !coordinates.get(operationId))) shown.nodeChanged = true;
      if (shown.nodeChanged && unprovenChains.has(operationId)) shown.chainUnproven = true;
      if (held.get(operationId) === 'recovery_row_missing' && status !== 'settled_verified') return { ...shown, earlierVersion: true };
      if (savedPause.get(operationId) && !CLOSED_PURCHASE_STATUSES.has(shown.status) && !shown.outcomeUnknown && !shown.deliveryOpen) {
        let proof;
        try { proof = recoveryReaders.readRestartProof(operationId); } catch { proof = undefined; }
        return { ...shown, suspended: true, suspendedProof: proof };
      }
      if (shown.status === 'cancelled') {
        const last = ops.history(operationId).at(-1);
        if (last?.type === 'cancelled' && last.data?.reason === RECORDED_ORDER_CANCEL_REASON) return { ...shown, recordedOrderEnded: true };
      }
      const expiredRecorded = shown.outcomeUnknown && !shown.paymentUnknown && !shown.clientHeld;
      if ((!shown.outcomeUnknown || expiredRecorded) && !shown.nodeChanged && !savedPause.get(operationId)
        && ['awaiting_approval', 'approved'].includes(shown.status)
        && held.get(operationId) === 'recovery_readback_only' && !(stoppedNow ?? stopped)?.()
        && rows.linkCurrent(operationId, accounts) && rows.get(operationId)?.startup_binding_digest === currentBindingDigest()
        && unissuedPurchase({ db, coordinates, delivery, signedLane, accountId, operationId })) {
        return { ...shown, recordedOrderCancelable: true, canCancelRecorded: (wallet) => cancelHeld.canCancelRecorded({ accountId, operationId, wallet }) };
      }
      return shown;
    },
    /**
     * Returns the frozen evidence ports `{ delivery, starts, purchases, readPurchase, recorder, chain, journal }`, the
     * process's own members by reference. `readPurchase(operationId, token)` is the purchase its handoff token
     * authenticates, or null. Without a journal it returns new ports with a null journal and recorder and binds
     * nothing. The first call with a journal builds `recorder` (when the recorder subpath is given, else null) over it
     * and the startup admission (a passive-only one when the startup binding failed or timed out), then binds that
     * journal: the buyer sessions use it, and a later call with it returns the same ports. A recorder that throws
     * leaves nothing bound. Throws TypeError for a journal that is neither an object nor null, and, once bound, for
     * another journal or none.
     */
    createSwitchOnEvidencePorts({ journal = null } = {}) {
      if (journal !== null && typeof journal !== 'object') throw new TypeError('the evidence ports need a journal object or null');
      if (ports) {
        if (journal !== boundJournal) throw new TypeError('the evidence ports are already bound to another journal');
        return ports;
      }
      if (journal === null) return portsWith(null, null);
      const recorder = recorderFactory ? recorderFactory({ admission: atStartup?.admission ?? passiveOnlyAdmission(), journal }) : null;
      ports = portsWith(journal, recorder);
      boundJournal = journal;
      return ports;
    },
    admittedBindingFor, createNativeTransportFor, createTp1Relay, createSignedAdmission, close,
  });
}
