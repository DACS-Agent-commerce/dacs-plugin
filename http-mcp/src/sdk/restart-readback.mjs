// After a restart: reads the purchases whose payment may be out back from the chain, and ends the restart hold of those that are
// paid and verified. The client compares and saves, through a purchase service without a protocol: nothing here can sign, send,
// free a wallet or say that a purchase is unpaid. Every outcome other than `verified` leaves the purchase as it was, held.
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { agreementRequestHash, createCoordinateStore, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '@kynesyslabs/dacs-client';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { createOperationStore, OperationError } from '../operations.mjs';
import { walletLane } from '../portal/agreement-create-lane.mjs';
import { hasSignedRelayGrant, openDatabase, transaction } from '../store/database.mjs';
import { createConfirmedCopyReader, createConfirmedHashReader } from '../wallet/signed-relay-admission.mjs';
import { createDemosChainReader, readNode } from './chain-reader.mjs';
import { createRecoveryRows, rowMissing, savedChainMatches } from './purchase-recovery.mjs';
import { pausedCancelText } from './purchase-refusals.mjs';
import { createRestartPaymentCancel, PAYMENT_CANCEL_REASON, paymentIsOut } from './restart-payment-cancel.mjs';

/** For one start: how many purchases are read, the pause before each, and the time after which no further one is begun. */
export const RESTART_BOUNDS = Object.freeze({ purchases: 20, pauseMs: 1_000, totalMs: 60_000 });
/** Per-purchase limits for the page's read-only recheck after a restart: growing pause up to maxPauseMs, then one try per maxPauseMs. */
export const RECHECK_BOUNDS = Object.freeze({ limit: 8, basePauseMs: 2_000, maxPauseMs: 60_000 });
/** The event that says a delivery was started after a restart; a purchase gets it at most once. */
export const DELIVERY_STARTED = 'restart_delivery_started';
const DRAIN_MS = 5_000;
const UNVERIFIED = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'], PAYMENT_OUT = [...UNVERIFIED, 'settled_verified'];
const COPIED = Object.entries({ operations: 'id', operation_events: 'operation_id', write_coordinates: 'operation_id' });

// The purchase alone, in memory: what the client decides there reaches no other row.
function copyOf(db, id) {
  const copy = openDatabase(':memory:');
  copy.exec('PRAGMA foreign_keys = OFF');
  for (const [table, key] of COPIED) for (const row of db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(id)) {
    copy.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  }
  return copy;
}

// In-memory copy of the wallet journal: an Agreement CREATE probe that is not found leaves the real journal untouched.
function memoryJournal(entries) {
  const map = new Map(entries.map(([key, value]) => [key, structuredClone(value)])), locks = new Map();
  const withWalletLock = async (key, work) => {
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(() => work({ key }));
    locks.set(key, next);
    try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
  };
  return {
    get: async (key) => structuredClone(map.get(key)),
    put: async (key, value) => { map.set(key, structuredClone(value)); },
    entries: async () => [...map.entries()].map(([key, value]) => [key, structuredClone(value)]),
    withWalletLock,
    withOwnedOrAcquiredLane: (key, work, { owner } = {}) => (owner?.key === key ? Promise.resolve().then(() => work(owner)) : withWalletLock(key, work)),
    appendUnderLock: async (_lane, key, value) => {
      if (map.has(key)) throw Object.assign(new Error('journal key exists'), { code: 'journal-key-exists' });
      map.set(key, structuredClone(value));
    },
  };
}

/**
 * Returns `{ due, check, close, drain }`. `due()` lists the held purchases whose payment was handed out, the last changed first.
 * `check(purchase, signal)` resolves the client's outcome for one of them; after `verified` its hold has ended, and `deliver`
 * was called unless the purchase path is held, `paused(id)` is true (the stop file) or a start already called it. `close()` closes the source, `drain()` waits a
 * bounded time for the started deliveries. `parts` is the composition's `restartParts`, `held` the holds of this process.
 * `linkCurrent(id)`, whether the wallet still has the link of the purchase, is asked where a click resumes a purchase or ends its
 * pause, and before records of an Agreement are written. A proven payment is saved under a new link too; the recovery gate then
 * decides about its delivery. `stopsMet()` counts the stops that this check met by `stopped`.
 */
export function createRestartCheck({ parts: { chain, openSource, verifyDealOver, pathHeld, openCreateSource, createPurchaseWalletBridge, noteChainProof }, db, ops, coordinates, journal, held, deliver, now, paused, stopped, linkCurrent = () => true }) {
  if (typeof paused !== 'function' || typeof stopped !== 'function') throw new TypeError('createRestartCheck requires paused and stopped functions');
  const rows = createRecoveryRows({ db, now });
  const paymentOut = db.prepare(`SELECT o.id AS operationId, o.account_id AS accountId, json_extract(o.terms, '$.buyer.wallet') AS wallet
    FROM operations o JOIN write_coordinates c ON c.operation_id = o.id WHERE o.kind = 'purchase' AND o.status IN (${PAYMENT_OUT.map(() => '?')})
    ORDER BY c.verified_at IS NOT NULL, o.updated_at DESC, o.id`);
  const claimedCreate = db.prepare("SELECT account_id, wallet, request_bytes, request_hash FROM agreement_create_deliveries WHERE operation_id = ? AND state = 'claimed'");
  const savedPause = db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ? LIMIT 1');
  const termsRow = db.prepare("SELECT status, terms, terms_hash FROM operations WHERE id = ? AND kind = 'purchase'");
  const confirmedHashOf = createConfirmedHashReader({ db });
  const sameChainBinding = (operationId) => {
    try {
      const row = termsRow.get(operationId);
      return Boolean(row) && savedChainMatches(JSON.parse(row.terms), row.terms_hash, { network: chain.network, chainIdentity: chain.pinnedIdentity });
    } catch { return false; }
  };
  const isNodeChanged = (operationId) => held.get(operationId) === 'recovery_binding_changed' && sameChainBinding(operationId);
  // A node-changed purchase whose payment is verified. It keeps its hold, and of all steps only its delivery check is open.
  const deliversHeld = (operationId) => isNodeChanged(operationId) && termsRow.get(operationId).status === 'settled_verified' && Boolean(coordinates.get(operationId)?.verifiedAt);
  let stops = 0;
  const stopMet = (operationId) => { const met = stopped(operationId); if (met) stops += 1; return met; };
  const deliveries = [];
  const inFlight = new Map(), activeDeliveries = new Map(), recheckState = new Map();
  let source = null;

  // Forgets a refused opening so the next purchase opens again.
  function getSource() {
    if (!source) {
      const opening = Promise.resolve().then(openSource);
      source = opening;
      opening.catch(() => { if (source === opening) source = null; });
    }
    return source;
  }

  // Whether the node behind this server proves now that it is on the server's chain.
  async function chainProven(operationId, signal) {
    const proven = await observeChain(signal);
    if (stopMet(operationId)) return { proven: false, outcome: 'readback_only' };
    noteChainProof?.(operationId, proven);
    return proven ? { proven } : { proven, outcome: 'chain_unproven' };
  }

  async function observeChain(signal) {
    try {
      const opened = await getSource();
      if (typeof opened?.observeBinding !== 'function') return false;
      const proven = await opened.observeBinding({ signal });
      return opened.pins?.network === chain.network && opened.pins?.chainIdentity === chain.pinnedIdentity
        && proven?.network === chain.network && proven?.chainIdentity === chain.pinnedIdentity;
    } catch { return false; }
  }

  // One answer for each read, so the saved decision rests on the very answers the copy was decided with.
  function readerOf(signal, { operationId, wallet, allowUnretained = false } = {}) {
    const answers = new Map();
    const once = (name, read) => (...args) => {
      const key = `${name} ${args[0]}`;
      if (!answers.has(key)) answers.set(key, read(...args));
      return answers.get(key);
    };
    const passiveTransfer = once('passiveTransfer', async (hash) => (await getSource()).chainReader().observePassiveTransfer(hash, { signal, allowUnretained: false }));
    const purchaseTransfer = allowUnretained
      ? once('purchaseTransfer', async (hash) => (await getSource()).chainReader().observePassiveTransfer(hash, { signal, allowUnretained: true }))
      : passiveTransfer;
    const tx = once('transaction', async (hash) => {
      const opened = await getSource();
      return typeof opened.readRpc === 'function' ? readNode(opened, 'getTxByHash', { hash }, signal) : chain.getTransaction(hash, { signal });
    });
    const transactionStatus = once('status', async (hash) => readNode(await getSource(), 'getTransactionStatus', { hash }, signal));
    const chainReads = { ...chain, get evidenceMode() { return chain.evidenceMode; }, networkIdentity: once('identity', () => chain.networkIdentity({ signal })),
      getTransaction: tx, observeTransfer: passiveTransfer, observePurchaseTransfer: purchaseTransfer };
    const confirmedCopy = createConfirmedCopyReader({ db, operationId, wallet });
    const reader = createDemosChainReader({
      rpcUrl: chain.rpcOrigin,
      network: chain.network,
      chainReads,
      confirmedCopy,
      transactionStatus,
      assertCurrent: () => { signal?.throwIfAborted?.(); },
    });
    return Object.freeze({ ...reader, get evidenceMode() { return reader.evidenceMode; }, getIdentities: chain.getIdentities });
  }

  // Ends this hold. True for the one start, of all servers on this database, that is to start the delivery.
  const release = (operationId, { keepHeld = false } = {}) => { const pausedNow = paused(operationId) || stopMet(operationId); return transaction(db, () => {
    const { state, revision } = rows.get(operationId);
    if (!['recovered', 'active'].includes(state) && !(state === 'recovering' && keepHeld && deliversHeld(operationId))) return null;
    if (!keepHeld && state === 'recovered') rows.advance(operationId, 'active', revision);
    if (pathHeld() || pausedNow || Boolean(savedPause.get(operationId)) || ops.history(operationId).some(({ type }) => type === DELIVERY_STARTED)) return false;
    ops.record(operationId, DELIVERY_STARTED, {});
    return true;
  }); };

  function check(purchase, signal, options) {
    const running = inFlight.get(purchase.operationId);
    if (running) return running;
    const work = runCheck(purchase, signal, options).finally(() => { if (inFlight.get(purchase.operationId) === work) inFlight.delete(purchase.operationId); });
    inFlight.set(purchase.operationId, work);
    return work;
  }

  async function runCheck({ operationId, accountId, wallet }, signal, { resume = false } = {}) {
    const bindingChanged = held.get(operationId) === 'recovery_binding_changed';
    if (bindingChanged && !sameChainBinding(operationId)) return 'binding_changed';
    const { reportedTxHash, verifiedAt } = coordinates.get(operationId);
    const confirmedHash = verifiedAt ? null : confirmedHashOf(operationId);
    const wanted = reportedTxHash ?? confirmedHash;
    const signed = verifiedAt ? null : await journal.get(nativeWalletLaneKey({ network: chain.network, chainIdentity: chain.pinnedIdentity }, wallet));
    const laneMatches = Boolean(signed?.signedTransaction && (!wanted || signed.hash === wanted));
    const hasJournalCopy = laneMatches && (!wanted || (await journal.get(`devnet/native-transfer/${wanted}`)) != null);
    const savedHash = verifiedAt || hasJournalCopy ? null : wanted;
    const savedCopy = savedHash ? createConfirmedCopyReader({ db, operationId, wallet })(savedHash) : null;
    const txHash = reportedTxHash ?? (hasJournalCopy ? signed.hash : savedCopy?.hash);
    if (!verifiedAt && !hasJournalCopy && !savedCopy) return 'no_signed_copy';
    // The client's settlement would also close another open payment of this wallet; both stay held instead.
    if (!verifiedAt && coordinates.unresolvedForSender(wallet, operationId, UNVERIFIED).length > 0) return 'another_payment_open';
    if (bindingChanged) {
      if (stopMet(operationId)) return 'readback_only';
      const proof = await chainProven(operationId, signal);
      if (!proof.proven) return proof.outcome;
    }
    const reader = readerOf(signal, { operationId, wallet, allowUnretained: Boolean(!verifiedAt && !hasJournalCopy && savedCopy) });
    const request = { accountId, operationId, txHash, attachOnly: true }, copy = copyOf(db, operationId);
    // The copy hands out no link, so its secret is a placeholder.
    const stores = { db: copy, ops: createOperationStore({ db: copy, handoffSecret: '-'.repeat(32), now }), coordinates: createCoordinateStore({ db: copy, now }) };
    try {
      const { verification } = await verifyDealOver({ ...stores, chain: reader })(request);
      if (verification.outcome !== 'verified') return verification.outcome;
    } finally { copy.close(); }
    if (signal.aborted) return 'stopped';
    if (stopMet(operationId)) return 'readback_only';
    if (resume && !linkCurrent(operationId)) return 'link_changed';
    const { verification } = await verifyDealOver({ db, ops, coordinates, chain: reader })(request);
    if (verification.outcome !== 'verified') return verification.outcome;
    const start = release(operationId, { keepHeld: bindingChanged });
    if (start === null) return 'hold_changed';
    if (!bindingChanged) held.delete(operationId);
    recheckState.delete(operationId);
    if (start) {
      const delivery = Promise.resolve().then(() => deliver({ operationId, accountId }))
        .finally(() => { if (activeDeliveries.get(operationId) === delivery) activeDeliveries.delete(operationId); });
      activeDeliveries.set(operationId, delivery);
      deliveries.push(delivery);
    }
    return 'verified';
  }

  const isHeld = (operationId) => held.get(operationId) === 'recovery_readback_only' || isNodeChanged(operationId);
  // Explicit resume skips a saved pause, never a live stop file.
  const blockedByStop = (operationId, resume = false) => (resume ? stopMet(operationId) : (paused(operationId) || stopMet(operationId)));

  // Read-only check of a claimed Agreement CREATE after a restart: reads it back on a copy once, then writes the records that the
  // read changed into the real journal, under its locks and only if the real ones are unchanged. The lane record is written last:
  // while it is unfinished the next check reads again and finishes the others. A journal error leaves the purchase held.
  async function runCreateCheck({ operationId, accountId, wallet }, signal, { resume = false } = {}) {
    const row = claimedCreate.get(operationId), operation = ops.get(accountId, operationId);
    if (!row || !operation || row.account_id !== accountId || row.wallet !== wallet || operation.terms?.buyer?.wallet !== wallet) return 'no_signed_copy';
    let request;
    try { request = JSON.parse(Buffer.from(row.request_bytes).toString('utf8')); } catch { return 'no_signed_copy'; }
    if (agreementRequestHash(request) !== row.request_hash || request.artifactKind !== 'Agreement' || request.network !== operation.terms.network
      || request.jobId !== operation.terms.protocol?.jobId || request.owner !== `did:demos:agent:${wallet.slice(2)}`) return 'no_signed_copy';
    const lane = walletLane({ network: request.network, chainIdentity: request.transaction?.content?.chainIdentity, address: wallet });
    const walletKey = `sr2/wallet/${lane}`;
    const entries = await journal.entries(), walletRecord = entries.find(([key]) => key === walletKey)?.[1];
    if (!walletRecord?.signedTransaction) return 'no_signed_copy';
    if (walletRecord.approved?.logicalAddress !== request.logicalAddress || walletRecord.approved?.contentHash !== request.contentHash
      || walletRecord.approved?.envelopeHash !== request.envelopeHash || walletRecord.nonce !== request.transaction.content.nonce
      || walletRecord.signedTransaction.hash !== walletRecord.hash) return 'no_signed_copy';
    if (held.get(operationId) === 'recovery_binding_changed') {
      if (blockedByStop(operationId, resume)) return 'readback_only';
      const proof = await chainProven(operationId, signal);
      if (!proof.proven) return proof.outcome;
    }
    if (walletRecord.stage === 'broadcast-accepted' && walletRecord.anchorReceipt && walletRecord.observation === 'native-read-visible') return 'verified';
    const plan = entries.find(([key, value]) => key.startsWith('sr2/adapter/') && value?.logicalAddress === request.logicalAddress
      && value?.writer === request.owner && value?.artifactKind === 'Agreement' && value?.hash === request.contentHash
      && value?.envelopeHash === request.envelopeHash && value?.stage !== 'prepared' && value?.artifact)?.[1];
    if (!plan) return 'no_signed_copy';
    const input = { logicalAddress: request.logicalAddress, artifact: plan.artifact, writer: request.owner, artifactKind: 'Agreement', receiptContentHash: request.contentHash };
    const readOnlyWallet = () => ({ getPublicAccount: () => ({ address: wallet }),
      getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network: request.network, transactionKinds: [DEVNET_AGREEMENT_KIND] }),
      request: () => { throw new Error('read-only CREATE recheck never asks a wallet'); } });
    if (blockedByStop(operationId, resume)) return 'readback_only';
    const copy = memoryJournal(entries);
    let createSource;
    try { createSource = await openCreateSource(copy); } catch { return 'chain_unavailable'; }
    try {
      const bridgeOver = (targetJournal) => createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: createSource.pins.endpoint,
        network: createSource.pins.network, journal: targetJournal, sourceCapability: createSource, requestWallet: readOnlyWallet }) });
      const probe = await bridgeOver(copy).resume(input);
      if (probe.status !== 'native-read-visible') return probe.status;
      if (signal.aborted) return 'stopped';
      if (blockedByStop(operationId, resume)) return 'readback_only';
      if (!linkCurrent(operationId)) return 'link_changed';
      const initial = new Map(entries);
      const changed = (await copy.entries()).filter(([key, value]) => !initial.has(key) || !isDeepStrictEqual(initial.get(key), value))
        .sort(([a], [b]) => Number(a === walletKey) - Number(b === walletKey));
      if (changed.length === 0) return 'verified';
      const nativeLane = nativeWalletLaneKey({ network: request.network, chainIdentity: request.transaction?.content?.chainIdentity }, wallet);
      const commit = () => journal.withWalletLock(walletKey, async () => {
        for (const [key] of changed) {
          const current = await journal.get(key);
          if (initial.has(key) ? !isDeepStrictEqual(current, initial.get(key)) : current !== undefined) return 'journal_changed';
        }
        // A stop or wallet relink may have come while this check waited for the locks.
        if (blockedByStop(operationId, resume)) return 'readback_only';
        if (!linkCurrent(operationId)) return 'link_changed';
        for (const [key, value] of changed) {
          await journal.put(key, value);
          if (!isDeepStrictEqual(await journal.get(key), value)) return 'journal_unavailable';
        }
        return 'verified';
      });
      const native = changed.some(([key]) => key === nativeLane || key.startsWith('devnet/native-transfer/'));
      try { return await (native ? journal.withWalletLock(nativeLane, commit) : commit()); } catch { return 'journal_unavailable'; }
    } finally { await createSource.close(); }
  }

  function checkCreate(purchase, signal, options) {
    const running = inFlight.get(purchase.operationId);
    if (running) return running;
    const work = runCreateCheck(purchase, signal, options).finally(() => { if (inFlight.get(purchase.operationId) === work) inFlight.delete(purchase.operationId); });
    inFlight.set(purchase.operationId, work);
    return work;
  }

  // A click on a node-changed purchase whose payment is verified. Null sends it on to the delivery check, as often as for a purchase
  // that is not held, once the node proved the chain and no check or delivery of this server runs for the purchase.
  async function recheckPaid(operationId, signal) {
    for (;;) {
      await inFlight.get(operationId)?.catch(() => {});
      if (activeDeliveries.has(operationId)) {
        await activeDeliveries.get(operationId);
        return { outcome: 'verified', retryAfterMs: null };
      }
      const proof = await chainProven(operationId, signal);
      if (!proof.proven) return { outcome: proof.outcome, retryAfterMs: null };
      if (!inFlight.has(operationId) && !activeDeliveries.has(operationId)) return null;
    }
  }

  // Read-only page recheck for a held purchase whose payment or Agreement CREATE may be out: bounded per purchase with a growing pause.
  // A CREATE without a matching signed copy answers `nothingToRead`: the try does not count, and the page gets the refusal of the hold.
  async function recheck(operation, options = {}) {
    const answer = operation ? await recheckHeld(operation, options) : null;
    // The work may have run without this click, or longer than the link it came with. Such a click ends no pause.
    return options.resume && answer?.outcome === 'verified' && !linkCurrent(operation.id) ? { outcome: 'link_changed', retryAfterMs: null } : answer;
  }
  async function recheckHeld(operation, { signal = new AbortController().signal, bounds = RECHECK_BOUNDS, resume = false }) {
    if (activeDeliveries.has(operation.id)) {
      await activeDeliveries.get(operation.id);
      return { outcome: 'verified', retryAfterMs: null };
    }
    if (!isHeld(operation.id)) return null;
    if (deliversHeld(operation.id)) return recheckPaid(operation.id, signal);
    const hasPayment = PAYMENT_OUT.includes(operation.status) && Boolean(coordinates.get(operation.id));
    const hasCreate = !hasPayment && Boolean(openCreateSource && createPurchaseWalletBridge && claimedCreate.get(operation.id));
    if (!hasPayment && !hasCreate) return null;
    const unread = (outcome) => (hasCreate && outcome === 'no_signed_copy' ? { outcome, retryAfterMs: null, nothingToRead: true } : null);
    const running = inFlight.get(operation.id);
    if (running) {
      const outcome = await running;
      if (outcome === 'verified' && activeDeliveries.has(operation.id)) await activeDeliveries.get(operation.id);
      return unread(outcome) ?? { outcome, retryAfterMs: null };
    }
    const state = recheckState.get(operation.id) ?? { attempts: 0, nextAt: 0 };
    const at = now();
    if (at < state.nextAt) {
      return { outcome: state.attempts >= bounds.limit ? 'recheck_limit' : 'recheck_paused', retryAfterMs: state.nextAt - at };
    }
    state.attempts += 1;
    const pauseMs = state.attempts >= bounds.limit
      ? bounds.maxPauseMs
      : Math.min(bounds.maxPauseMs, bounds.basePauseMs * (2 ** (state.attempts - 1)));
    state.nextAt = at + pauseMs;
    recheckState.set(operation.id, state);
    const target = { operationId: operation.id, accountId: operation.accountId, wallet: operation.terms.buyer.wallet };
    let outcome;
    try {
      outcome = await (hasPayment ? check(target, signal, { resume }) : checkCreate(target, signal, { resume }));
    } catch (error) {
      state.nextAt = now() + pauseMs;
      throw error;
    }
    if (outcome === 'verified') {
      recheckState.delete(operation.id);
      if (activeDeliveries.has(operation.id)) await activeDeliveries.get(operation.id);
      return { outcome, retryAfterMs: null };
    }
    if (unread(outcome)) {
      state.attempts -= 1;
      state.nextAt = at;
      return unread(outcome);
    }
    state.nextAt = now() + pauseMs;
    return { outcome, retryAfterMs: pauseMs };
  }

  async function close() {
    if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    if (inFlight.size > 0 || !source) return;
    const current = source;
    source = null;
    await (await current.catch(() => null))?.close();
  }

  return { check, recheck, isHeld, deliversHeld, stopsMet: () => stops, due: () => paymentOut.all(...PAYMENT_OUT).filter(({ operationId }) => isHeld(operationId)),
    close, drain: () => Promise.race([Promise.allSettled(deliveries), sleep(DRAIN_MS, undefined, { ref: false })]) };
}

/**
 * Runs `check` over `due()` within `bounds`, in the background, waiting while `stopped()` is true. Returns `stop()`. Only a stop that
 * this server sees, by `stopped()` or `stopsMet()`, begins another pass over what is still due. A purchase that is not verified for
 * any other reason is passed over, and the next one is read.
 */
export function startRestartReadback({ due, check, close, drain, logger, now, stopped = () => false, stopsMet = () => 0, bounds = RESTART_BOUNDS, pause = (ms, signal) => sleep(ms, undefined, { signal, ref: false }) }) {
  const control = new AbortController(), { signal } = control;
  async function run() {
    let first = true;
    while (!signal.aborted) {
      const list = due();
      if (list.length === 0) break;
      if (!first && stopped()) {
        await pause(bounds.pauseMs, signal).catch(() => {});
        continue;
      }
      first = false;
      const until = now() + bounds.totalMs;
      let read = 0, sawStop = false;
      for (const purchase of list.slice(0, bounds.purchases)) {
        await pause(bounds.pauseMs, signal).catch(() => {});
        if (signal.aborted || now() >= until) break;
        if (read > 0 && stopped()) { sawStop = true; break; }
        read += 1;
        const met = stopsMet(), outcome = await check(purchase, signal).catch((error) => error?.code ?? 'failed');
        logger.info('purchase_restart_readback', { operationId: purchase.operationId, outcome });
        if (outcome !== 'verified' && (stopped() || stopsMet() !== met)) { sawStop = true; break; }
      }
      if (!sawStop && list.length > read) logger.warn('purchase_restart_readback_left', { left: list.length - read });
      if (!sawStop) break;
    }
  }
  const running = run()
    .catch((error) => logger.warn('purchase_restart_readback_failed', { cause: error?.code ?? 'unknown' }))
    .then(close)
    .catch((error) => logger.warn('purchase_restart_readback_close_failed', { cause: error?.code ?? 'unknown' }));
  return () => { control.abort(); return running.then(drain); };
}

// The state `prepare` saves and nothing later: one status, one stage, these members and the one event.
const PREPARED = Object.freeze({ status: 'agreement_pending', stage: 'identity' });
const PREPARED_STATE = new Set(['preparedVerification', 'protocol', 'sellerDisplayName']);
const PREPARED_PROTOCOL = new Set(['stage', 'listing', 'attempts', 'anchorWrite']);
export const CANCEL_REASON = 'cancelled after restart; saved state proved nothing was signed, claimed, issued or sent';
const BLOCKING_ROWS = [
  ['SELECT 1 FROM approvals WHERE operation_id = ?', 'an approval is already recorded'],
  ['SELECT 1 FROM challenges WHERE consumed_by = ?', 'an approval challenge was already claimed'],
  ["SELECT 1 FROM challenges WHERE CASE WHEN json_valid(binding) THEN json_extract(binding, '$.operation') = ? ELSE 1 END", 'a signature may already have been asked for'],
  ['SELECT 1 FROM agreement_create_deliveries WHERE operation_id = ?', 'an Agreement CREATE delivery exists for this purchase'],
  ['SELECT 1 FROM write_coordinates WHERE operation_id = ?', 'payment coordinates exist for this purchase'],
  ['SELECT 1 FROM purchase_wallet_reports WHERE operation_id = ?', 'a wallet report exists for this purchase'],
  ['SELECT 1 FROM relay_capabilities WHERE operation_id = ?', 'a wallet relay capability was issued for this purchase'],
];
const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// The client's own journal lock of one purchase's Agreement submission.
const agreementLock = (operationId) => `plugin/agreement/${operationId}`;

/**
 * Cancels a purchase held after a restart when its saved state is exactly what `prepare` leaves: its recovery row with an unchanged
 * context, the prepared status, stage and members, and no challenge, signature, session, delivery, grant or payment. Everything is
 * read in the transaction that cancels; anything missing or unreadable refuses. Kills any saved approval (`withdrawn_at`) and marks
 * the recovery row `terminal` in the same transaction.
 *
 * The wallet journal is read, and the purchase is cancelled, under the purchase's own Agreement lock of the journal. The client holds
 * that lock for a whole submission and reads the purchase again under it. A plan is therefore written before this read, which sees
 * it, or not at all, since the submission then finds the purchase cancelled.
 *
 * With `closePayment` and `payerNonce`, a purchase whose payment was handed out is cancelled too when that payment stopped before
 * signing (restart-payment-cancel.mjs), also while the purchase carries its own pause, which stays saved. Without them it refuses,
 * as any purchase later than prepared. `readRestartProof(id)` (purchase-recovery.mjs) gives the refusal of a paused purchase its words;
 * without it that text says that nothing is known.
 */
export function createRestartCancel({ db, ops, accounts, held, starts, journalOf, currentBindingDigest, stopped, now, closePayment, payerNonce, readRestartProof = () => ({}) }) {
  const cancelPayment = closePayment && payerNonce ? createRestartPaymentCancel({ db, ops, closePayment, payerNonce }) : null;
  const pausedRow = db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ? LIMIT 1');
  const rawOp = db.prepare("SELECT status, terms, state, withdrawn_at FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'");
  const recoveryRow = db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?');
  const blockingRows = BLOCKING_ROWS.map(([sql, detail]) => [db.prepare(`${sql} LIMIT 1`), detail]);
  const opEvents = db.prepare('SELECT type, data FROM operation_events WHERE operation_id = ? ORDER BY seq');
  const withdraw = db.prepare('UPDATE operations SET withdrawn_at = COALESCE(withdrawn_at, ?) WHERE id = ?');
  const finishRecovery = db.prepare("UPDATE purchase_session_recovery SET state = 'terminal', revision = revision + 1, updated_at = ? WHERE operation_id = ? AND state <> 'terminal'");

  return async function cancelHeld({ accountId, operationId, wallet }) {
    if (stopped()) throw new OperationError('writes_stopped', 'writes are stopped, so this purchase was not cancelled');
    const cause = held.get(operationId);
    if (cause === 'recovery_row_missing') throw rowMissing();
    const refuse = (detail) => { throw new OperationError('recovery_held', `${detail}, so this purchase was not cancelled`, { cause }); };
    if (cause !== 'recovery_readback_only') refuse(`purchase hold (${cause ?? 'unknown'}) cannot be cancelled`);
    const journal = journalOf?.();
    if (!journal) refuse('the wallet journal is missing');

    // The purchase and its unchanged recovery row, as every cancel after a restart needs them.
    function read() {
      if (stopped()) throw new OperationError('writes_stopped', 'writes are stopped, so this purchase was not cancelled');
      const row = rawOp.get(operationId, accountId), events = opEvents.all(operationId);
      // The purchase's own pause stops what the server does by itself. The cancel of a handed-out payment rests on its own proof, while
      // the hold and then the closed grant block signing and sending, and a purchase that is cancelled already has nothing left to pause.
      if (!paymentIsOut(row?.status) && row?.status !== 'cancelled' && pausedRow.get(operationId)) throw new OperationError('writes_suspended', pausedCancelText(readRestartProof(operationId)));
      if (accounts.walletOwner(wallet) !== accountId) throw new OperationError('not_found', 'operation not found');
      if (!row) throw new OperationError('not_found', 'operation not found');
      let terms, state;
      try { terms = JSON.parse(row.terms); state = JSON.parse(row.state); } catch { refuse('the saved purchase state is unreadable'); }
      if (!plainObject(terms) || !plainObject(state) || terms.buyer?.wallet !== wallet || !plainObject(terms.protocol) || !plainObject(state.protocol)) {
        refuse('the saved purchase state is incomplete or unreadable');
      }
      const rec = recoveryRow.get(operationId);
      if (!rec) throw rowMissing();
      if (rec.account_id !== accountId || rec.wallet !== wallet || rec.binding_generation !== accounts.walletLinkGeneration(wallet)
        || rec.startup_binding_digest !== currentBindingDigest()) refuse('the saved recovery context changed');
      if (row.status !== 'cancelled' && rec.state !== 'recovered') refuse(`the recovery row is ${rec.state}`);
      return { row, events, terms, state, rec };
    }
    // Ends the purchase, kills any saved approval and ends the recovery row, in the caller's transaction.
    function end(status, reason, message) {
      const at = now();
      if (!Number.isSafeInteger(at)) refuse('the server clock is unreadable');
      const iso = new Date(at).toISOString();
      ops.transition(operationId, status, 'cancelled', { data: { reason } });
      withdraw.run(iso, operationId);
      finishRecovery.run(iso, operationId);
      return { operation: ops.get(accountId, operationId), cancelled: true, message };
    }

    function cancelUnder(entries) {
      const { row, events, terms, state, rec } = read();
      if (row.status === 'cancelled') {
        // Only the record this function wrote: one of its reasons, the withdrawn approval and the ended recovery row.
        const { type, data } = events.at(-1) ?? {}, own = [CANCEL_REASON, PAYMENT_CANCEL_REASON].some((reason) => data === JSON.stringify({ reason }));
        if (type !== 'cancelled' || !own || !row.withdrawn_at || rec.state !== 'terminal') {
          throw new OperationError('recovery_held', 'this purchase is already cancelled, but not by this cancel, so its hold stays', { cause });
        }
        return { operation: ops.get(accountId, operationId), cancelled: true };
      }
      const { jobId } = terms.protocol, p = state.protocol;
      if (typeof jobId !== 'string' || !jobId) refuse('the job id of this purchase is unknown');
      if (entries.some((entry) => [jobId, operationId].some((id) => JSON.stringify(entry).includes(id)))) refuse('a wallet journal record exists for this purchase');
      if (row.status !== PREPARED.status || p.stage !== PREPARED.stage) refuse(`the purchase is at ${row.status}/${p.stage}, later than prepared`);
      const later = [...Object.keys(state).filter((key) => !PREPARED_STATE.has(key)), ...Object.keys(p).filter((key) => !PREPARED_PROTOCOL.has(key))];
      if (later.length > 0) refuse(`the purchase already holds ${later.join(', ')}`);
      if (!Array.isArray(p.attempts) || p.attempts.length > 0) refuse('the list of write attempts is missing or not empty');
      for (const [stmt, detail] of blockingRows) if (stmt.get(operationId)) refuse(detail);
      if (hasSignedRelayGrant(db, operationId)) refuse('a signed relay grant exists for this purchase');
      if (events.length !== 1 || events[0].type !== 'created') refuse('the saved history is not that of a prepared purchase');
      return end(row.status, CANCEL_REASON, `Cancelled ${operationId}. Nothing was signed, claimed, issued or sent.`);
    }

    let result;
    try {
      await journal.withWalletLock(agreementLock(operationId), async () => {
        if (cancelPayment && paymentIsOut(rawOp.get(operationId, accountId)?.status)) {
          await cancelPayment({ accountId, operationId, wallet, journal, read, end, refuse, done: (saved) => { result = saved; } });
          return;
        }
        const entries = await journal.entries().catch(() => refuse('the wallet journal is unreadable'));
        result = transaction(db, () => cancelUnder(entries));
      });
    } catch (error) {
      // Once the cancel is saved, a lock that is released badly doesn't change it.
      if (!result && String(error?.code).startsWith('journal-')) refuse('the wallet journal is unreadable or in use');
      if (!result) throw error;
    }
    held.delete(operationId);
    starts?.revoke?.(operationId);
    return result;
  };
}
