import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { DACS_SELLER_DISCOVERY_FORMAT, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { OS_PER_DEM } from '../dist/amount.js';
import { loadConfig, normalizeAddress, readPassphrase } from '../dist/config.js';
import { ADMISSION_REFUSED, createTestnetAdmission, createTestnetReader } from './admission.mjs';
import { PURCHASE_CLOSE_DRAIN_MS, PURCHASE_CLOSE_PART_MS, scheduleStuckExit } from './composition-close.mjs';
import { createDirectoryClient, exactListingPin, parseDirectoryOrigin } from './directory.mjs';
import { PAYEE } from './payee.mjs';
import { BUYER_APPROVAL_ORIGIN } from './purchase-settings.mjs';
import { requirePurchaseRuntime } from './runtime-floor.mjs';
import { markRefusalProof } from './seller-output.mjs';

const FIXED_TEXT_SERVICE = Object.freeze({ kind: 'fixed-text' }), TRANSPORT_AUTHORITY = 'dacs-stdio-buyer';
const AUTHORITY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/, OWNER_FEE_LIMIT_OS = 18n * OS_PER_DEM, DAILY_CAP_CEILING_OS = 4_000n * OS_PER_DEM;
const OVERRIDE_KEYS = ['chainRpcUrl', 'trustedNode', 'approvalOrigin', 'recipientAllowlist'];
const listingPorts = new WeakMap(), portInternals = new WeakMap(), resolutionPorts = new WeakMap(), displayScope = new AsyncLocalStorage(), authorityScope = new AsyncLocalStorage(), paymentReadScope = new AsyncLocalStorage();
const isFn = v => typeof v === 'function', isObject = v => v !== null && typeof v === 'object', isText = v => typeof v === 'string' && v.length > 0;
const isPlain = v => isObject(v) && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const refusal = (code, details, cause) => Object.assign(new Error(code, cause === undefined ? undefined : { cause }), { code }, details && { details });
const invalid = (field, cause) => refusal('purchase_composition_invalid', Object.freeze({ field }), cause), closedNow = cause => refusal('purchase_composition_closed', undefined, cause);
const requireAll = checks => { for (const [field, ok] of Object.entries(checks)) if (!ok) throw invalid(field); };
/** The password of the keystore, by the rules of the other server. The refusal has no cause, because a cause can name the file. */
const passphraseOf = config => { try { return readPassphrase(config); } catch { throw refusal('keystore_passphrase_unavailable'); } };

function env(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // an unset Claude Code plugin option can arrive as an empty string or an unsubstituted reference
  return trimmed === '' || trimmed.startsWith('${') ? undefined : trimmed;
}
const truthy = (value) => value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());

/** Return the configured HTTPS origin or throw the Directory parser's refusal. */
export function directoryOrigin(value) {
  return parseDirectoryOrigin(env(value));
}

// Observe only wiring and outcomes. Never forward the environment or config to the observer.
function observeCalls(observe) {
  return function call(fn, receiver, ...args) {
    if (!observe) return Reflect.apply(fn, receiver, args);
    const [option] = args;
    const event = {fn, receiver, phase: 'enter'};
    if (fn === parseDirectoryOrigin) event.origin = option;
    if (fn === createDirectoryClient) Object.assign(event, {origin: option.origin, fetchImpl: option.fetchImpl});
    if (fn === createTestnetReader || fn === createTestnetAdmission) {
      Object.assign(event, {rpcUrl: option.rpcUrl, fetchImpl: option.fetchImpl});
    }
    observe(event);
    const result = Reflect.apply(fn, receiver, args);
    if (fn === createTestnetAdmission) observe({fn, phase: 'return', value: result});
    return result;
  };
}

const findFn = (v, k = '') => isFn(v) ? k || 'config' : !isObject(v) ? null
  : (Array.isArray(v) ? v.map((x, i) => findFn(x, k || String(i))) : Reflect.ownKeys(v).map(p => findFn(v[p], k || String(p)))).find(Boolean) ?? null;
const requireFactoryRuntime = v => { try { requirePurchaseRuntime(v); } catch (cause) { throw markRefusalProof(Object.assign(Error(cause.message, { cause }), { code: 'runtime_unsupported' }), 'before-approval'); } };
const isOriginUrl = (v, allowHttp = false) => isText(v) && URL.canParse(v) && (u => (u.protocol === 'https:' || (allowHttp && u.protocol === 'http:')) && u.origin === v && !u.username && !u.password && !u.search && !u.hash)(new URL(v));
/** Builds the synchronous payee allowlist check over a frozen copy of normalized addresses, or a no-op when `list` is null. */
export function createPayeeAllowlist(list) {
  if (list === null) return () => undefined;
  if (!Array.isArray(list) || !list.every(e => typeof e === 'string' && PAYEE.test(e))) throw invalid('recipientAllowlist');
  const allowed = new Set(list);
  return payee => { try { if (typeof payee === 'string' && allowed.has(normalizeAddress(payee))) return; } catch {} throw refusal('purchase_payee_not_allowed'); };
}
/** Builds the frozen plain factory config from checked active settings, omitting unset optional fields. */
export function purchaseConfigOf(settings) {
  return Object.freeze({
    stateDir: settings.stateDir, keystorePath: settings.keystorePath,
    ...(settings.keystorePassphrase !== undefined && { keystorePassphrase: settings.keystorePassphrase }),
    ...(settings.keystorePassphraseFile !== undefined && { keystorePassphraseFile: settings.keystorePassphraseFile }),
    walletMode: settings.walletMode ?? 'keystore', network: settings.network, directoryOrigin: settings.directoryOrigin,
    chainRpcUrl: settings.chainRpcUrl, expectedChainIdentity: settings.expectedChainIdentity ?? TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    ...(settings.dailyCapOs !== undefined && { dailyCapOs: settings.dailyCapOs }),
    recipientAllowlist: settings.recipientAllowlist === null ? null : Array.isArray(settings.recipientAllowlist) ? Object.freeze([...settings.recipientAllowlist]) : settings.recipientAllowlist,
    writesEnabled: settings.writesEnabled,
    ...(settings.trustedNode !== undefined && { trustedNode: isPlain(settings.trustedNode) ? Object.freeze({ ...settings.trustedNode }) : settings.trustedNode }),
    ...(settings.approvalOrigin !== undefined && { approvalOrigin: settings.approvalOrigin }),
  });
}

function mergePurchaseConfig(base, overrides) {
  if (overrides === undefined) return Object.freeze(base);
  if (!isPlain(overrides)) throw invalid('purchaseConfig');
  const next = { ...base };
  for (const key of Reflect.ownKeys(overrides)) {
    if (typeof key !== 'string' || !OVERRIDE_KEYS.includes(key)) throw invalid(String(key));
    const value = overrides[key];
    if (findFn(value, key) || (key === 'recipientAllowlist' && base.recipientAllowlist !== null)) throw invalid(key);
    next[key] = Array.isArray(value) ? Object.freeze([...value]) : isPlain(value) ? Object.freeze({ ...value }) : value;
  }
  return Object.freeze(next);
}

/** Validate buyer settings and build the read-only clients and plain factory config. No node request and no wallet. */
export async function createPurchaseRuntime(e = process.env, {
  fetchImpl = globalThis.fetch, now = Date.now, observe, purchaseConfig: overrides,
} = {}) {
  const call = observeCalls(observe);
  const mode = e.DACS_BUYER_WALLET_MODE;
  if (mode !== undefined && mode !== 'keystore') throw Error('wallet_mode_invalid');
  if ((env(e.DEMOS_NETWORK) ?? 'testnet').toLowerCase() === 'mainnet' || truthy(env(e.DEMOS_ALLOW_MAINNET))) throw Error('mainnet_refused');
  let config;
  try { config = call(loadConfig, undefined, e); } catch (error) { throw Error('purchase_configuration_refused', { cause: error }); }
  if (config.network !== 'testnet' || config.allowMainnet) throw Error('mainnet_refused');
  if (config.purchaseOnly !== true) throw Error('purchase_only_mode_required');
  if (config.mnemonicFile) throw Error('mnemonic_file_refused');
  if (typeof config.keystorePath !== 'string' || !config.keystorePath) throw Error('keystore_path_required');
  const origin = call(parseDirectoryOrigin, undefined, env(e.DACS_DIRECTORY_ORIGIN));
  const directory = call(createDirectoryClient, undefined, {origin, fetchImpl});
  const {rpcUrl} = config, {chainIdentity} = TP1_APPROVED_IDENTITY_RECORD;
  // Only the buyer's own setting gives this key. The node cannot supply it, and without it a purchase refuses.
  const nodeKey = env(e.DACS_TRUSTED_NODE_PUBLIC_KEY);
  let reader;
  try {
    reader = call(createTestnetReader, undefined, {rpcUrl, fetchImpl, now});
  } catch (cause) {
    if (cause.message !== 'rpc_url_refused') throw cause;
    throw Object.assign(Error('Set DEMOS_RPC_URL to a canonical HTTPS address such as https://rpc.example/', {cause}),
      {code: 'rpc_url_refused'});
  }
  const admission = call(createTestnetAdmission, undefined, {rpcUrl, fetchImpl, now, reader});
  const purchaseConfig = mergePurchaseConfig(purchaseConfigOf({
    stateDir: config.stateDir, keystorePath: config.keystorePath, keystorePassphrase: config.keystorePassphrase, keystorePassphraseFile: config.keystorePassphraseFile, walletMode: 'keystore',
    network: config.network, directoryOrigin: origin, chainRpcUrl: rpcUrl, expectedChainIdentity: chainIdentity, approvalOrigin: BUYER_APPROVAL_ORIGIN,
    ...(nodeKey !== undefined && { trustedNode: { chainIdentity, publicKey: nodeKey } }),
    ...(env(e.DEMOS_DAILY_CAP_DEM) !== undefined && config.dailyCapOs !== null && { dailyCapOs: config.dailyCapOs }),
    recipientAllowlist: config.recipientAllowlist, writesEnabled: config.writesEnabled,
  }), overrides);
  return Object.freeze({config, directoryOrigin: origin, directory, admission, rpcUrl, fetchImpl, purchaseConfig});
}

/**
 * The wallet's `sourceCapability` compares an included payment with the signed copy in its journal and can look it up by saved payload.
 * The passive hash reader comes from `passiveChain`. The source must read the node
 * and chain of the public reader `chain` on the approved network. An included payment without a signed copy is answered `unavailable`. Once
 * `isClosing()`, or once the node marked an answer as simulated (`isSimulated()`), nothing is answered.
 */
export function paymentReadsFrom({ sourceCapability, passiveChain, chain, isClosing, isSimulated }) {
  const { endpoint, network, chainIdentity } = sourceCapability.pins, source = sourceCapability.chainReader();
  if (!isDeepStrictEqual([new URL(endpoint).origin, network, chainIdentity], [chain.rpcOrigin, TP1_APPROVED_IDENTITY_RECORD.network, chain.pinnedIdentity])) throw invalid('sourceCapability.pins');
  const read = (from, name, call) => {
    if (!isFn(call)) throw invalid(`chain.${name}`);
    return async (...given) => {
      if (isClosing()) throw closedNow();
      const seen = await Reflect.apply(call, from, given);
      if (isSimulated()) throw refusal('network_identity_mismatch');
      if ((name === 'observePurchaseTransfer' || name === 'observeRetainedTransfer') && seen?.status === 'included') {
        const comparison = Object.getOwnPropertyDescriptor(seen, 'sourceDisposition')?.value;
        if (!['included', 'failed'].includes(comparison)) return { status: 'unavailable', reason: 'no signed copy to compare with' };
      }
      return seen;
    };
  };
  return Object.freeze({
    observeTransfer: read(source, 'observeTransfer', source?.observeTransfer),
    observePurchaseTransfer: read(source, 'observePurchaseTransfer', source?.observePurchaseTransfer),
    observeRetainedTransfer: read(source, 'observeRetainedTransfer', source?.observeRetainedTransfer),
    getTransaction: read(source, 'getTransaction', source?.getTransaction),
    observePassiveTransfer: read(passiveChain, 'observePassiveTransfer', passiveChain?.observePassiveTransfer),
  });
}

/** Check the factory, local stop and lock immediately before registering the journal. */
export function requireJournalReady(closer, guards, journal) {
  if (closer.closing()) throw closedNow();
  if (guards.stopCheck() || journal.isLockLost()) throw refusal('writes_stopped');
}

function retainedPaymentService(service) {
  if (!isFn(service?.settleRetainedPayment)) throw invalid('service.settleRetainedPayment');
  return service;
}

/** Supersessions and retained payments use the owned purchase ID without a new transaction hash. */
export function paymentRecheckFrom({ readers, accountId, paymentService, deliveryService, useRetainedPayment, paymentReads, openingService, nodeRecheck }) {
  if (!isFn(useRetainedPayment)) throw invalid('useRetainedPayment');
  if (paymentReads && !isFn(openingService)) throw invalid('openingService');
  return request => {
    const { operationId } = request, operation = readers.operation(operationId), status = operation?.status;
    if (status === 'superseded') return paymentService().verifyDeal({ accountId, operationId });
    const opening = paymentReads?.opening;
    const service = opening ? openingService() : status === 'settled_verified' ? deliveryService() : paymentService();
    if (useRetainedPayment(operation, service)) return retainedPaymentService(service).settleRetainedPayment({ accountId, operationId, signal: paymentReadScope.getStore() });
    if (opening?.deadline?.aborted) return status === 'settled_verified' ? undefined : nodeRecheck?.(request);
    // Resolve the handoff token once, only for the route that uses it.
    return service.protocolRecheck({ ...request });
  };
}

/** Shared window for starting node reads on one opening or repeat. */
export const PAYMENT_READS_MS = 42_000;
/** A seller answer and ordinary reads fit under a minute. A selected passive read can outlast the shared time limit. */
export const PAYMENT_SELLER_ANSWER_MS = 16_000;
/** All seller answers during one opening share this part of the node read budget. */
const OPENING_SELLER_MS = 8_000;
// Bound each client call too, so another payment can be checked before the deadline.
const OPENING_ANSWER_MS = 2_000;

// A passive check for another Listing ends at the first unavailable transport read.
const stopOnReadError = new WeakMap();

/** `fetchImpl` for a connection to the node or the Directory. A request that a payment read makes ends with that read, also while its answer is still coming. */
export const endsWithPaymentRead = fetchImpl => async (input, init, ...rest) => {
  const signal = paymentReadScope.getStore();
  if (!signal) return fetchImpl(input, init, ...rest);
  signal.throwIfAborted();
  try { return await fetchImpl(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal }, ...rest); }
  catch (error) { stopOnReadError.get(signal)?.abort(); throw error; }
};

// The seller connector uses Node HTTP directly. End only this read's requests and let the client finish its records under the lock.
const requestCreated = channel('http.client.request.created'), requestStart = channel('http.client.request.start');
async function readDelivery(work, signal, opening, requestLimit) {
  const seen = new WeakSet();
  function started({ request }) {
    if (paymentReadScope.getStore() !== signal || seen.has(request)) return;
    seen.add(request);
    // Waiting for the node before the first seller request uses only the node budget.
    const deadline = opening && (opening.deadline ??= AbortSignal.timeout(OPENING_SELLER_MS));
    const until = deadline ? AbortSignal.any([requestLimit, deadline]) : signal;
    const end = () => request.destroy();
    if (signal.aborted || until.aborted) return end();
    until.addEventListener('abort', end, { once: true });
    request.once('close', () => until.removeEventListener('abort', end));
  }
  // Observe the connection before TLS where available, and the request start on earlier runtimes.
  requestCreated.subscribe(started);
  requestStart.subscribe(started);
  try { return await work(); } finally { requestCreated.unsubscribe(started); requestStart.unsubscribe(started); }
}

// The store opens after the wallet creates its evidence object. Resolve both readers at the time of each check.
export function createReconciliationReaders(requireBound, coordinatesOf) {
  return Object.freeze({ operation: id => requireBound().operation(id), history: id => requireBound().history(id),
    paymentCoordinates: id => coordinatesOf().get(id), linkEnded: id => requireBound().linkEnded(id),
    get walletEnding() { return requireBound().walletEnding; },
    withEffectHistory: (id, stage, work) => requireBound().withEffectHistory(id, stage, work),
    passiveVerification: (id, stage, budget) => requireBound().passiveVerification(id, stage, budget) });
}

// Only passive verification can be abandoned on abort. No client writes may outlive their lock.
async function passiveAnswer(work, signal, full, paymentMs) {
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { return await Promise.race([work({ signal, full, paymentMs }), aborted]); }
  finally { signal.removeEventListener('abort', cancel); }
}

/**
 * startRound(owner, opening) sets one node deadline under this lock and a separate seller deadline on opening.
 * read(work, owner, answerMs) reserves time for a delivery answer. Node reads can continue after the seller deadline.
 * Earlier passive reads share the time left with the matches still waiting. Only the selected last read
 * can run for a minute, starting inside the normal time limit. An explicit limit always bounds the entire round.
 */
export function createPaymentReads(closeSignal, limitMs) {
  const windowMs = limitMs === undefined ? PAYMENT_READS_MS : limitMs;
  let round = null;
  const current = owner => !closeSignal.aborted && !!round && round.owner === owner;
  return Object.freeze({
    startRound(owner, opening) {
      round?.active?.abort();
      round = { owner, endsAt: performance.now() + windowMs, opening: opening ? {} : null, used: false };
    },
    current,
    canRead: owner => current(owner) && performance.now() < round.endsAt,
    get opening() { return round?.opening; },
    finishOpening(owner) { if (round && round.owner === owner) round.opening = null; },
    async read(work, owner, answerMs = 0, singleCheck = false, passive = false) {
      if (closeSignal.aborted) throw closedNow();
      const over = new AbortController(), ownRound = round?.owner === owner ? round : null, now = performance.now();
      const leftMs = ownRound && ownRound.endsAt - now;
      if (passive && !ownRound) over.abort();
      if (leftMs !== null && (leftMs <= 0 || leftMs < answerMs || (answerMs && ownRound.opening?.deadline?.aborted))) over.abort();
      over.signal.throwIfAborted();
      const shared = passive && passive.remaining > 1;
      const full = passive && !shared && !ownRound.used && !singleCheck;
      const fullMs = limitMs === undefined ? 60_000 : Math.min(60_000, leftMs);
      const duration = full ? fullMs : shared ? leftMs / passive.remaining : leftMs;
      if (passive) {
        if (full) ownRound.used = true;
        ownRound.active = over;
      }
      // Only a shared read has a deadline inside the time limit. Any other timeout ends the round even if its timer fires early.
      const timer = duration === null ? undefined : setTimeout(() => { if (!shared) ownRound.endsAt = 0; over.abort(); }, duration);
      const signal = AbortSignal.any([closeSignal, over.signal]);
      if (singleCheck) stopOnReadError.set(signal, over);
      const opening = ownRound?.opening;
      // On close, drain an active payment report under both deadlines. A delivery check ends immediately.
      const requestLimit = answerMs ? signal : over.signal;
      try {
        if (!passive) return await paymentReadScope.run(signal, opening || answerMs ? () => readDelivery(work, signal, opening, requestLimit) : work);
        // Let the client use the payment's allotted time even when its default would expire first.
        const paymentMs = shared || singleCheck ? Math.max(1, Math.min(60_000, Math.floor(duration))) : undefined;
        const answer = await paymentReadScope.run(signal, passiveAnswer, work, signal, full, paymentMs);
        if (performance.now() >= now + duration || ownRound !== round) over.abort();
        signal.throwIfAborted();
        return answer;
      } finally {
        if (passive) ownRound.active = null;
        clearTimeout(timer);
        over.abort();
      }
    },
  });
}

/**
 * True only when the saved record that `asked` names or repeats (never a new purchase)
 * shows a payment that was handed out. Unreadable or absent records return false. Opens no lock and writes nothing.
 */
export async function isPaidContinuation(config, asked) {
  if (!asked || asked.newPurchase === true || asked.new_purchase === true) return false;
  const keystorePath = config?.keystorePath;
  if (typeof keystorePath !== 'string' || !keystorePath) return false;
  const { purchaseId = null, ...listing } = asked;
  let saved;
  try {
    const [{ createPurchaseJournal, withMoved }, { readKeystoreAddress }, { firstPurchaseKey, isPurchaseId }, { openSavedPurchases, PAYMENT_OUT }] = await Promise.all([
      import('./journal.mjs'), import('./keystore-address.mjs'), import('./purchase-id.mjs'), import('./purchase-store.mjs')]);
    if (purchaseId !== null && !isPurchaseId(purchaseId)) return false;
    const keystoreRealPath = realpathSync(keystorePath);
    const journal = createPurchaseJournal({ keystorePath });
    saved = await openSavedPurchases({ journal, keystoreRealPath });
    if (!saved) return false;
    // The keystore is opened for its public address only once there are saved purchases to look in.
    const accountId = `local:${readKeystoreAddress(keystorePath)}`;
    const id = saved.idOf(accountId, purchaseId, purchaseId === null ? firstPurchaseKey(listing) : null);
    if (!id) return false;
    const operation = saved.operation(accountId, id), history = saved.history(id);
    if (!operation || !Array.isArray(history) || !history.length) return false;
    const snapshot = withMoved(await journal.read(), id);
    const entry = snapshot.entries?.[id] ?? null, slots = snapshot.useIntents?.[id] ?? {};
    return PAYMENT_OUT.includes(operation.status) || operation.status === 'settled_verified'
      || operation.state?.protocol?.nativePaymentLaneIssued === true
      || ['issued', 'done'].includes(entry?.payment)
      || Boolean(slots['2:payment'] && slots['2:payment'].writeState !== 'approved')
      || history.some(e => e?.type === 'payment_handoff');
  } catch { return false; } finally { saved?.close(); }
}

const waitPart = (ms, signal) => sleep(ms, undefined, { signal });
/** Wait for `work` up to `ms`. If it fails or takes longer, throw purchase_close_incomplete with the part's name; if it finishes later, run `onLate(value)` immediately. */
async function withinPartLimit(name, work, partDelay = waitPart, onLate, ms = PURCHASE_CLOSE_PART_MS) {
  const timer = new AbortController(), task = Promise.resolve(work);
  let timedOut = false;
  task.then(value => { if (timedOut) onLate?.(value); }, () => {});
  try {
    await Promise.race([task, partDelay(ms, timer.signal).then(() => {
      timedOut = true;
      throw refusal('purchase_close_timeout');
    })]);
  } catch (cause) { throw refusal('purchase_close_incomplete', { failed: [name] }, cause); } finally { timer.abort(); }
}

let closingFactories = 0;
/** Let each factory finish closing before ending the program. */
function exitIfStuck(isStuck, exit = code => process.exit(code)) {
  scheduleStuckExit(isStuck, exit, () => closingFactories !== 0);
}

function manageEnrollments(source) {
  if (!isFn(source?.openEnrollmentReader)) throw invalid('enrollments');
  const pending = new Set(), live = new Set(), closeOne = r => (live.delete(r) ? r.close() : undefined);
  let closing = null;
  return Object.freeze({
    async openEnrollmentReader(claim, listingPin) {
      if (closing) throw closedNow();
      const opening = Promise.resolve().then(() => source.openEnrollmentReader(claim, listingPin));
      pending.add(opening);
      let r;
      try { r = await opening; } finally { pending.delete(opening); }
      if (!isFn(r?.entriesFor) || !isFn(r?.close)) throw invalid('enrollments');
      // The close below waits for each reader that is still being opened, and closes it.
      if (closing) throw closedNow();
      live.add(r);
      return Object.freeze({ entriesFor: (c, { signal } = {}) => r.entriesFor(c, { signal }), close: () => closeOne(r) });
    },
    close: () => closing ??= (async () => {
      const ends = [...live].map(r => Promise.resolve().then(() => closeOne(r)));
      for (const s of await Promise.allSettled([...pending])) if (s.status === 'fulfilled' && isFn(s.value?.close)) ends.push(Promise.resolve().then(() => s.value.close()));
      await Promise.all([...ends, ...[...live].map(r => Promise.resolve().then(() => closeOne(r)))]);
    })(),
  });
}

function makeMatchingOpenJobs(db, accountId, jobLookup, operationIsOver) {
  const select = db.prepare(`SELECT job_id, status, state, verified_at, reported_tx_hash, observation FROM operations
    LEFT JOIN write_coordinates ON operation_id = operations.id WHERE account_id = ? AND operations.kind = 'purchase' AND job_id IS NOT NULL
    AND json_extract(terms, '$.seller.claim') = ? AND json_extract(terms, '$.listing.listingId') = ? AND json_extract(terms, '$.listing.version') = ? AND json_extract(terms, '$.listing.contentHash') = ?`);
  return (peer, pin, sessionId) => {
    try {
      // The session just checked by readScopedParticipants always counts, even when it already has its delivery.
      for (const row of select.iterate(accountId, peer, pin.listingId, pin.version, pin.contentHash)) {
        if (row.job_id === sessionId) continue;
        const state = JSON.parse(row.state);
        if (!isPlain(state)) return 2;
        const protocol = state.protocol;
        // Without terms, a missing protocol would look like a finished non-protocol purchase.
        if (row.status === 'settled_verified' && !protocol) return 2;
        if (operationIsOver({ status: row.status, state })) continue;
        const checked = jobLookup.findByJobId(row.job_id);
        if (checked?.terms?.seller?.claim !== peer || !isDeepStrictEqual(exactListingPin({ ...checked.terms.listing, seller: peer }), pin)) return 2;
        if (row.status !== 'settled_verified' || !row.verified_at || !['delivery-ready', 'delivered'].includes(protocol?.stage) || protocol.chainReadbackHeld) return 2;
        const { transfer, paymentEvidence, nativeEvidence, delivery } = protocol;
        const observed = JSON.parse(row.observation), hash = row.reported_tx_hash;
        if (!isText(hash) || observed?.txHash !== hash || observed.observation?.status !== 'included' || !isDeepStrictEqual(observed.mismatches, [])
          || transfer?.txHash !== hash || paymentEvidence?.txHash !== hash || !Number.isSafeInteger(transfer.blockNumber)
          || transfer.blockNumber !== observed.observation.blockNumber || transfer.blockNumber !== paymentEvidence.blockNumber) return 2;
        if (nativeEvidence?.status !== 'native-evidence-read-back' || nativeEvidence.nativeReadback !== 'present'
          || !['payment-evidenced', 'settled'].includes(nativeEvidence.sellerStatus) || nativeEvidence.deliveryReadback?.disposition !== 'present'
          || !['delivery-ready', 'delivered'].includes(nativeEvidence.delivery)
          || delivery?.status !== protocol.stage || delivery.evidenceHold || !isPlain(delivery.report)
          || !isText(delivery.fulfilmentId) || !isText(delivery.payloadHash) || !isText(delivery.deliverableRef?.anchor?.locator)) return 2;
        if (delivery.substrate || delivery.evidenceHash !== undefined || delivery.evidencePublication !== undefined || delivery.evidenceRef || delivery.evidenceReceipt) {
          if (!isText(delivery.evidenceHash)) return 2;
          if (protocol.stage === 'delivery-ready') {
            // The default seller supplies a hash but defers publication of the evidence.
            if (delivery.evidencePublication !== 'deferred-to-explicit-sdk-finaliser' || delivery.evidenceRef || delivery.evidenceReceipt) return 2;
          } else if (delivery.evidencePublication !== 'native-read-back'
            || delivery.evidenceRef?.contentHash !== delivery.evidenceHash || delivery.evidenceReceipt?.writer !== peer) return 2;
        }
      }
      return 1;
    } catch { return 2; }
  };
}

const DISPLAY_SOURCES = Object.freeze({ listings: Object.freeze({ isRegistered() { throw invalid('listings'); } }), purchases: Object.freeze({ findByJobId() { throw invalid('purchases'); } }), participantImplementations: Object.freeze({ entriesFor() { throw invalid('participantImplementations'); } }) });
function createListingPort(config, seams, display) {
  if (!isObject(config)) throw invalid('config');
  if (!display && listingPorts.has(config)) return listingPorts.get(config);
  if (!isObject(seams)) throw invalid('seams');
  const fetchImpl = seams.fetchImpl === undefined ? globalThis.fetch : seams.fetchImpl, directoryFetchImpl = seams.directoryFetchImpl === undefined ? fetchImpl : seams.directoryFetchImpl;
  const chainFetchImpl = seams.chainFetchImpl === undefined ? fetchImpl : seams.chainFetchImpl, clock = seams.clock === undefined ? { now: Date.now } : seams.clock;
  const snap = Object.freeze({ chainRpcUrl: config.chainRpcUrl, chainIdentity: config.expectedChainIdentity, network: config.network, directoryOrigin: config.directoryOrigin });
  let pending = null, owner = null, closed = false, closePromise = null, ended = null, isOver = false, setupFault = null, currentAtt = null, simulated = false;
  const readFetch = endsWithPaymentRead(fetchImpl), observedFetch = async (...request) => { const answer = await readFetch(...request); if (answer.headers.has('x-dacs-simulation')) simulated = true; return answer; };
  async function readScopedParticipants(peer) {
    const att = currentAtt, scope = authorityScope.getStore();
    if (!att) throw invalid('participantImplementations');
    if (!scope || scope.attachment !== att || !att.open || !scope.sessionId || att.closeSignal.aborted) return [];
    const { sessionId } = scope;
    if (sessionId === DACS_SELLER_DISCOVERY_FORMAT) {
      const entries = await att.sources.participantImplementations.entriesFor(peer, { sessionId, signal: att.closeSignal });
      return currentAtt === att && att.open && !att.closeSignal.aborted ? entries : [];
    }
    const before = att.jobLookup.findByJobId(sessionId), pin = before?.terms?.seller?.claim === peer ? exactListingPin({ ...before.terms.listing, seller: peer }) : null;
    if (!pin) return [];
    const entries = await att.sources.participantImplementations.entriesFor(peer, { sessionId, signal: att.closeSignal });
    if (currentAtt !== att || !att.open || att.closeSignal.aborted || !Array.isArray(entries) || !isDeepStrictEqual(att.jobLookup.findByJobId(sessionId), before)) return [];
    let ambiguous = null;
    const candidates = [];
    for (const entry of entries) {
      if (!isObject(entry) || entry.claim !== peer) continue;
      if (Object.hasOwn(entry, 'jobId')) { if (entry.jobId === sessionId) candidates.push(entry); }
      else if (!(ambiguous ??= att.matchingOpenJobs(peer, pin, sessionId) > 1)) candidates.push(entry);
    }
    return candidates.length === 1 && candidates[0].revoked === false ? candidates : [];
  }
  const portSources = Object.freeze({
    listings: Object.freeze({ isRegistered: s => { if (!currentAtt?.open) throw invalid('listings'); return currentAtt.sources.listings.isRegistered(s); } }),
    purchases: Object.freeze({ findByJobId: j => { if (!currentAtt?.open) throw invalid('purchases'); return currentAtt.sources.purchases.findByJobId(j); } }),
    participantImplementations: Object.freeze({ entriesFor: readScopedParticipants }),
  });
  async function init() {
    requireAll({ network: snap.network === 'testnet', expectedChainIdentity: snap.chainIdentity === TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
      transportAuthority: AUTHORITY_RE.test(TRANSPORT_AUTHORITY), fetchImpl: isFn(fetchImpl), directoryFetchImpl: isFn(directoryFetchImpl),
      chainFetchImpl: isFn(chainFetchImpl), clock: isFn(clock?.now), directoryOrigin: isText(snap.directoryOrigin) });
    const rawRpc = snap.chainRpcUrl, parsedOrigin = isText(rawRpc) && URL.canParse(rawRpc) ? new URL(rawRpc).origin : null;
    if (!parsedOrigin || (rawRpc !== parsedOrigin && rawRpc !== `${parsedOrigin}/`)) throw invalid('chainRpcUrl');
    const { assertNodeRpcEndpoint } = await import('@kynesyslabs/dacs-client/rpc-endpoint');
    let endpoint;
    try { endpoint = assertNodeRpcEndpoint({ rpcUrl: `${parsedOrigin}/`, network: snap.network, chainIdentity: snap.chainIdentity }); } catch (cause) { throw invalid('chainRpcUrl', cause); }
    const [dacsClient, nodeWallet, demosSub, { bindStdioTestnet }] = await Promise.all([
      import('@kynesyslabs/dacs-client'), import('@kynesyslabs/dacs-client/node-wallet'), import('@kynesyslabs/dacs-client/substrate/demos'), import('./guards.mjs')]);
    if (closed) throw closedNow();
    const createdOwner = nodeWallet.createNodeTransportOwner({ endpoint, transportAuthority: TRANSPORT_AUTHORITY, fetchImpl: observedFetch, chainIdentity: snap.chainIdentity });
    owner = createdOwner;
    try {
      const claim = display ? () => null : () => currentAtt?.ownClaim ?? null, authority = nodeWallet.createNodeAuthorityCapability({ owner: createdOwner, claim });
      const sdkRead = dacsClient.createAuthorityReader({ authority, identityRecord: TP1_APPROVED_IDENTITY_RECORD, claim, ...(display ? DISPLAY_SOURCES : portSources) });
      const readAuthority = display ? sdkRead : scope => authorityScope.run({ sessionId: scope?.sessionId ?? null, attachment: currentAtt }, () => sdkRead(scope));
      const binding = await bindStdioTestnet({ local: createdOwner.currentLocal(), readAuthority });
      if (closed) throw closedNow();
      const directory = dacsClient.createDirectoryClient({ origin: snap.directoryOrigin, fetchImpl: directoryFetchImpl });
      const chain = demosSub.createDemosPublicChainReader({ rpcUrl: endpoint, network: snap.network, pinnedIdentity: snap.chainIdentity, fetchImpl: chainFetchImpl });
      const rawVerifier = dacsClient.createListingVerifier({ directory, chain, now: () => clock.now(), admission: { binding, currentLocal: createdOwner.currentLocal } });
      const verifier = display ? rawVerifier : Object.freeze({ async verify(request) {
        const isDisplay = displayScope.getStore() === true, att = isDisplay ? null : currentAtt, verdict = await rawVerifier.verify(request);
        const coords = Array.isArray(verdict?.checks) ? verdict.checks.filter(c => c?.name === 'directory-coordinates-match') : [];
        if (!isDisplay && att && currentAtt === att && att.open && !att.closeSignal.aborted && request?.fresh !== false && verdict?.transactable === true
          && coords.length > 0 && coords.every(c => c?.ok === true) && verdict.listing?.listingId === request.listingId
          && verdict.listing?.listingVersion === request.version && verdict.listing?.seller?.identity?.presentedBy === request.seller) {
          const pin = exactListingPin({ listingId: request.listingId, version: request.version, seller: request.seller, contentHash: verdict.contentHash, anchor: verdict.anchor });
          if (pin) att.sources.registerVerifiedListing(pin);
        }
        return verdict;
      } });
      if (closed) throw closedNow();
      setupFault = null;
      return Object.freeze({ owner: createdOwner, binding, reader: readAuthority, verifier, endpoint, isSimulated: () => simulated });
    } catch (error) {
      owner = null;
      try { await createdOwner.close(); } catch (cause) { setupFault = { cause }; }
      throw error;
    }
  }
  // A refused setting stays refused, because the settings are read once at the start. Any other failure may pass, so the next request tries again.
  const withRestartNote = error => {
    if (!(error instanceof Error) || error.code !== 'purchase_composition_invalid' || error.message.includes('restart the server')) return error;
    const message = `${error.message}; restart the server to retry`;
    try { error.message = message; return error; } catch {
      return Object.assign(new Error(message, { cause: error }), error.code !== undefined && { code: error.code }, error.details !== undefined && { details: error.details });
    }
  };
  const port = Object.freeze({
    ready: () => (closed ? Promise.reject(closedNow()) : (pending ??= init().catch(error => { pending = null; throw withRestartNote(error); }))),
    close: () => closePromise ??= (closed = true, currentAtt && (currentAtt.open = false, currentAtt = null),
      (async () => {
        let ownerEnd = null;
        const closeOwner = () => ownerEnd ??= (async () => { const target = owner; owner = null; await target?.close(); })();
        ended = (async () => { await pending?.catch(() => {}); if (setupFault) throw setupFault.cause; await closeOwner(); })();
        ended.catch(() => {}).then(() => { isOver = true; });
        try { await withinPartLimit('listingPort', ended, seams.partDelay); } catch (error) {
          // The connection does not wait for a setup that hangs.
          closeOwner().catch(() => {});
          if (display) exitIfStuck(() => !isOver, seams.exit);
          throw error;
        }
      })()),
  });
  if (display) return port;
  // `ended()` is the whole close without a limit. It exists once `close()` was called.
  portInternals.set(port, { portSources, ended: () => ended, isStuck: () => !isOver, runDisplay: work => displayScope.run(true, work),
    attach(att) { currentAtt = att; }, detach(att) { if (currentAtt === att) { att.open = false; currentAtt = null; } } });
  listingPorts.set(config, port);
  return port;
}
export const listingPortFor = (config, seams = {}) => createListingPort(config, seams, false);
export const createDisplayListingVerifier = (config, seams = {}) => createListingPort(config, seams, true);

function makeDelegatedCommands({ db, accountId, address, ownClaim, binding, closer, stopped, createDelegatedPurchaseApprovalReader }) {
  const selectRow = db.prepare("SELECT id, terms, terms_hash, withdrawn_at FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'");
  const selectApprovals = db.prepare('SELECT terms_hash, signer_address FROM approvals WHERE operation_id = ?');
  return operation => {
    const endpoint = operation?.state?.protocol?.listing?.seller?.publicEndpoint;
    if (!isText(endpoint)) return undefined;
    const operationId = operation.id, sdkReader = createDelegatedPurchaseApprovalReader({ db, accountId, purchaseId: operationId, binding });
    const run = method => id => {
      if (id !== operationId) return { current: false, code: 'approval_missing' };
      try {
        if (closer.closing() || stopped() !== false) return { current: false, code: 'approval_unreadable' };
        const row = selectRow.get(id, accountId);
        if (!row) return { current: false, code: 'approval_missing' };
        if (row.withdrawn_at !== null) return { current: false, code: 'approval_withdrawn' };
        if (JSON.parse(row.terms)?.buyer?.wallet !== address || selectApprovals.all(id).some(a => a.terms_hash !== row.terms_hash || a.signer_address !== address)) return { current: false, code: 'approval_unreadable' };
        const ans = sdkReader[method](id);
        return (!isPlain(ans) || typeof ans.current !== 'boolean' || (ans.current && method === 'read' && (ans.buyer !== ownClaim || ans.binding !== binding))) ? { current: false, code: 'approval_unreadable' } : ans;
      } catch { return { current: false, code: 'approval_unreadable' }; }
    };
    return Object.freeze({ endpoint, approval: Object.freeze({ readBeginState: run('readBeginState'), read: run('read') }) });
  };
}

const ownResource = async (closer, name, closeFn) => { try { closer.own(name, closeFn); } catch (error) { await Promise.resolve().then(closeFn).catch(() => {}); throw error; } };

/** Returns the private recovery and lane ports for an exact factory publication, or refuses purchase_composition_invalid. */
export function resolutionPortsOf(published) {
  if (!isObject(published) || !resolutionPorts.has(published)) throw invalid('published');
  return resolutionPorts.get(published);
}

/** True unless `ask()` answers exactly `false`. A missing check, a throw, a promise and any other value count as stopped. */
function isStopped(ask) {
  try {
    const answer = ask();
    if (answer !== false) Promise.resolve(answer).catch(() => {});
    return answer !== false;
  } catch { return true; }
}
/** The approval page with one more check: `stopped` is asked before the check of each request. A page without prepareReapproval stays without it. */
function withFactoryStop(page, stopped) {
  const asking = step => request => step({ ...request, stopped: () => isStopped(stopped) || isStopped(() => request.stopped()) });
  return { close: () => page.close(), prepare: asking(request => page.prepare(request)),
    ...(page.prepareReapproval && { prepareReapproval: asking(request => page.prepareReapproval(request)) }) };
}

/**
 * Lazy purchase factory: builds no purchase authority until `get()`, shares pending construction, and closes every resource in order.
 * - `stoppedCallback()` gives one function for the whole life of the factory. It answers `false` only while the factory is open and the
 *   current attempt says `false`. It opens nothing.
 * - `seams.disconnect` and `seams.stopWithClient` are required: a client that leaves stops every later step and ends an open approval page.
 * - A closed factory also closes the Listing port of this settings object, for good. A second factory with the same object refuses with
 *   purchase_composition_closed, so give it a copy of the settings.
 * - `seams.recordsOnly` is true only for the repair of saved records. The factory then opens without the keystore's password, and every
 *   later step that needs the password still refuses. A daily limit that is missing, damaged or used up does not stop it: opening reserves
 *   nothing, and each new reservation asks the ledger for the limit itself. Without the setting there is no cap, so that still refuses.
 */
export function createPurchaseFactory(config, seams = {}) {
  let published = null, pending = null, closed = false, closePromise = null, activeCloser = null, activeAbort = null, activePort = null, clearForwarding = null;
  // A later opening can run while a part of an earlier one still closes.
  const unfinished = new Set();
  function noteUnfinished(failure, done) {
    unfinished.add(failure);
    done.then(() => unfinished.delete(failure));
  }
  const folderRefusals = new WeakSet();
  // The stop check of the current attempt, from the moment it exists until that attempt is unwound.
  let attemptStopped = null;
  const factoryStopped = () => closed || isStopped(attemptStopped);
  async function construct(asked) {
    requireFactoryRuntime(seams?.nodeVersion);
    requireAll({ config: isObject(config), seams: isObject(seams) });
    const fnKey = findFn(config);
    if (fnKey) throw invalid(fnKey);
    const clock = seams.clock === undefined ? { now: Date.now } : seams.clock, fetchImpl = seams.fetchImpl === undefined ? globalThis.fetch : seams.fetchImpl;
    const directoryFetchImpl = seams.directoryFetchImpl === undefined ? fetchImpl : seams.directoryFetchImpl, chainFetchImpl = seams.chainFetchImpl === undefined ? fetchImpl : seams.chainFetchImpl;
    requireAll({ clock: isFn(clock?.now), fetchImpl: isFn(fetchImpl), directoryFetchImpl: isFn(directoryFetchImpl), chainFetchImpl: isFn(chainFetchImpl),
      terminal: seams.terminal === undefined || isFn(seams.terminal?.acquire), getListing: seams.getListing === undefined || isFn(seams.getListing),
      disconnect: seams.disconnect?.signal instanceof AbortSignal, stopWithClient: isFn(seams.stopWithClient), recordsOnly: [undefined, true].includes(seams.recordsOnly), exit: seams.exit === undefined || isFn(seams.exit) });
    const [{ assertPurchaseRpcEndpoint }, { assertDailyLimit }] = await Promise.all([import('./rpc-binding.mjs'), import('./daily-limit.mjs')]);
    const endpoint = assertPurchaseRpcEndpoint(config.chainRpcUrl, { network: config.network });
    const [dacsClient, nodeWallet] = await Promise.all([import('@kynesyslabs/dacs-client'), import('@kynesyslabs/dacs-client/node-wallet')]);
    requireAll({ tieBuyerJournal: isFn(nodeWallet.tieBuyerJournal), createKeylessPurchaseSource: isFn(nodeWallet.createKeylessPurchaseSource),
      createPurchaseService: isFn(dacsClient.createPurchaseService) });
    const paid = !seams.recordsOnly && await isPaidContinuation(config, asked);
    const hasCap = typeof config.dailyCapOs === 'bigint' && config.dailyCapOs >= 0n;
    if (!paid && (!seams.recordsOnly || !hasCap)) assertDailyLimit({ stateDir: config.stateDir, keystorePath: config.keystorePath, dailyCapOs: config.dailyCapOs }, () => new Date(clock.now()));
    const assertPayeeAllowed = createPayeeAllowlist(config.recipientAllowlist);
    requireAll({ stateDir: isText(config.stateDir) && isAbsolute(config.stateDir), keystorePath: isText(config.keystorePath) && isAbsolute(config.keystorePath),
      walletMode: config.walletMode === 'keystore', directoryOrigin: isOriginUrl(config.directoryOrigin),
      approvalOrigin: isOriginUrl(config.approvalOrigin, true), expectedChainIdentity: config.expectedChainIdentity === TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
    const enrollmentMod = await import('@kynesyslabs/dacs-client/host/verified-enrollment-reader');
    if (!isFn(enrollmentMod?.openVerifiedEnrollmentReader)) throw invalid('enrollments');
    try { if (enrollmentMod.parseTrustedNodePin(config.trustedNode).chainIdentity !== config.expectedChainIdentity) throw invalid('trustedNode'); } catch (cause) { throw invalid('trustedNode', cause); }
    if (config.writesEnabled !== true) throw refusal('purchase_configuration_refused', Object.freeze({ field: 'writesEnabled' }));
    if (!isFn(seams.stepFeeCeilings)) throw invalid('stepFeeCeilings');
    if ((await import('./guards.mjs')).createGuards({ stateDir: config.stateDir, keystorePath: config.keystorePath }).stopCheck()) throw refusal('writes_stopped');
    const { purchaseFolderRefusal, withClaimMark } = await import('./claim-mark.mjs');
    if (!seams.recordsOnly && !paid) {
      // Only a new start needs separate folders. A repeat can still report or end the saved purchase.
      const folderError = asked && !asked.purchaseId && purchaseFolderRefusal(config);
      if (folderError) {
        const { startedPurchase } = await import('./cold-status.mjs');
        if (!await startedPurchase(config, () => undefined, asked, clock.now())) {
          folderRefusals.add(folderError);
          throw folderError;
        }
      }
      passphraseOf(config);
    }
    // An issued payment can be read back with no spending allowance.
    const capOs = !hasCap ? 0n : config.dailyCapOs < DAILY_CAP_CEILING_OS ? config.dailyCapOs : DAILY_CAP_CEILING_OS, buyerMandateCapOs = capOs.toString();
    if (closed) throw closedNow();
    const [{ createCloser, trackPageApprovals }, { readKeystoreAddress }, { claimForAddress }, { createKeystoreWalletActions },
      { openPurchaseStore, buildPurchaseService, createAuthorityJobLookup }, { readWalletJournalIdentity, recordWalletJournalIdentity },
      { openWalletJournal, createRecoveryReaders, createKeyCalls, createWalletRecords, createWalletRows }, { createSettlementEvidence, createReconciliation, withSettlementHistory }, { DELIVERY_ANSWER_MS },
      { openStdioEnrollmentSource }, { createStdioAuthoritySources }, { operationIsOver }, demosSub, { createReadOnlyListingVerifier }] = await Promise.all([
      import('./composition-close.mjs'), import('./keystore-address.mjs'), import('./listing-terms.mjs'), import('./wallet-seam.mjs'),
      import('./purchase-store.mjs'), import('./journal.mjs'), import('./wallet-journal.mjs'), import('./reconcile.mjs'), import('./delivery-readback.mjs'),
      import('./enrollment-source.mjs'), import('./authority-sources.mjs'), import('./approval-records.mjs'),
      import('@kynesyslabs/dacs-client/substrate/demos'), import('@kynesyslabs/dacs-client/listing/read-only')]);
    if (closed) throw closedNow();
    // Only `close()` of the factory ends the program, once its own promise has settled.
    const closer = createCloser({ onStuck: noteUnfinished, ...(seams.partDelay && { partDelay: seams.partDelay }) }), attemptAbort = new AbortController(), closeSignal = attemptAbort.signal;
    activeCloser = closer; activeAbort = attemptAbort;
    let unwinding = false, boundReaders = null, boundSavedPurchases = null, walletJournal = null, attachment = null, port = null, reconciliation = null;
    clearForwarding = () => { boundSavedPurchases = null; if (port && attachment) portInternals.get(port).detach(attachment); };
    closer.own('readers', () => { boundReaders = null; }); // A draining pass can still check its local refusal.
    try {
      const address = readKeystoreAddress(config.keystorePath), keystoreRealPath = realpathSync(config.keystorePath), ownClaim = claimForAddress(address), accountId = `local:${address}`;
      const nodeAdmission = createTestnetAdmission({ rpcUrl: endpoint, fetchImpl, now: () => clock.now() });
      const admitTestnet = async () => { let ok; try { ok = await nodeAdmission.admit(); } catch (cause) { throw refusal(ADMISSION_REFUSED, undefined, cause); } if (ok !== true) throw refusal(ADMISSION_REFUSED); return true; };
      await admitTestnet();
      if (closed || closer.closing()) throw closedNow();
      const requireBound = () => { if (!boundReaders) throw new TypeError('reconcile_ports_invalid'); return boundReaders; };
      const forwardingReaders = createReconciliationReaders(requireBound, () => coordinates);
      const forwardingStore = Object.freeze(Object.fromEntries(['savePurchase', 'getPurchase', 'listPurchases'].map(name => [
        name, (...args) => boundSavedPurchases ? boundSavedPurchases[name](...args) : Promise.reject(refusal('purchase_store_unavailable'))])));
      const readUnsentStart = (lockOwner, purchaseId) => {
        if (!walletJournal?.isLive(lockOwner) || closeSignal.aborted) throw refusal('purchase_release_unproven');
        const operation = forwardingReaders.operation(purchaseId), history = operation?.id === purchaseId && operation.accountId === accountId && operation.kind === 'purchase' ? forwardingReaders.history(purchaseId) : null;
        if (!Array.isArray(history) || history.some((e, i) => !Number.isSafeInteger(e?.seq) || (i > 0 && history[i - 1].seq >= e.seq))) throw refusal('purchase_release_unproven');
        const rec = walletJournal.approvalView(lockOwner).approvals?.[purchaseId]?.[1], dec = rec?.closed === true && Number.isSafeInteger(rec.closedRevision) && rec.closedRevision >= 0 ? JSON.parse(rec.binding) : null;
        if (dec?.purchaseId !== purchaseId || dec?.operationId !== operation.id || !walletJournal.isLive(lockOwner) || closeSignal.aborted) throw refusal('purchase_release_unproven');
        return Object.freeze({ operation, history, approval1: Object.freeze({ purchaseId, operationId: operation.id, closed: true, revision: rec.closedRevision }) });
      };
      // Reconciliation takes the evidence only with the very journal it was made for, so the claim mark is bound before the evidence and the lane exist.
      const { journal, ledger, guards: walletGuards, lane, settlementEvidence } = await createKeystoreWalletActions({ config: { ...config, dailyCapOs: capOs }, stateDir: config.stateDir,
        stopSignal: AbortSignal.any([closeSignal, seams.disconnect.signal]), bindJournal: opened => withClaimMark(opened, config.stateDir, address),
        settlementEvidence: ({ journal, ledger }) => createSettlementEvidence({ readers: forwardingReaders, journal, ledger }),
        readUnsentStart, purchaseStore: forwardingStore, now: () => new Date(clock.now()), admitTestnet, bindTestnet: () => nodeAdmission.bind(), fences: nodeAdmission.fences });
      const clientGone = () => seams.disconnect.signal.aborted;
      const guards = Object.freeze({
        stopCheck: () => walletGuards.stopCheck() || clientGone(),
        effectsStoppedReason: () => walletGuards.effectsStoppedReason() ?? (clientGone() ? 'client_disconnected' : null),
        effectsStopped: () => closeSignal.aborted || clientGone() || walletGuards.effectsStopped(),
      });
      walletJournal = journal;
      const { db, store, savedPurchases, coordinates } = await journal.withLock(async lockOwner => {
        const opened = await openPurchaseStore({ owner: lockOwner, journal, keystoreRealPath, clock });
        await ownResource(closer, 'store', opened.close); return opened;
      });
      boundSavedPurchases = savedPurchases;
      const durableJournal = await journal.withLock(async lockOwner => {
        const { id } = readWalletJournalIdentity(journal, lockOwner), opened = await openWalletJournal({ path: `${keystoreRealPath}.wallet-journal.sqlite`, journalIdentity: id, recordIdentity: nextId => recordWalletJournalIdentity(journal, lockOwner, nextId) });
        await ownResource(closer, 'durableJournal', () => opened.close()); return opened;
      });
      port = listingPortFor(config, { clock, fetchImpl, directoryFetchImpl, chainFetchImpl, ...(seams.partDelay && { partDelay: seams.partDelay }) }); activePort = port;
      const { owner, binding, verifier, isSimulated } = await port.ready();
      closer.own('transportOwner', () => { if (unwinding) return undefined; port.close().catch(() => {}); return portInternals.get(port).ended(); });
      const jobLookup = createAuthorityJobLookup({ db, accountId, ownClaim }), enrollments = manageEnrollments(openStdioEnrollmentSource({ owner, trustedNode: config.trustedNode, clock }));
      await ownResource(closer, 'enrollments', enrollments.close);
      const readOnlyVerifier = createReadOnlyListingVerifier({ directoryOrigin: config.directoryOrigin, rpcUrl: endpoint, network: config.network, pinnedIdentity: config.expectedChainIdentity, directoryFetchImpl: endsWithPaymentRead(directoryFetchImpl), chainFetchImpl: endsWithPaymentRead(chainFetchImpl), now: () => clock.now() });
      const sources = createStdioAuthoritySources({ readOnlyVerifier, store: jobLookup, enrollments, clock }), internal = portInternals.get(port);
      attachment = { ownClaim, sources, jobLookup, matchingOpenJobs: makeMatchingOpenJobs(db, accountId, jobLookup, operationIsOver), closeSignal, open: true };
      internal.attach(attachment);
      // The adapter asks this about the seller of a purchase that is not saved yet. A factory that closes ends the read with its reader and gives no answer.
      const isSellerAdmitted = (pin, { signal }) => sources.isAdmitted(pin, { profile: binding.profile, signal })
        .finally(() => { if (closeSignal.aborted) throw closedNow(); });
      const sdkAdmission = Object.freeze({ binding, currentLocal: owner.currentLocal }), authority = await nodeWallet.admitTp1Authority(sdkAdmission), feeCeilingOs = dacsClient.PAID_WRITE_FEE_CEILING_OS;
      if (!isText(feeCeilingOs) || !/^[1-9][0-9]*$/.test(feeCeilingOs) || BigInt(feeCeilingOs) !== OWNER_FEE_LIMIT_OS) throw invalid('feeCeilingOs');
      const stopped = () => {
        if (closer.closing()) return true;
        const g = guards.effectsStopped();
        return g !== false ? g || true : journal.isLockLost();
      }, sourceOptions = { admission: sdkAdmission, owner, journal: durableJournal, stopped, feeCeilingOs };
      attemptStopped = stopped;
      requireJournalReady(closer, guards, journal);
      const tie = nodeWallet.tieBuyerJournal({ owner, authority, binding, journal: durableJournal, buyer: ownClaim });
      await ownResource(closer, 'buyerJournal', () => tie.release());
      const { nativeTransport } = await dacsClient.createKeylessSignedRelayTransport(sourceOptions);
      await ownResource(closer, 'nativeTransport', () => nativeTransport?.close?.());
      for (const m of ['binding', 'walletBinding', 'rpc', 'close']) if (!isFn(nativeTransport?.[m])) throw invalid(`nativeTransport.${m}`);
      const { sourceCapability } = await nodeWallet.createKeylessPurchaseSource(sourceOptions); await ownResource(closer, 'purchaseSource', () => sourceCapability?.close?.());
      const { evidenceSourceCapability } = await nodeWallet.createKeylessEvidenceSource(sourceOptions); await ownResource(closer, 'evidenceSource', () => evidenceSourceCapability?.close?.());
      for (const [name, cap] of [['sourceCapability', sourceCapability], ['evidenceSourceCapability', evidenceSourceCapability]])
        if (cap?.pins?.endpoint !== endpoint || cap.pins.network !== TP1_APPROVED_IDENTITY_RECORD.network || cap.pins.chainIdentity !== config.expectedChainIdentity) throw invalid(name);
      if (sourceCapability.journal?.journalId !== durableJournal.journalId) throw invalid('sourceCapability');
      const [{ createApprovalGuard }, { createPageApproval, consumeApprovedSelection }, { createStepBoundaryRouter, createStepSessionOpener, stepBridgeFor },
        { createWalletFor }, { createSourceDemoSellerTransport }, { createPurchaseWalletBridge }, { createBuyerAdapter, createAnchorPermitPort }] = await Promise.all([
        import('./approval-guard.mjs'), import('./page.mjs'), import('./step-wallet.mjs'), import('./wallet-for.mjs'),
        import('./seller-client.mjs'), import('@kynesyslabs/dacs-client/purchase/wallet-bridge'), import('./buyer-adapter.mjs')]);
      const protocolNetwork = sourceCapability.pins.network;
      const servicePublicChain = demosSub.createDemosPublicChainReader({ rpcUrl: endpoint, network: config.network, pinnedIdentity: config.expectedChainIdentity, fetchImpl: endsWithPaymentRead(chainFetchImpl) });
      const serviceChain = Object.freeze({ ...servicePublicChain, network: protocolNetwork, get evidenceMode() { return servicePublicChain.evidenceMode; },
        ...paymentReadsFrom({ sourceCapability, passiveChain: evidenceSourceCapability.chainReader(), chain: servicePublicChain, isClosing: closer.closing, isSimulated }) });
      const baseRouter = createStepBoundaryRouter(), draftRouter = { signerFor: (...a) => baseRouter.signerFor(...a), withSession: (...a) => baseRouter.withSession(...a), trackStep: (...a) => closer.trackStep(...a), closing: (...a) => closer.closing(...a) };
      const { bridgeWalletFactory, getPublicAccount, getWriteProfile } = stepBridgeFor(draftRouter), router = Object.freeze({ signerFor: baseRouter.signerFor, withSession: draftRouter.withSession }), openerCloser = Object.freeze({ ...closer, trackStep: draftRouter.trackStep });
      if (!isFn(createAnchorPermitPort)) throw invalid('anchorPermit');
      const anchorPermit = createAnchorPermitPort({ feeCeilingOs, bridgeWalletFactory, getPublicAccount, getWriteProfile }), rpcUrl = sourceCapability.pins.endpoint;
      const bridgeWith = source => () => createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl, network: protocolNetwork, journal: durableJournal, sourceCapability: source, requestWallet: anchorPermit.requestWallet, obtainPaidWritePermit: anchorPermit.obtainPaidWritePermit }) });
      const sessionPolicyFor = operation => {
        const now = clock.now(), expiresAt = typeof operation?.terms?.approvalExpiresAt === 'string' ? Date.parse(operation.terms.approvalExpiresAt) : NaN;
        if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new dacsClient.OperationError('seller_delegation_invalid', 'seller_delegation_invalid');
        return Object.freeze({ expiresAt });
      };
      const paymentReads = createPaymentReads(closeSignal);
      const delegated = makeDelegatedCommands({ db, accountId, address, ownClaim, binding: sdkAdmission.binding, closer, stopped, createDelegatedPurchaseApprovalReader: dacsClient.createDelegatedPurchaseApprovalReader });
      const dacsProtocol = Object.freeze({
        signedLane: query => journal.paymentLane(durableJournal.journalId, query),
        sellerTransport: createSourceDemoSellerTransport({ authority, binding, effectBoundary: router, sessionPolicyFor,
          endpointProofFor: () => { throw new dacsClient.OperationError('endpoint_proof_unavailable', 'no seller endpoint proof is available'); },
          delegatedCommandsFor(operation) {
            // The client saves payment verification before resolving the seller endpoint.
            paymentReads.opening?.deadline?.throwIfAborted();
            return delegated(operation);
          } }),
        walletAgreement: Object.freeze({ rpcUrl, network: protocolNetwork, journal: durableJournal, sourceCapability, bridgeFor: bridgeWith(sourceCapability),
          readAgreementDelivery: request => reconciliation?.readAgreementDelivery(request) ?? { complete: false } }), nativeAgreementPayment: sourceCapability,
        nativePaymentEvidence: dacsClient.createNativePaymentEvidenceConsumer({ rpcUrl, sourceCapability: evidenceSourceCapability, fetchImpl: owner.fetchImpl, now: () => clock.now() }),
        nativeSellerCommitment: dacsClient.createDevnetNativeCommitmentCapability({ authority, binding }),
        demDeliveryContext: dacsClient.createDemDeliveryContextRouteCaller({ authority, binding }),
      });
      const buyerAccess = Object.freeze({ assertWallet(candidate) { if (candidate !== address) throw new dacsClient.OperationError('buyer_access_closed', 'buyer_access_closed'); } });
      const serviceOptions = { db, store, coordinates, admission: sdkAdmission, wallet: address, origin: config.approvalOrigin, stopped, chain: serviceChain, verifier, service: FIXED_TEXT_SERVICE,
        config: Object.freeze({ demAmountEncoding: 'os-string', publicOrigin: config.approvalOrigin }), dacsProtocol, buyerAccess, clock, feeCeilingOs,
        receiptFeeCeilings: Object.freeze({ payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs }), buyerMandateCapOs };
      // Only the sending wallet can prove a refusal before signing. Keep all recovery on the keyless source.
      const builtService = buildPurchaseService({ ...serviceOptions, walletClose: true, orderWallet() {
        const source = draftRouter.orderSource();
        if (source.journal !== durableJournal || !isDeepStrictEqual(source.transportBinding, sourceCapability.transportBinding)) throw invalid('orderSource');
        return Object.freeze({ ...dacsProtocol.walletAgreement, sourceCapability: source, bridgeFor: bridgeWith(source) });
      } });
      retainedPaymentService(builtService.service);
      if (builtService.accountId !== accountId) throw invalid('accountId');
      // The client sets the seller timeout at construction. Payment and delivery reads share the same records and have separate limits.
      // Start keeps the client's timeout because the seller writes to the network first.
      let ofPayments = null;
      const paymentService = () => ofPayments ??= buildPurchaseService({ ...serviceOptions, dacsProtocol: Object.freeze({ ...dacsProtocol, sellerRequestTimeoutMs: PAYMENT_SELLER_ANSWER_MS }) }).service;
      let ofDeliveries = null;
      const deliveryService = () => ofDeliveries ??= buildPurchaseService({ ...serviceOptions, dacsProtocol: Object.freeze({ ...dacsProtocol, sellerRequestTimeoutMs: DELIVERY_ANSWER_MS }) }).service;
      let atOpen = null;
      const openingService = () => atOpen ??= buildPurchaseService({ ...serviceOptions, dacsProtocol: Object.freeze({ ...dacsProtocol, sellerRequestTimeoutMs: OPENING_ANSWER_MS }) }).service;
      const readback = Object.freeze({
        reportWalletResult: request => paymentReads.read(() => paymentService().reportWalletResult(request)),
        protocolRecheck: request => paymentReads.read(() => paymentService().protocolRecheck(request)),
      });
      const { service, protocol, readers, purchasesOf, openStarts, submitOrder } = builtService;
      for (const name of ['operation', 'operationByKey', 'history', 'token']) if (!isFn(readers?.[name])) throw invalid(`readers.${name}`);
      const walletIdentity = { network: owner.getContext().network, chainIdentity: config.expectedChainIdentity, address };
      const recoveryReaders = createRecoveryReaders({ readers, durableJournal, walletIdentity, service, accountId, closeSignal });
      const protocolRecheck = paymentRecheckFrom({ readers, accountId, paymentService, deliveryService, useRetainedPayment: builtService.useRetainedPayment, paymentReads, openingService,
        nodeRecheck: ({ operationId, token }) => openingService().protocolRecheck({ operationId, token }) });
      reconciliation = createReconciliation({ journal, ledger, lane, readers: forwardingReaders, settlementEvidence, service: Object.freeze({ ...service, protocolRecheck }), accountId, tokenOf: readers.token, clock,
        walletRecords: createWalletRecords({ durableJournal, walletIdentity }), keyCalls: createKeyCalls({ durableJournal, walletIdentity }), savedPurchases, stopped, paymentReads });
      await journal.withLock(async lockOwner => { boundReaders = { ...recoveryReaders, linkEnded: readers.linkEnded, walletEnding: readers.walletEnding }; await reconciliation.recheckPayments(lockOwner); await reconciliation.run(lockOwner); });
      const guard = createApprovalGuard({ journal, lane, guards, admission: nodeAdmission, clock, monotonic: () => performance.now(), binding, currentLocal: owner.currentLocal, isSimulated, readOperation: readers.operation, consumeApprovedSelection, assertPayeeAllowed, walletRows: createWalletRows({ durableJournal, walletIdentity }) });
      await ownResource(closer, 'guard', () => guard.close());
      const rawPage = createPageApproval({ now: () => clock.now() }); await ownResource(closer, 'page', () => rawPage.close());
      const wrappedPage = trackPageApprovals(seams.stopWithClient(withFactoryStop(rawPage, factoryStopped), seams.disconnect.signal), closer);
      const openStepSession = createStepSessionOpener({ owner, durableJournal, keystore: { path: keystoreRealPath, passphrase: () => passphraseOf(config), address },
        chain: { identityRecord: TP1_APPROVED_IDENTITY_RECORD, ...internal.portSources }, stopped, clock, closer: openerCloser, router, stepFeeCeilings: seams.stepFeeCeilings, readOperation: readers.operation });
      const walletFor = createWalletFor({ lane, guard, openStepSession }), terminal = seams.terminal ?? (await import('./approval-terminal.mjs')).createApprovalTerminal();
      const getListing = seams.getListing ?? (await Promise.all([import('./chain-reader.mjs'), import('./listing.mjs')]).then(([{ createChainReader }, { createListingVerifier }]) =>
        createListingVerifier({ directory: createDirectoryClient({ origin: config.directoryOrigin, fetchImpl: directoryFetchImpl }), chain: createChainReader({ admission: nodeAdmission, rpcUrl: endpoint, fetchImpl: chainFetchImpl }), now: () => clock.now(), walletMode: 'keystore' }).getListing));
      const adapter = createBuyerAdapter({ accountId, service, submitOrder, readback, protocol, readers, getListing, walletFor, guard, lane, reconciliation, journal, page: wrappedPage, terminal, guards, verifier, mode: config.walletMode, clock, assertPayeeAllowed, ledger, anchorPermit, savedPurchases, binding, purchasesOf, openStarts, isSellerAdmitted,
        requireSeparateFolders() { const error = purchaseFolderRefusal(config); if (error) throw error; },
        requirePassword: () => { passphraseOf(config); } });
      const resolution = Object.freeze({ journal, ledger, lane, settlementEvidence, readers: recoveryReaders, withSettlementHistory: (o, id, stage, work) => withSettlementHistory(settlementEvidence, o, id, stage, work) });
      if (closed || closer.closing()) throw closedNow();
      published = Object.freeze({ adapter, reconciliation, readers });
      resolutionPorts.set(published, resolution);
      return published;
    } catch (error) { attemptStopped = null; unwinding = true; clearForwarding(); attemptAbort.abort(); await closer.unwind(error); }
  }
  function get(asked) {
    if (closed) return Promise.reject(closedNow());
    if (published) return Promise.resolve(published);
    if (!pending) return pending = construct(asked).finally(() => { if (!published) pending = null; });
    // The opening call's folder refusal says nothing about a saved request waiting for it.
    if (!asked || asked.newPurchase) return pending;
    return pending.catch(error => {
      if (!folderRefusals.has(error)) throw error;
      return get(asked);
    });
  }
  return Object.freeze({
    get,
    close() {
      if (closePromise) return closePromise;
      closed = true; published = null; const inflight = pending, closerToEnd = activeCloser;
      pending = null; clearForwarding?.(); activeAbort?.abort();
      return closePromise = (async () => {
        let err, isOpening = inflight !== null;
        closingFactories++;
        if (closerToEnd) try { await closerToEnd.close(); } catch (e) { err = e; }
        if (inflight) {
          const opening = inflight.catch(() => {}).then(() => { isOpening = false; });
          // The opening can hold the wallet lock while it asks a seller, as a repeat does, so it has the time of a repeat.
          try {
            await withinPartLimit('factory', opening, seams.partDelay, () => {
              const p = activePort; activePort = null;
              if (p) Promise.resolve().then(() => p.close()).catch(() => {});
              if (activeCloser && !activeCloser.closing()) Promise.resolve().then(() => activeCloser.close()).catch(() => {});
            }, PURCHASE_CLOSE_DRAIN_MS);
          } catch (e) { err ??= e; }
        }
        const portToEnd = activePort; activePort = null;
        if (portToEnd) try { await portToEnd.close(); } catch (e) { err ??= e; }
        closingFactories--;
        err ??= unfinished.values().next().value;
        if (!err) return;
        exitIfStuck(() => isOpening || unfinished.size || portInternals.get(portToEnd)?.isStuck(), seams.exit);
        throw err;
      })();
    },
    built: () => published !== null && !closed,
    stoppedCallback: () => factoryStopped,
    heldStep: purchaseId => (published && !closed ? published.reconciliation.heldStep(purchaseId) : null),
  });
}
