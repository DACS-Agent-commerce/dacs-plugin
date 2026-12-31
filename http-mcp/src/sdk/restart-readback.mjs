// After a restart: reads the purchases whose payment may be out back from the chain, and ends the restart hold of those that are
// paid and verified. The client compares and saves, through a purchase service without a protocol: nothing here can sign, send,
// free a wallet or say that a purchase is unpaid. Every outcome other than `verified` leaves the purchase as it was, held.
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { agreementRequestHash, createCoordinateStore, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '@kynesyslabs/dacs-client';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { createOperationStore, OperationError, purchaseLinkAccess, paymentReports } from '../operations.mjs';
import { sessionKeyChanged, startPlan } from '../portal/start-disposition.mjs';
import { walletLane } from '../portal/agreement-create-lane.mjs';
import { hasSignedRelayGrant, openDatabase, transaction } from '../store/database.mjs';
import { newId, sha256Hex } from '../util/ids.mjs';
import { PURPOSES } from '../wallet/challenges.mjs';
import { verifyDemosSignature } from '../wallet/demos-signature.mjs';
import { createHandoutMarks } from '../wallet/payment-handout-mark.mjs';
import { savedGrant } from '../wallet/relay-record.mjs';
import { createConfirmedCopyReader, createConfirmedHashReader } from '../wallet/signed-relay-admission.mjs';
import { createDemosChainReader, readNode } from './chain-reader.mjs';
import { createRecoveryRows, proveRestartPayment, recoverPurchaseSession, rowMissing, savedChainMatches } from './purchase-recovery.mjs';
import { pausedCancelText, recordedOrderEndedText } from './purchase-refusals.mjs';
import { createRestartPaymentCancel, FAILED_PAYMENT_REASON, failedPaymentText, PAYMENT_CANCEL_REASON, paymentIsOut, REPORTED_HASH_SQL } from './restart-payment-cancel.mjs';
import { unissuedPurchase } from './unissued-purchase.mjs';
import { deliveryOpen, paymentRefused, sellerReview } from './unsent-agreement.mjs';

// The restart reader and cancel share the holds of one server. Share its verifier, never a previous observation.
const cancelVerifiers = new WeakMap();
// Only this server's unfinished release may use a CREATE that is already active.
const savedCreates = new WeakMap();

/** For one start: how many purchases are read, the pause before each, and the time after which no further one is begun. */
export const RESTART_BOUNDS = Object.freeze({ purchases: 20, pauseMs: 1_000, totalMs: 60_000 });
/** Per-purchase limits for the page's read-only recheck after a restart: growing pause up to maxPauseMs, then one try per maxPauseMs. */
export const RECHECK_BOUNDS = Object.freeze({ limit: 8, basePauseMs: 2_000, maxPauseMs: 60_000 });
/** The event that says a delivery was started after a restart; a purchase gets it at most once. */
export const DELIVERY_STARTED = 'restart_delivery_started';
const FIRST_GAP = 15_000, MAX_GAP = 300_000;
const HOUR = 3_600_000, WEEK = 7 * 24 * HOUR;
const DRAIN_MS = 5_000;
const UNVERIFIED = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'], PAYMENT_OUT = [...UNVERIFIED, 'settled_verified'];
const COPIED = Object.entries({ operations: 'id', operation_events: 'operation_id', write_coordinates: 'operation_id' });

// Reconcile the saved gap on restart and after either the page or the timer has asked the seller.
function deliverySchedule(db, id, at, { answered = false, save = true } = {}) {
  const key = 'delivery/' + id, row = db.prepare(`SELECT o.state, o.updated_at, m.value, json_extract(c.observation, '$.observation.includedAt') AS includedAt
    FROM operations o JOIN write_coordinates c ON c.operation_id = o.id LEFT JOIN meta m ON m.key = ?
    WHERE o.id = ? AND o.status = 'settled_verified' AND c.verified_at IS NOT NULL`).get(key, id);
  if (!row) return;
  const prior = JSON.parse(row.value ?? 'null'), protocol = JSON.parse(row.state).protocol;
  const review = sellerReview(protocol), hourly = prior?.delay === HOUR;
  if (!review && !hourly) return prior;
  const included = row.includedAt ?? protocol?.transfer?.includedAt, firstAt = prior?.firstAt ?? at;
  const end = review ? (Number.isSafeInteger(included) && included >= 0 ? included : firstAt) + WEEK : undefined;
  const delay = review ? HOUR : FIRST_GAP, last = answered ? at : Date.parse(row.updated_at);
  const plan = { firstAt, delay, nextAt: Math.min(end ?? Infinity, Math.max(last + delay, !answered && hourly && review ? prior.nextAt : 0)), end };
  if (save && (answered || prior?.nextAt !== plan.nextAt || hourly !== review)) db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(plan));
  return plan;
}
// A PID may be reused. Only a renewable claim from this format can keep another reporter out.
const reportOwner = newId('report');
const REPORT_MS = 30_000, OWNS_REPORT = "key = ? AND json_extract(value, '$.owner') = ? AND json_extract(value, '$.attempt') = ? AND json_extract(value, '$.until') > :at";
let nextReport = 0;
function reportBusy(row, at, db, key) {
  const saved = JSON.parse(row?.value ?? 'null');
  if (saved?.owner && saved.until > at + REPORT_MS) db.prepare("UPDATE meta SET value = json_set(value, '$.until', ?) WHERE key = ? AND value = ?").run(at + REPORT_MS, key, row.value);
  return Boolean(saved?.owner && saved.until > at);
}
export async function withPaymentReport(db, now, operation, work, finish, stillAllowed) {
  const { id, status } = operation, parent = paymentReports.getStore();
  if (!PAYMENT_OUT.includes(status)) return work();
  // A restart delivery enters the page gate again under its existing claim.
  if (parent?.db === db && parent.id === id && parent.restart) {
    parent.check();
    // The session may have waited since the claim. Once asked, save the answer under that claim.
    if (parent.stillAllowed && !parent.stillAllowed()) throw new OperationError('writes_suspended', 'delivery is no longer available');
    return work();
  }
  const key = 'report/' + id, read = db.prepare('SELECT value FROM meta WHERE key = ?');
  const attempt = ++nextReport;
  const encode = until => JSON.stringify({ owner: reportOwner, attempt, until });
  const taken = transaction(db, () => {
    const at = now();
    if (reportBusy(read.get(key), at, db, key) || (status === 'settled_verified' && paymentRefused(operation.state.protocol))) return false;
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, encode(at + REPORT_MS));
    return true;
  });
  if (!taken) return { operation, verification: { outcome: 'readback_only' } };

  function check() {
    if (!db.prepare('SELECT 1 FROM meta WHERE ' + OWNS_REPORT).get({ at: now() }, key, reportOwner, attempt)) throw new OperationError('invalid_state', 'payment report ownership changed');
  }
  const timer = setInterval(() => {
    try {
      if (!db.prepare("UPDATE meta SET value = json_set(value, '$.until', :at + ?) WHERE " + OWNS_REPORT).run({ at: now() }, REPORT_MS, key, reportOwner, attempt).changes) clearInterval(timer);
    } catch { /* A busy store can be retried only within the saved deadline. */ }
  }, REPORT_MS / 3);
  timer.unref?.();
  try { return await paymentReports.run({ db, id, restart: Boolean(finish), check, stillAllowed }, work); }
  finally {
    clearInterval(timer);
    transaction(db, () => {
      const at = now();
      if (db.prepare('DELETE FROM meta WHERE ' + OWNS_REPORT).run({ at }, key, reportOwner, attempt).changes) {
        deliverySchedule(db, id, at, { answered: true });
        finish?.();
      }
    });
  }
}

// The purchase alone, in memory: what the client decides there reaches no other row.
function copyOf(db, id) {
  const copy = openDatabase(':memory:');
  copy.exec('PRAGMA foreign_keys = OFF');
  for (const [table, key] of COPIED) for (const row of db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(id)) {
    copy.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  }
  return copy;
}

// The cancel and the background check are built separately. Only the same server's journal, holds and
// database can use its restart source. The client runs the payment readback on a copy under the real lane lock.
const failureSources = new WeakMap();

// In-memory copy of the wallet journal for the client's readback.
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
 * `due()` lists the held purchases whose payment was handed out, the last changed first. `check(purchase, signal)` reads one back.
 * `retryPaid(signal, limit)` revisits open deliveries on their saved schedule. `close()` closes the pass's source,
 * `shutdown()` also retires the server's failure reader, and `drain()` waits a
 * bounded time for the started deliveries. `parts` is the composition's `restartParts`, `held` the holds of this process.
 * `linkCurrent(id)`, whether the wallet still has the link of the purchase, is asked where a click resumes a purchase or ends its
 * pause, and before records of an Agreement are written. A proven payment is saved under a new link too; the recovery gate then
 * decides about its delivery. `stopsMet()` counts the stops that this check met by `stopped`.
 */
export function createRestartCheck({ parts: { chain, openSource, verifyDealOver, openCreateSource, createPurchaseWalletBridge, readCreateSession, recovery, noteChainProof, mayDeliverRelinked }, db, ops, coordinates, journal, held, deliver, now, paused, stopped, deliveryStopped = () => false, linkCurrent = () => true, busy = () => false, logger }) {
  if (typeof paused !== 'function' || typeof stopped !== 'function') throw new TypeError('createRestartCheck requires paused and stopped functions');
  const rows = createRecoveryRows({ db, now });
  const paymentOut = db.prepare(`SELECT o.id AS operationId, o.account_id AS accountId, json_extract(o.terms, '$.buyer.wallet') AS wallet
    FROM operations o JOIN write_coordinates c ON c.operation_id = o.id WHERE o.kind = 'purchase' AND o.status IN (${PAYMENT_OUT.map(() => '?')})
    ORDER BY c.verified_at IS NOT NULL, o.updated_at DESC, o.id`);
  const claimedCreate = db.prepare("SELECT * FROM agreement_create_deliveries WHERE operation_id = ? AND state = 'claimed'");
  const savedPause = db.prepare('SELECT route FROM stop_suspensions WHERE operation_id = ? LIMIT 1');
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
  const interrupted = new Set();
  let stops = 0;
  const stopMet = (operationId) => { const met = stopped(operationId); if (met) { stops += 1; if (held.has(operationId)) interrupted.add(operationId); } return met; };
  const inFlight = new Map(), activeDeliveries = new Map(), recheckState = new Map();
  if (!savedCreates.has(held)) savedCreates.set(held, new Map());
  const pendingReleases = savedCreates.get(held);
  let source = null;
  const cancelReads = new Set();
  const openingReaders = new WeakMap(), closedOpenings = new WeakMap(), closingSources = new Set();
  cancelVerifiers.set(held, { chain, observeChain: signal => observeChain(signal, true), cancelReads });

  function closeOpening(opening) {
    if (!closedOpenings.has(opening)) {
      const closing = opening.then(opened => opened?.close()).catch(() => {});
      closedOpenings.set(opening, closing);
      closingSources.add(closing);
      closing.finally(() => closingSources.delete(closing));
    }
    return closedOpenings.get(opening);
  }

  function readersOf(opening) {
    let set = openingReaders.get(opening);
    if (!set) { set = new Set(); openingReaders.set(opening, set); }
    return set;
  }

  // Forgets a refused opening so the next purchase opens again.
  function getSource() {
    if (!source) {
      const opening = Promise.resolve().then(openSource);
      source = opening;
      opening.catch(() => { if (source === opening) source = null; });
    }
    return source;
  }

  // Null when the node behind this server proves now that it is on the server's chain, else the outcome of the check. A proof that a
  // stop ended is answered as the stop and says nothing about the network.
  async function chainRefusal(operationId, signal) {
    const proven = await observeChain(signal).catch(() => false);
    if (stopMet(operationId)) return 'readback_only';
    noteChainProof?.(operationId, proven);
    return proven ? null : 'chain_unproven';
  }

  async function observeChain(signal, cancelling = false) {
    const opening = getSource();
    const readers = readersOf(opening), reader = {};
    readers.add(reader);
    // Let a later cancel open its own source when this opening outlasts its caller, and close it only once the last reader leaves.
    const leave = (abandon = false) => {
      readers.delete(reader);
      if (abandon && source === opening && !inFlight.size) source = null;
      if (source !== opening && readers.size === 0) closeOpening(opening);
    };
    const onAbort = () => leave(cancelling);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      let opened;
      try {
        opened = await opening;
        signal?.throwIfAborted();
      } finally { signal?.removeEventListener('abort', onAbort); }
      if (typeof opened?.observeBinding !== 'function') return false;
      const proven = await opened.observeBinding({ signal });
      return opened.pins?.network === chain.network && opened.pins?.chainIdentity === chain.pinnedIdentity
        && proven?.network === chain.network && proven?.chainIdentity === chain.pinnedIdentity;
    } finally {
      leave(false);
    }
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

  // Older servers reserved up to ten minutes, even for an interrupted short retry.
  const cap = now() + MAX_GAP;
  db.prepare(`UPDATE meta SET value = json_set(value, '$.nextAt', ?) WHERE key GLOB 'delivery/*'
    AND json_extract(value, '$.delay') IS NOT ? AND json_extract(value, '$.nextAt') > ?`).run(cap, HOUR, cap);
  const pending = db.prepare(`SELECT o.id AS operationId, o.account_id AS accountId, json_extract(o.terms, '$.buyer.wallet') AS wallet
    FROM operations o INDEXED BY operations_pending_delivery JOIN write_coordinates c ON c.operation_id = o.id LEFT JOIN meta m ON m.key = 'delivery/' || o.id
    WHERE o.kind = 'purchase' AND o.status = 'settled_verified' AND c.verified_at IS NOT NULL AND o.id > ?
      AND o.updated_at <= ? AND COALESCE(json_extract(m.value, '$.nextAt'), 0) <= ?
      AND COALESCE(json_extract(m.value, '$.end') > ?, 1)
      AND json_extract(o.state, '$.protocol.delivery') IS NULL ORDER BY o.id LIMIT ?`);
  const savedSchedule = db.prepare('SELECT value FROM meta WHERE key = ?'), schedule = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
  const finish = db.prepare('UPDATE meta SET value = ? WHERE key = ? AND value = ?');
  // Only the delivery of a verified payment may pass a saved stop. Keep the row for every
  // other effect. Use the same decision for the page, the retry scan and the locked claim.
  function canDeliver({ operationId, accountId }, retry = false) {
    const operation = ops.get(accountId, operationId), p = operation?.state?.protocol;
    if (!p || !deliveryOpen(operation) || p.delivery || paymentRefused(p)) return false;
    const payment = coordinates.get(operationId);
    if (!payment?.verifiedAt || !payment.reportedTxHash || purchaseLinkAccess(operation, now) === null || deliveryStopped()) return false;
    if ((retry || savedPause.get(operationId)) && !linkCurrent(operationId))
      return mayDeliverRelinked?.({ operationId, accountId, wallet: operation.terms.buyer.wallet }) === true;
    return !held.has(operationId) || isHeld(operationId);
  }
  const scheduleAllows = (id, prior) => !(prior?.end <= now() || (prior?.delay === HOUR && isNodeChanged(id)));
  const deliveryResuming = target => canDeliver(target, true) && scheduleAllows(target.operationId, deliverySchedule(db, target.operationId, now(), { save: false }));
  function eligible(target, retry) {
    const key = 'report/' + target.operationId;
    return canDeliver(target, retry) && !reportBusy(savedSchedule.get(key), now(), db, key);
  }
  // The callbacks that record a live stop run outside the write transaction. A saved
  // row alone would short-circuit paused(), so check the live stop independently.
  const deliveryBlocked = id => stopMet(id) || (!savedPause.get(id) && paused(id));
  let cursor = '';
  async function retryPaid(signal, limit) {
    const at = now(), batch = pending.all(cursor, new Date(at - FIRST_GAP).toISOString(), at, at, limit);
    for (const target of batch) {
      if (signal.aborted) break;
      const id = cursor = target.operationId;
      if (busy(id) || activeDeliveries.has(id) || inFlight.has(id)
        || deliveryBlocked(id) || !eligible(target, true)) continue;
      if (held.has(id) && isHeld(id)) await check(target, signal, { retry: true });
      else continueDelivery(target, { retry: true, keepHeld: held.has(id) });
    }
    if (batch.length < limit) cursor = '';
  }

  // Claim under the same write lock as release. A crash leaves a bounded wait, a normal answer starts the gap on completion.
  function release(target, { keepHeld, retry, verifiedAt, startupPause }, pausedNow) {
    const { operationId, accountId } = target;
    const { state, revision } = rows.get(operationId);
    if (!['recovered', 'active'].includes(state) && !(state === 'recovering' && keepHeld && deliversHeld(operationId))) return null;
    if (!keepHeld && state === 'recovered') rows.advance(operationId, 'active', revision);
    if (pausedNow || (retry && busy(operationId)) || !eligible(target, retry)) return false;
    const key = 'delivery/' + operationId, prior = deliverySchedule(db, operationId, now());
    if (!scheduleAllows(operationId, prior)) return false;
    if (!retry) {
      // Only startup can finish its own paused proof inline. The timer takes page pauses and interrupted releases.
      if (!verifiedAt && savedPause.get(operationId) && (!startupPause || !linkCurrent(operationId)
        || (!keepHeld && interrupted.has(operationId)))) return false;
      if (prior || ops.history(operationId).some(({ type }) => type === DELIVERY_STARTED) || (verifiedAt && !keepHeld && linkCurrent(operationId))) return false;
      ops.record(operationId, DELIVERY_STARTED, {});
    } else if (prior?.nextAt > now() || Date.parse(ops.get(accountId, operationId).updatedAt) + FIRST_GAP > now()) return false;
    const firstAt = prior?.firstAt ?? now(), end = prior?.end;
    const delay = end ? HOUR : retry ? Math.min(MAX_GAP, 2 * (prior?.delay ?? FIRST_GAP)) : FIRST_GAP;
    const claim = JSON.stringify({ firstAt, delay, nextAt: end ? Math.min(end, now() + HOUR) : now() + MAX_GAP, end });
    schedule.run(key, claim);
    return { finish: () => !end && finish.run(JSON.stringify({ firstAt, delay, nextAt: now() + delay }), key, claim) };
  }

  function check(purchase, signal, options) {
    const running = inFlight.get(purchase.operationId);
    if (running) return running;
    const work = runCheck(purchase, signal, options).finally(() => { if (inFlight.get(purchase.operationId) === work) inFlight.delete(purchase.operationId); });
    inFlight.set(purchase.operationId, work);
    return work;
  }

  async function runCheck({ operationId, accountId, wallet }, signal, { resume = false, retry = false } = {}) {
    const bindingChanged = held.get(operationId) === 'recovery_binding_changed';
    if (bindingChanged && !sameChainBinding(operationId)) return 'binding_changed';
    const startupPause = ['startup', 'restart-readback'].includes(savedPause.get(operationId)?.route);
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
    if (stopMet(operationId)) return 'readback_only';
    if (bindingChanged) {
      const refusal = await chainRefusal(operationId, signal);
      if (refusal) return refusal;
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
    if (signal.aborted) return 'stopped';
    return continueDelivery({ operationId, accountId }, { keepHeld: bindingChanged, retry, verifiedAt, startupPause });
  }

  function continueDelivery(target, options) {
    const { operationId, accountId } = target, pausedNow = deliveryBlocked(operationId);
    const start = transaction(db, () => release(target, options, pausedNow));
    if (start === null) return 'hold_changed';
    interrupted.delete(operationId);
    if (!options.keepHeld) held.delete(operationId);
    recheckState.delete(operationId);
    if (start) {
      const delivery = withPaymentReport(db, now, ops.get(accountId, operationId),
        () => deliver({ operationId, accountId }), start.finish, () => canDeliver(target, true))
        .finally(() => { if (activeDeliveries.get(operationId) === delivery) activeDeliveries.delete(operationId); });
      activeDeliveries.set(operationId, delivery);
      delivery.catch(error => logger?.warn('purchase_delivery_recheck_failed', { operationId, cause: error?.code ?? 'unknown' }));
    }
    return 'verified';
  }

  const isHeld = (operationId) => held.get(operationId) === 'recovery_readback_only' || isNodeChanged(operationId);
  // Explicit resume skips a saved pause, never a live stop file.
  const blockedByStop = (operationId, resume = false) => (resume ? stopMet(operationId) : (paused(operationId) || stopMet(operationId)));

  // The journal can already be finished when this process starts. Only an explicit click
  // on the same pending revision may use that receipt to recover the hosted session. An Agreement that an earlier click saved is
  // checked again and not saved again. Under a saved pause the click only finishes the readback, and the purchase stays held.
  async function runCreateCheck(target, signal, options = {}) {
    const { operationId: id, accountId, wallet } = target;
    const operation = ops.get(accountId, id), p = operation?.state?.protocol, anchored = p?.stage === 'agreement-anchored';
    const canResume = options.resume === true && readCreateSession && recovery && held.get(id) === 'recovery_readback_only' && !savedPause.get(id)
      && operation?.status === 'agreement_pending' && (anchored || p?.stage === 'agreement-signing') && p.walletAnchorClaimed === true;
    if (!canResume) return readCreate(target, signal, options);
    const row = claimedCreate.get(id), rec = rows.get(id), events = ops.history(id);
    const pending = pendingReleases.get(id);
    const finishing = anchored && rec?.state === 'active' && pending?.revision === p.revision && isDeepStrictEqual(pending?.row, rec);
    const current = () => !signal.aborted && !savedPause.get(id)
      && held.get(id) === 'recovery_readback_only' && linkCurrent(id) && sameChainBinding(id)
      && isDeepStrictEqual(rec, rows.get(id)) && isDeepStrictEqual(operation, ops.get(accountId, id))
      && isDeepStrictEqual(row, claimedCreate.get(id)) && isDeepStrictEqual(events, ops.history(id))
      && ops.findByJobId(operation.terms.protocol.jobId)?.id === id && !coordinates.get(id)
      && !db.prepare('SELECT 1 FROM purchase_wallet_reports WHERE operation_id=?').get(id)
      && approvalAgrees(db, id, accountId, wallet, operation);
    try {
      if (blockedByStop(id) || !current() || !row || row.terms_hash !== operation.termsHash || (!finishing && rec?.state !== 'recovered')
        || !Number.isSafeInteger(rec.revision) || !Number.isSafeInteger(p.revision) || p.revision !== target.revision
        || events.some(({ type, data }) => PAYMENT_EVENTS.has(type) || type === 'protocol_wallet_anchor_read_back'
          || (type === 'protocol_commitment' && data?.outcome === 'verified'))
        || events.some(({ type, data }) => type === 'protocol_agreement' && data?.outcome === 'anchored') !== anchored
        || Boolean(p.agreement) !== anchored || commitmentAsked(p)
        || p.walletAnchorReceipt || p.walletAnchorFailure || p.commitment || p.nativePaymentLaneIssued
        || p.sellerSuspension || p.notSaved || !p.sessionBegin?.claim || !p.sessionDelegation?.signature
        || startPlan(p, { sessionGone: sessionKeyChanged(p) }).kind !== 'signed') return 'readback_only';
      const { protocol: { jobId }, seller, buyer } = operation.terms;
      const intent = p.walletAnchor, scope = p.sessionBegin.scope;
      const claims = events.filter(e => e.type === 'protocol_wallet_anchor_claimed'), claim = claims[0]?.data;
      if (claims.length !== 1 || !claim?.planId || claim.requestHash !== row.request_hash || claim.agreementHash !== intent?.receiptContentHash
        || claim.logicalAddress !== intent.logicalAddress || jobId !== scope.jobId || scope.seller !== seller.claim
        || buyer.accountId !== accountId || scope.buyer !== intent.writer || intent.jobId !== jobId
        || claim.agreementHash !== p.planned.plan.agreementHash
        || p.planned.agreementMessage !== 'dacs-payee-bound-agreement:v1:' + claim.agreementHash
        || !verifyDemosSignature({ address: wallet, message: p.planned.agreementMessage, signature: p.signatures.agreement })) return 'readback_only';

      let verified;
      const outcome = await readCreate(target, signal, options, record => { verified = record; });
      if (outcome !== 'verified') return outcome;
      const delivery = recovery.readRetainedPurchase(id)?.delivery;
      if (!delivery?.lane || blockedByStop(id) || !current()) return 'readback_only';
      const key = 'sr2/wallet/' + delivery.lane, planKey = 'sr2/adapter/' + claim.planId;
      const lane = await journal.get(key), plan = await journal.get(planKey), receipt = lane?.anchorReceipt;
      if (!isDeepStrictEqual(verified, lane) || lane?.stage !== 'broadcast-accepted' || lane.observation !== 'native-read-visible'
        || receipt?.state !== 'finalized' || receipt.observationDisposition !== 'established'
        || receipt.transactionRef?.value !== lane.hash || receipt.nativeAddress !== claim.nativeAddress
        || receipt.logicalAddress !== intent.logicalAddress || receipt.contentHash !== claim.agreementHash || receipt.writer !== intent.writer
        || lane.nonce !== claim.nonce || lane.hash !== lane.signedTransaction?.hash || plan?.stage !== 'verified'
        || plan.transactionHash !== lane.hash || plan.planId !== claim.planId || plan.hash !== claim.agreementHash
        || !isDeepStrictEqual(plan.authorizedTransaction, lane.signedTransaction)
        || !isDeepStrictEqual(plan.artifact, intent.artifact)
        || (anchored && !(p.agreement.hash === claim.agreementHash && isDeepStrictEqual(p.agreement.anchorReceipt, receipt)
          && isDeepStrictEqual(p.agreement.artifact, intent.artifact)))) return 'readback_only';
      const confirmed = () => {
        const grant = savedGrant(db, id, 'create');
        return grant?.lane_stage === 'signed' && grant.issuer === 'claim' && grant.approved_hash === row.request_hash
          && grant.account_id === accountId && grant.wallet.toLowerCase() === wallet.toLowerCase()
          && grant.confirmed_hash === lane.hash && grant.confirmed_canonical_hash === sha256Hex(canonicalize(lane.signedTransaction));
      };
      if (!confirmed()) return 'readback_only';
      const result = await readCreateSession(operation, receipt, signal);
      if (!result || signal.aborted) return 'readback_only';
      const save = exact => {
        if (!current() || !confirmed() || !result.current()) throw new OperationError('recovery_conflict', 'purchase changed');
        if (!anchored) saveAgreement(ops, operation, exact, lane.signedTransaction, now);
        const saved = ops.get(accountId, id);
        if (!isDeepStrictEqual(saved?.state?.protocol?.agreement?.anchorReceipt, exact)
          || !recovery.unpaid({ accountId, operationId: id })) throw new OperationError('recovery_conflict', 'order not saved');
      };
      const finish = () => {
        const active = rows.get(id);
        if (held.get(id) !== 'recovery_readback_only' || active?.state !== 'active' || active.revision !== rec.revision + (finishing ? 0 : 1)
          || !isDeepStrictEqual(pendingReleases.get(id)?.row, active) || signal.aborted || blockedByStop(id) || savedPause.get(id) || !linkCurrent(id)) return 'readback_only';
        held.delete(id);
        pendingReleases.delete(id);
        return 'verified';
      };
      const native = nativeWalletLaneKey(operation.terms.domain, wallet);
      const outcomeUnderLock = await journal.withWalletLock(agreementLock(id), () => journal.withWalletLock(native, () => journal.withWalletLock(key, async () => {
        if (!isDeepStrictEqual(plan, await journal.get(planKey))) return 'readback_only';
        const saved = await recoverPurchaseSession({ operationId: id, descriptor: recovery, journal, db, now,
          resume: { receipt, lane, paused: () => blockedByStop(id), revision: rec.revision, requestHash: row.request_hash, save,
            savedRow: finishing ? pending.row : undefined } });
        if (saved?.state !== 'active') return 'readback_only';
        if (finishing) return finish();
        pendingReleases.set(id, { row: saved.row, revision: anchored ? p.revision : p.revision + 1 });
        return 'saved';
      })));
      // On the first save a stop can still arrive as the wallet locks are released.
      return outcomeUnderLock === 'saved' ? finish() : outcomeUnderLock;
    } catch { return 'readback_only'; }
  }

  // Read-only check of a claimed Agreement CREATE after a restart: reads it back on a copy once, then writes the records that the
  // read changed into the real journal, under its locks and only if the real ones are unchanged. The lane record is written last:
  // while it is unfinished the next check reads again and finishes the others. A journal error leaves the purchase held.
  async function readCreate({ operationId, accountId, wallet }, signal, { resume = false } = {}, onVerified) {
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
      const refusal = await chainRefusal(operationId, signal);
      if (refusal) return refusal;
    }
    if (walletRecord.stage === 'broadcast-accepted' && walletRecord.observation === 'native-read-visible') {
      if (walletRecord.anchorReceipt) { onVerified?.(walletRecord); return 'verified'; }
      if (resume) return 'readback_only';
    }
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
      if (onVerified) onVerified(await copy.get(walletKey));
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
      const refusal = await chainRefusal(operationId, signal);
      if (refusal) return { outcome: refusal, retryAfterMs: null };
      if (!inFlight.has(operationId) && !activeDeliveries.has(operationId)) return null;
    }
  }

  // Read-only page recheck for a held purchase whose payment or Agreement CREATE may be out: bounded per purchase with a growing pause.
  // A CREATE without a matching signed copy answers `nothingToRead`: the try does not count, and the page gets the refusal of the hold.
  async function recheck(operation, options = {}) {
    const answer = operation ? await recheckHeld(operation, options) : null;
    // The work may have run without this click, or longer than the link it came with. Such a click ends no pause.
    if (options.resume && answer?.outcome === 'verified') {
      try { if (linkCurrent(operation.id)) return answer; } catch { /* Without a current link the pause stays. */ }
      return { outcome: 'link_changed', retryAfterMs: null };
    }
    return answer;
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
    const target = { operationId: operation.id, accountId: operation.accountId, wallet: operation.terms.buyer.wallet, revision: operation.state?.protocol?.revision };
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

  if (openCreateSource) failureSources.set(held, async (store, original, entries, terms) => {
    if (store !== db || original !== journal || terms.network !== chain.network || terms.domain.chainIdentity !== chain.pinnedIdentity) return null;
    return openCreateSource(memoryJournal(entries));
  });

  async function close() {
    if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    if (inFlight.size > 0) return;
    const current = source;
    source = null;
    for (const read of cancelReads) read.abort();
    if (current) closeOpening(current);
    if (closingSources.size > 0) {
      let timer;
      try {
        await Promise.race([
          Promise.allSettled([...closingSources]),
          new Promise(resolve => { timer = setTimeout(resolve, DRAIN_MS); timer.unref?.(); }),
        ]);
      } finally { clearTimeout(timer); }
    }
  }

  return { check, recheck, isHeld, deliversHeld, stopsMet: () => stops, due: () => paymentOut.all(...PAYMENT_OUT).filter(({ operationId }) => isHeld(operationId)),
    retryPaid, canDeliver, deliveryResuming, deliveryStarted: id => Boolean(savedSchedule.get('delivery/' + id)), delivering: id => activeDeliveries.get(id), close, shutdown: () => { failureSources.delete(held); cancelVerifiers.delete(held); return close(); },
    drain: () => Promise.race([Promise.allSettled(activeDeliveries.values()), sleep(DRAIN_MS, undefined, { ref: false })]) };
}

/**
 * Runs `check` over `due()` within `bounds`, in the background, waiting while `stopped()` is true. Returns `stop()`. Only a stop that
 * this server sees, by `stopped()` or `stopsMet()`, begins another pass over what is still due. A purchase that is not verified for
 * any other reason is passed over, and the next one is read.
 */
export function startRestartReadback({ due, check, close, drain, retryPaid, logger, now, stopped = () => false, stopsMet = () => 0, bounds = RESTART_BOUNDS, pause = (ms, signal) => sleep(ms, undefined, { signal, ref: false }) }) {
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
    .catch((error) => logger.warn('purchase_restart_readback_close_failed', { cause: error?.code ?? 'unknown' }))
    .then(async () => {
      while (retryPaid && !signal.aborted) {
        await pause(bounds.pauseMs, signal).catch(() => {});
        if (!signal.aborted) await retryPaid(signal, bounds.purchases).catch(error => logger.warn('purchase_delivery_recheck_failed', { cause: error?.code ?? 'unknown' }));
      }
    });
  return () => { control.abort(); return running.then(drain); };
}

// The state `prepare` saves and nothing later: one status, one stage, these members and the one event.
const PREPARED = Object.freeze({ status: 'agreement_pending', stage: 'identity' });
const PREPARED_STATE = new Set(['preparedVerification', 'protocol', 'sellerDisplayName']);
const PREPARED_PROTOCOL = new Set(['stage', 'listing', 'attempts', 'anchorWrite']);
// Whether a commitment command of this purchase is on record. Its outcome may be unknown, so such a purchase stays held.
const commitmentAsked = p => Boolean(p.sellerRequests?.[DACS_SELLER_HTTP_PATHS.commitments])
  || Object.values(p.delegatedCommandHandoffs ?? {}).some(entry => entry?.route === DACS_SELLER_HTTP_PATHS.commitments);
// Save only the authenticated Agreement. Payment needs the seller receipt, which only the seller's own commitment answer carries, so
// the client asks for that answer in its next step. A commitment read from the chain here would leave the purchase without it.
function saveAgreement(ops, operation, anchorReceipt, signedProjection, now) {
  const { id, status, terms, state: { protocol: p } } = operation;
  const { artifact, receiptContentHash: hash, logicalAddress } = p.walletAnchor;
  const payout = artifact.terms.payoutBindings[0];
  const agreement = { artifact, hash, anchorReceipt, signedProjection,
    ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: hash },
    terms: { jobId: artifact.jobId, listing: artifact.listingRef, buyer: anchorReceipt.writer, seller: terms.seller.claim,
      payee: payout.payeeAddress, paymentPhaseIndex: payout.phaseIndex, rail: payout.railId,
      price: { ...artifact.terms.price, amountOs: terms.price.amountOs }, deadline: artifact.terms.deadline } };
  const at = new Date(now()).toISOString(), step = 'agreement', outcome = 'anchored', stage = 'agreement-anchored';
  const protocol = { ...p, agreement, stage, revision: p.revision + 1, progressGeneration: (p.progressGeneration ?? p.revision) + 1,
    attempts: [...p.attempts.slice(-9), { at, step, outcome }] };
  ops.transition(id, status, status, { state: { protocol }, event: 'protocol_' + step, data: { stage, outcome } });
}

export const CANCEL_REASON = 'cancelled after restart; saved state proved nothing was signed, claimed, issued or sent';
export const RECORDED_ORDER_CANCEL_REASON = 'cancelled after restart; the order was recorded, and saved state proved nothing was paid or handed out';
const RECORDED_ORDER_STATUSES = new Set(['awaiting_approval', 'approved']);
const PAYMENT_EVENTS = new Set(['payment_handoff', 'payment_handout_ungranted', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_close_checked', 'protocol_native_wallet_guard_issued']);
const FINISHED_CREATE_EB_STATES = new Set(['signed', 'confirm-started', 'confirm-acknowledged', 'dispatch-started', 'dispatch-acknowledged']);
const RESOLVED_NATIVE_STAGES = new Set(['observed', 'failed']);
const HEX_64 = /^[0-9a-f]{64}$/;
const WALLET_ADDRESS = /^0x[0-9a-f]{64}$/;
const DECIMAL_NONCE = /^[1-9][0-9]*$/;
const CLAIMS_VERSION = 'dacs-chatgpt-plugin/native-transfer-claims/v1';
const CANCELLED_VERSION = 'dacs-chatgpt-plugin/cancelled-native-payments/v2';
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
const text = (value) => typeof value === 'string' && value.length > 0;
const wholeNonce = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
// The client's own journal lock of one purchase's Agreement submission.
const agreementLock = (operationId) => `plugin/agreement/${operationId}`;
const safeJson = (value) => { try { return JSON.stringify(value); } catch { return null; } };
const canonicalSafe = (value) => { try { return canonicalize(value); } catch { return null; } };

const validIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

// The client consumes the challenge, saves approval and moves to approved in one transaction.
function approvalAgrees(db, operationId, accountId, wallet, row) {
  const approval = db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(operationId);
  if (row.status !== 'approved') return !approval;
  if (!approval?.id || approval.terms_hash !== row.terms_hash || approval.signer_address !== wallet
    || !validIso(approval.approved_at)) return false;
  const challenge = db.prepare('SELECT * FROM challenges WHERE id = ?').get(approval.challenge_id);
  if (challenge?.purpose !== PURPOSES.APPROVE_PURCHASE || challenge.account_id !== accountId
    || !validIso(challenge.consumed_at) || challenge.consumed_by !== operationId) return false;
  let binding;
  try { binding = JSON.parse(challenge.binding); } catch { return false; }
  return plainObject(binding) && binding.operation === operationId && binding.address === wallet && binding.account === accountId
    && Object.hasOwn(binding, 'terms-hash') && binding['terms-hash'] === row.terms_hash
    && verifyDemosSignature({ address: wallet, message: challenge.message, signature: approval.signature });
}

function parseCreateOrderFacts({ operationId, accountId, wallet, row, terms, state, events, deliveryRow }) {
  if (!RECORDED_ORDER_STATUSES.has(row.status) || !WALLET_ADDRESS.test(wallet)) return null;
  const { jobId } = terms.protocol, { network } = terms, chainIdentity = terms.domain?.chainIdentity, payee = terms.seller?.payee, amountOs = terms.price?.amountOs;
  if (!text(jobId) || !text(network) || !HEX_64.test(chainIdentity ?? '') || !text(payee) || !text(String(amountOs ?? ''))) return null;
  const p = state.protocol;
  if (p.stage !== 'seller-committed' || p.nativePaymentLaneIssued || !plainObject(p.agreement?.anchorReceipt)) return null;
  if (events.some(({ type }) => PAYMENT_EVENTS.has(type))) return null;
  const receipt = p.agreement.anchorReceipt, writer = `did:demos:agent:${wallet.slice(2)}`;
  const createHash = receipt.transactionRef?.value, logicalAddress = receipt.logicalAddress;
  const createNonce = typeof receipt.nonce === 'string' && DECIMAL_NONCE.test(receipt.nonce) ? Number(receipt.nonce) : NaN;
  if (receipt.state !== 'finalized' || receipt.observationDisposition !== 'established' || receipt.writer !== writer
    || !text(logicalAddress) || !HEX_64.test(createHash ?? '') || !Number.isSafeInteger(createNonce) || createNonce < 1) return null;
  if (!deliveryRow || deliveryRow.state !== 'claimed' || deliveryRow.account_id !== accountId || deliveryRow.wallet !== wallet
    || deliveryRow.terms_hash !== row.terms_hash || deliveryRow.confirmed_hash !== createHash
    || !HEX_64.test(deliveryRow.confirmed_canonical_hash ?? '')) return null;
  let request;
  try { request = JSON.parse(Buffer.from(deliveryRow.request_bytes).toString('utf8')); } catch { return null; }
  if (!plainObject(request) || agreementRequestHash(request) !== deliveryRow.request_hash) return null;
  const reqContent = request.transaction?.content, reqOp = Array.isArray(reqContent?.data) ? reqContent.data[1] : null;
  if (request.artifactKind !== 'Agreement' || request.network !== network || request.jobId !== jobId || request.owner !== writer
    || request.logicalAddress !== logicalAddress || receipt.contentHash !== request.contentHash
    || !HEX_64.test(request.contentHash ?? '') || !HEX_64.test(request.envelopeHash ?? '')
    || !plainObject(reqContent) || reqContent.type !== 'storageProgram' || reqContent.from !== wallet || reqContent.chainIdentity !== chainIdentity
    || reqContent.nonce !== createNonce || !plainObject(reqOp) || reqOp.operation !== 'CREATE_STORAGE_PROGRAM'
    || reqOp.programName !== logicalToStorageProgramName(logicalAddress) || !text(reqOp.storageAddress)
    || receipt.nativeAddress !== reqOp.storageAddress || receipt.nativeAddress !== reqContent.to) return null;
  const reqDataCanon = canonicalSafe(reqOp.data);
  if (reqDataCanon === null) return null;
  return {
    operationId, jobId, wallet, network, chainIdentity, payee: payee.toLowerCase(), amountOs: String(amountOs),
    writer, logicalAddress, createHash, createNonce, contentHash: request.contentHash, envelopeHash: request.envelopeHash,
    confirmedCanonicalHash: deliveryRow.confirmed_canonical_hash,
    programName: reqOp.programName, storageAddress: reqOp.storageAddress, reqDataCanon,
    nativeLane: nativeWalletLaneKey({ network, chainIdentity }, wallet),
    createWalletKey: `sr2/wallet/${walletLane({ network, chainIdentity, address: wallet })}`,
    expectedTransferKey: `devnet/native-transfer/${createHash}`,
  };
}

function isOwnCreateTx(tx, order) {
  if (!plainObject(tx) || tx.hash !== order.createHash || !plainObject(tx.content)) return false;
  const c = tx.content, op = Array.isArray(c.data) && c.data.length === 2 && c.data[0] === 'storageProgram' ? c.data[1] : null;
  if (c.type !== 'storageProgram' || c.from !== order.wallet || c.nonce !== order.createNonce || (c.amount !== 0 && c.amount !== '0')) return false;
  if (c.network !== undefined && c.network !== order.network) return false;
  if (c.chainIdentity !== undefined && c.chainIdentity !== order.chainIdentity) return false;
  if (c.to !== order.storageAddress || !plainObject(op)) return false;
  if (op.operation !== 'CREATE_STORAGE_PROGRAM' || op.programName !== order.programName || op.storageAddress !== order.storageAddress) return false;
  if (op.metadata?.logicalAddress !== order.logicalAddress || op.metadata?.contentHash !== order.contentHash
    || op.metadata?.envelopeHash !== order.envelopeHash || op.metadata?.artifactKind !== 'Agreement') return false;
  if (canonicalSafe(op.data) !== order.reqDataCanon) return false;
  const contentJson = safeJson(c), signed = canonicalSafe(tx);
  return contentJson !== null && sha256Hex(contentJson) === order.createHash
    && signed !== null && sha256Hex(signed) === order.confirmedCanonicalHash;
}

function isOwnObservedCreate(key, value, order) {
  if (key !== order.nativeLane && key !== order.expectedTransferKey) return false;
  return plainObject(value) && value.stage === 'observed' && value.hash === order.createHash && value.nonce === order.createNonce
    && value.networkBinding?.network === order.network && value.networkBinding?.chainIdentity === order.chainIdentity
    && plainObject(value.receipt) && isOwnCreateTx(value.signedTransaction, order);
}

function isOwnSr2Wallet(key, value, order) {
  return key === order.createWalletKey && plainObject(value) && value.stage === 'broadcast-accepted'
    && value.hash === order.createHash && value.nonce === order.createNonce
    && value.approved?.logicalAddress === order.logicalAddress && value.approved?.contentHash === order.contentHash
    && value.approved?.envelopeHash === order.envelopeHash && plainObject(value.anchorReceipt)
    && value.anchorReceipt.logicalAddress === order.logicalAddress && value.anchorReceipt.transactionRef?.value === order.createHash
    && value.observation === 'native-read-visible' && isOwnCreateTx(value.signedTransaction, order);
}

function isOwnSr2Adapter(key, value, order) {
  return key.startsWith('sr2/adapter/') && plainObject(value) && value.stage === 'verified'
    && value.logicalAddress === order.logicalAddress && value.writer === order.writer && value.artifactKind === 'Agreement'
    && value.hash === order.contentHash && value.envelopeHash === order.envelopeHash
    && value.transactionHash === order.createHash && value.nonce === order.createNonce
    && (value.authorizedTransaction === undefined || isOwnCreateTx(value.authorizedTransaction, order));
}

function parseEbEntry(key, value, lane) {
  const prefix = `eb/${encodeURIComponent(lane)}/`;
  if (!key.startsWith(prefix)) return null;
  const parts = key.slice(prefix.length).split('/');
  if (parts.length !== 3) return null;
  const artifactHash = parts[0];
  let passId, state;
  try { [passId, state] = parts.slice(1).map(decodeURIComponent); } catch { return null; }
  if (!HEX_64.test(artifactHash) || !text(passId) || !text(state)) return null;
  if (key !== `${prefix}${artifactHash}/${encodeURIComponent(passId)}/${encodeURIComponent(state)}`) return null;
  if (!plainObject(value) || value.lane !== lane || value.artifactHash !== artifactHash || value.passId !== passId || value.state !== state) return null;
  return { artifactHash, passId, state, value };
}

function recordedOrderJournalProblem(entries, order) {
  if (!Array.isArray(entries)) return 'the wallet journal is unreadable';
  const namesOrder = (text_) => text_.includes(order.operationId) || text_.includes(order.jobId) || text_.includes(order.createHash);
  const namesAgreement = (text_) => namesOrder(text_) || text_.includes(order.logicalAddress);
  const ebPrefix = `eb/${encodeURIComponent(order.nativeLane)}/`;
  const ownCreateArtifacts = new Map();
  const ebEntries = [];
  let hasObservedTransfer = false, hasObservedWallet = false;

  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) return 'the wallet journal is unreadable';
    const [key, value] = entry;
    if (!text(key) || !plainObject(value)) return 'the wallet journal is unreadable';
    const serialized = safeJson(entry);
    if (serialized === null) return 'the wallet journal is unreadable';
    if (key.startsWith(ebPrefix)) {
      const parsed = parseEbEntry(key, value, order.nativeLane);
      if (!parsed) return 'the wallet journal is unreadable';
      ebEntries.push({ ...parsed, serialized });
      if (parsed.value.kind === 'create' && parsed.state === 'signed') {
        if (typeof parsed.value.bytes !== 'string') return 'the wallet journal is unreadable';
        let bytes, tx;
        try {
          bytes = Buffer.from(parsed.value.bytes, 'base64');
          tx = JSON.parse(bytes.toString('utf8'));
        } catch { return 'the wallet journal is unreadable'; }
        if (sha256Hex(bytes) !== parsed.artifactHash) return 'the wallet journal is unreadable';
        if (isOwnCreateTx(tx, order)) {
          if (!text(parsed.value.operationId)) return 'the wallet journal is unreadable';
          const prevOp = ownCreateArtifacts.get(parsed.artifactHash);
          if (prevOp && prevOp !== parsed.value.operationId) return 'the wallet journal holds conflicting records for this purchase';
          ownCreateArtifacts.set(parsed.artifactHash, parsed.value.operationId);
        } else if (namesAgreement(serialized)) {
          return 'a wallet journal record exists for this purchase that is not its finished order';
        }
      }
    }
  }

  const createEbStates = new Map();
  const safeNativeArtifacts = new Set();
  for (const { artifactHash, state, value, serialized } of ebEntries) {
    if (state === 'signed' && value.kind !== 'create' && value.kind !== 'native') {
      return 'the wallet journal is unreadable';
    }
    if (value.kind === 'native' && state === 'signed') {
      if (typeof value.bytes !== 'string') return 'the wallet journal is unreadable';
      let tx;
      try {
        const bytes = Buffer.from(value.bytes, 'base64');
        if (sha256Hex(bytes) !== artifactHash) return 'the wallet journal is unreadable';
        tx = JSON.parse(bytes.toString('utf8'));
      } catch { return 'the wallet journal is unreadable'; }
      const nonce = tx?.content?.nonce;
      if (!wholeNonce(nonce)) return 'the wallet journal is unreadable';
      if (nonce >= order.createNonce || namesOrder(serialized)) {
        return 'the wallet journal holds a signed transfer that may belong to this purchase';
      }
      safeNativeArtifacts.add(artifactHash);
    }
  }

  for (const { artifactHash, state, value, serialized } of ebEntries) {
    if (ownCreateArtifacts.has(artifactHash)) {
      if (value.kind !== 'create' || !FINISHED_CREATE_EB_STATES.has(state) || value.operationId !== ownCreateArtifacts.get(artifactHash)) {
        return 'the wallet journal holds an unfinished or unexpected record for this purchase';
      }
      let states = createEbStates.get(artifactHash);
      if (!states) { states = new Set(); createEbStates.set(artifactHash, states); }
      states.add(state);
    } else if ((value.kind === 'native' && !safeNativeArtifacts.has(artifactHash)) || namesAgreement(serialized)) {
      return 'a wallet journal record exists for this purchase that is not its finished order';
    }
  }

  if (createEbStates.size !== 1) {
    return createEbStates.size === 0
      ? 'the finished wallet journal record of this order is missing'
      : 'the wallet journal holds conflicting records for this purchase';
  }
  for (const states of createEbStates.values()) {
    if (!states.has('confirm-acknowledged') || !states.has('dispatch-acknowledged')) {
      return 'the wallet journal holds an unfinished order record for this purchase';
    }
  }

  for (const entry of entries) {
    const [key, value] = entry;
    const serialized = safeJson(entry);
    if (key.startsWith(ebPrefix)) continue;
    if (key.startsWith('devnet/transfer-claims/')) {
      if (key.includes(order.wallet) || namesOrder(serialized)) {
        if (value.transferClaims !== CLAIMS_VERSION || !Array.isArray(value.claims)
          || !value.claims.every((claim) => plainObject(claim) && wholeNonce(claim.nonce))) {
          return 'the wallet journal is unreadable';
        }
        if (value.claims.some((claim) => claim.nonce >= order.createNonce
          || namesOrder(safeJson(claim) ?? ''))) {
          return 'the wallet journal holds a claim that may belong to this purchase';
        }
      }
      continue;
    }
    if (key.startsWith('devnet/cancelled-payments/')) {
      if (key.includes(order.wallet) || namesOrder(serialized)) {
        if (value.cancelledPayments !== CANCELLED_VERSION || !Array.isArray(value.transfers)
          || !value.transfers.every((item) => plainObject(item) && wholeNonce(item.nonce))) {
          return 'the wallet journal is unreadable';
        }
        if (namesOrder(serialized)) return 'a wallet journal record exists for this purchase that is not its finished order';
      }
      continue;
    }
    if (isOwnObservedCreate(key, value, order)) {
      if (key === order.expectedTransferKey) hasObservedTransfer = true;
      if (key === order.nativeLane) hasObservedWallet = true;
      continue;
    }
    if (isOwnSr2Wallet(key, value, order) || isOwnSr2Adapter(key, value, order)) continue;
    if (key.startsWith('devnet/native-')) {
      const tx = value.signedTransaction, payer = tx?.content?.from;
      if (typeof payer !== 'string' || !WALLET_ADDRESS.test(payer)) return 'the wallet journal is unreadable';
      if (payer === order.wallet) {
        const nonce = tx?.content?.nonce;
        if (!wholeNonce(nonce)) return 'the wallet journal is unreadable';
        if (nonce >= order.createNonce || !RESOLVED_NATIVE_STAGES.has(value.stage) || namesOrder(serialized)) {
          return 'the wallet journal holds a signed transfer that may belong to this purchase';
        }
      }
      continue;
    }
    if ((key.startsWith('sr2/adapter/') || key.startsWith('sr2/wallet/')) && (key === order.createWalletKey || namesAgreement(serialized))) {
      return 'a wallet journal record exists for this purchase that is not its finished order';
    }
    if (namesOrder(serialized)) return 'a wallet journal record exists for this purchase that is not its finished order';
  }

  if (!hasObservedTransfer || !hasObservedWallet) return 'the finished wallet journal record of this order is missing';
  return null;
}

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
 * signing or its own failed execution is proven (restart-payment-cancel.mjs), also while the purchase carries its own pause, which stays saved. Without them it refuses,
 * as any purchase later than prepared. `readRestartProof(id)` (purchase-recovery.mjs) gives the refusal of a paused purchase its words;
 * without it that text says that nothing is known.
 */
export function createRestartCancel({ db, ops, accounts, held, starts, journalOf, currentBindingDigest, stopped, now, closePayment, payerNonce, readRestartProof = () => ({}), coordinates = null, deliveryOf = null, signedLaneOf = null }) {
  const cancelPayment = closePayment && payerNonce ? createRestartPaymentCancel({ db, ops, closePayment, payerNonce,
    openSource: (journal, entries, terms) => failureSources.get(held)?.(db, journal, entries, terms) }) : null;
  const pausedRow = db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ? LIMIT 1');
  const rawOp = db.prepare("SELECT id, status, terms, terms_hash, state, withdrawn_at FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'");
  const hashReported = db.prepare(`SELECT ${REPORTED_HASH_SQL} AS reported FROM operations o WHERE o.id = ?`);
  const otherHashReported = db.prepare(`SELECT 1 FROM purchase_wallet_reports r JOIN write_coordinates c ON c.operation_id = r.operation_id
    WHERE r.operation_id = ? AND r.tx_hash IS NOT NULL AND r.tx_hash IS NOT c.reported_tx_hash LIMIT 1`);
  const confirmedHashOf = createConfirmedHashReader({ db });
  const handoutMarks = createHandoutMarks({ db, now });
  const recoveryRow = db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?');
  const createRow = db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id = ?');
  const deliveryByOp = { get(operationId) {
    const row = createRow.get(operationId), grant = savedGrant(db, operationId, 'create');
    return row && grant?.lane_stage === 'signed' && grant.approved_hash === row.request_hash && grant.account_id === row.account_id
      && grant.wallet.toLowerCase() === row.wallet.toLowerCase() ? { ...row, confirmed_hash: grant.confirmed_hash, confirmed_canonical_hash: grant.confirmed_canonical_hash } : undefined;
  } };
  const blockingRows = BLOCKING_ROWS.map(([sql, detail]) => [db.prepare(`${sql} LIMIT 1`), detail]);
  const opEvents = db.prepare('SELECT type, data FROM operation_events WHERE operation_id = ? ORDER BY seq');
  const failedPayment = db.prepare("SELECT reported_tx_hash, observation, verified_at, nonce_fence FROM write_coordinates WHERE operation_id = ?");
  const withdraw = db.prepare('UPDATE operations SET withdrawn_at = COALESCE(withdrawn_at, ?) WHERE id = ?');
  const revokeRelay = db.prepare('DELETE FROM relay_capabilities WHERE operation_id = ?');
  const finishRecovery = db.prepare("UPDATE purchase_session_recovery SET state = 'terminal', revision = revision + 1, updated_at = ? WHERE operation_id = ? AND state <> 'terminal'");

  function readRecordedOrder({ accountId, operationId, wallet, row, events, terms, state }) {
    const delivery = deliveryOf?.(), signedLane = signedLaneOf?.();
    if (!coordinates || !delivery || !signedLane || !approvalAgrees(db, operationId, accountId, wallet, row)) return null;
    if (!unissuedPurchase({ db, coordinates, delivery, signedLane, accountId, operationId })) return null;
    return parseCreateOrderFacts({ accountId, operationId, wallet, row, terms, state, events, deliveryRow: deliveryByOp.get(operationId) });
  }

  // `exceptPause` asks whether only the saved pause is in the way, for a click that ends that pause.
  async function canCancelRecorded({ accountId, operationId, wallet, exceptPause = false }) {
    try {
      if (stopped() || held.get(operationId) !== 'recovery_readback_only' || (!exceptPause && pausedRow.get(operationId))) return false;
      const journal = journalOf?.();
      if (!journal || accounts.walletOwner(wallet) !== accountId) return false;
      const row = rawOp.get(operationId, accountId), rec = recoveryRow.get(operationId);
      if (!row || !rec || !RECORDED_ORDER_STATUSES.has(row.status) || rec.state !== 'recovered') return false;
      if (rec.account_id !== accountId || rec.wallet !== wallet || rec.binding_generation !== accounts.walletLinkGeneration(wallet)
        || rec.startup_binding_digest !== currentBindingDigest()) return false;
      const terms = JSON.parse(row.terms), state = JSON.parse(row.state), events = opEvents.all(operationId);
      if (!plainObject(terms) || !plainObject(state) || terms.buyer?.wallet !== wallet || !plainObject(terms.protocol) || !plainObject(state.protocol)) return false;
      const order = readRecordedOrder({ accountId, operationId, wallet, row, events, terms, state });
      if (!order) return false;
      const entries = await journal.entries();
      return recordedOrderJournalProblem(entries, order) === null;
    } catch { return false; }
  }

  const cancelHeld = async function cancelHeld({ accountId, operationId, wallet }) {
    if (stopped()) throw new OperationError('writes_stopped', 'writes are stopped, so this purchase was not cancelled');
    const cause = held.get(operationId);
    if (cause === 'recovery_row_missing') throw rowMissing();
    const refuse = (detail) => { throw new OperationError('recovery_held', `${detail}, so this purchase was not cancelled`, { cause }); };
    const changed = cause === 'recovery_binding_changed';
    const refuseBinding = () => {
      throw new OperationError('recovery_held', 'The saved payment and this node could not be verified on the same chain, so this purchase was not cancelled. Restore the earlier settings or use a node on the same chain.', { cause });
    };
    const refuseHold = () => refuse(`purchase hold (${cause ?? 'unknown'}) cannot be cancelled`);
    const refuseChanged = (status) => {
      if (!status) throw new OperationError('not_found', 'operation not found');
      const message = status === 'agreement_pending'
        ? "This purchase can't be cancelled because the server's node or its settings changed. Restore the earlier settings, restart the server and ask again. Do not pay again."
        : status === 'settled_verified'
          ? 'This purchase is already paid, so it was not cancelled. Do not pay again.'
          : status === 'broadcast_reported'
            ? 'A payment may already have been sent for this purchase, so it was not cancelled. Do not pay again.'
            : paymentIsOut(status)
              ? "This server cannot cancel this payment because the server's node or its settings changed, so this purchase was not cancelled. Restore the earlier settings, restart the server and ask again. Do not pay again."
              : ['awaiting_approval', 'approved'].includes(status)
                ? 'This purchase has moved past preparation and cannot be cancelled here, so this purchase was not cancelled. Restore the earlier settings and restart the server to check it. Do not pay again.'
                : "This purchase cannot be cancelled because the server's node or its settings changed. Restore the earlier settings and restart the server to check it. Do not pay again.";
      throw new OperationError('recovery_held', message, { cause });
    };
    if (!changed && cause !== 'recovery_readback_only') refuseHold();
    const repeat = rawOp.get(operationId, accountId)?.status === 'cancelled';
    let proof;

    // The purchase and its unchanged recovery row, as every cancel after a restart needs them.
    function read() {
      if (stopped()) throw new OperationError('writes_stopped', 'writes are stopped, so this purchase was not cancelled');
      const row = rawOp.get(operationId, accountId), events = opEvents.all(operationId);
      // The purchase's own pause stops what the server does by itself. The cancel of a handed-out payment rests on its own proof, while
      // the hold and then the closed grant block signing and sending, and a purchase that is cancelled already has nothing left to pause.
      if (!UNVERIFIED.includes(row?.status) && row?.status !== 'cancelled' && pausedRow.get(operationId)) throw new OperationError('writes_suspended', pausedCancelText(readRestartProof(operationId)));
      if (accounts.walletOwner(wallet) !== accountId) throw new OperationError('not_found', 'operation not found');
      if (!row) throw new OperationError('not_found', 'operation not found');
      if (!repeat && changed && !paymentIsOut(row.status)) refuseChanged(row.status);
      const proven = changed && !repeat && proof?.matches(row);
      if (!repeat && changed && !proven) refuseBinding();
      let terms, state;
      try { terms = JSON.parse(row.terms); state = JSON.parse(row.state); } catch { refuse('the saved purchase state is unreadable'); }
      if (!plainObject(terms) || !plainObject(state) || terms.buyer?.wallet !== wallet || !plainObject(terms.protocol) || !plainObject(state.protocol)) {
        refuse('the saved purchase state is incomplete or unreadable');
      }
      const rec = recoveryRow.get(operationId);
      if (!rec) throw rowMissing();
      if (rec.account_id !== accountId || rec.wallet !== wallet || rec.binding_generation !== accounts.walletLinkGeneration(wallet)
        || (!repeat && rec.startup_binding_digest !== currentBindingDigest() && !proven)) refuse('the saved recovery context changed');
      if (proven && rec.state === 'recovering') {
        throw new OperationError('recovery_held', 'Recovery of this purchase is incomplete. Restore the earlier settings and restart the server before trying to cancel again.', { cause });
      }
      if (row.status !== 'cancelled' && rec.state !== 'recovered' && !(proven && rec.state === 'active')) refuse(`the recovery row is ${rec.state}`);
      return { row, events, terms, state, rec };
    }
    // Ends the purchase, kills any saved approval and ends the recovery row, in the caller's transaction.
    // `proof` names the saved payment that the cancel is about.
    function end(status, reason, message, { closeMarks = false, dropRelay = false, proof = {} } = {}) {
      const at = now();
      if (!Number.isSafeInteger(at)) refuse('the server clock is unreadable');
      const iso = new Date(at).toISOString();
      withdraw.run(iso, operationId);
      if (closeMarks) handoutMarks.close(operationId);
      if (dropRelay) revokeRelay.run(operationId);
      ops.transition(operationId, status, 'cancelled', { data: { reason, ...proof } });
      finishRecovery.run(iso, operationId);
      return { operation: ops.get(accountId, operationId), cancelled: true, message };
    }

    function savedFailure(event) {
      if (event?.type !== 'payment_failure_checked') return false;
      try {
        const saved = failedPayment.get(operationId), proof = JSON.parse(event.data);
        return saved?.verified_at === null && proof.txStatus === 'failed' && proof.txHash === saved.reported_tx_hash
          && Number.isSafeInteger(proof.blockNumber) && proof.blockNumber > 0 && Number.isSafeInteger(proof.resultCommittedInBlock)
          && proof.resultCommittedInBlock === proof.blockNumber + 1 && isDeepStrictEqual(proof, JSON.parse(saved.observation))
          && Boolean(createConfirmedCopyReader({ db, operationId, wallet })(proof.txHash));
      } catch { return false; }
    }

    function cancelUnder(entries, lockedLane = null) {
      const { row, events, terms, state, rec } = read();
      if (row.status === 'cancelled') {
        // Only the record this function wrote: one of its reasons, the withdrawn approval and the ended recovery row, with no reported
        // hash other than the one whose failure is saved.
        // An earlier version saved the reason of a payment's cancel alone, without its proof.
        const { type, data } = events.at(-1) ?? {}, payment = failedPayment.get(operationId), nonceFence = payment?.nonce_fence;
        const saved = (reason, proof = {}) => [{ reason }, { reason, ...proof }].some((written) => data === JSON.stringify(written));
        const failed = saved(FAILED_PAYMENT_REASON, { txHash: payment?.reported_tx_hash, nonceFence });
        const own = failed ? savedFailure(events.at(-2)) : saved(CANCEL_REASON) || saved(PAYMENT_CANCEL_REASON, { nonceFence }) || saved(RECORDED_ORDER_CANCEL_REASON);
        if (type !== 'cancelled' || !own || !row.withdrawn_at || rec.state !== 'terminal') {
          throw new OperationError('recovery_held', 'this purchase is already cancelled, but not by this cancel, so its hold stays', { cause });
        }
        if (failed ? otherHashReported.get(operationId) : hashReported.get(operationId)?.reported) {
          throw new OperationError('recovery_held', 'this purchase is already cancelled, and a transaction hash was reported for it, so its hold stays', { cause });
        }
        return { operation: ops.get(accountId, operationId), cancelled: true, ...(failed ? { message: failedPaymentText(operationId) } : {}) };
      }
      const { jobId } = terms.protocol, p = state.protocol;
      if (typeof jobId !== 'string' || !jobId) refuse('the job id of this purchase is unknown');
      if (coordinates && deliveryOf && signedLaneOf && RECORDED_ORDER_STATUSES.has(row.status) && p.stage === 'seller-committed') {
        const order = readRecordedOrder({ accountId, operationId, wallet, row, events, terms, state });
        if (!order) refuse('the saved records do not prove that nothing was paid or handed out for this recorded order');
        if (lockedLane !== order.nativeLane) refuse('the purchase changed while cancelling');
        const problem = recordedOrderJournalProblem(entries, order);
        if (problem) refuse(problem);
        return end(row.status, RECORDED_ORDER_CANCEL_REASON, recordedOrderEndedText(operationId), { closeMarks: true, dropRelay: true });
      }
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

    // A repeat reads only the saved cancellation, including its withdrawal, last event and terminal row.
    if (repeat) {
      const saved = transaction(db, () => cancelUnder());
      held.delete(operationId);
      return saved;
    }
    const journal = journalOf?.();
    if (!journal) refuse('the wallet journal is missing');
    let result;
    try {
      await journal.withWalletLock(agreementLock(operationId), async () => {
        const row = rawOp.get(operationId, accountId);
        // After a node change only a payment that stopped before signing can end; the failure proof needs the unchanged binding.
        if (cancelPayment && (changed ? paymentIsOut(row?.status) : UNVERIFIED.includes(row?.status))) {
          let cancel = cancelPayment, observe;
          if (changed) {
            const verifier = cancelVerifiers.get(held);
            if (!verifier || confirmedHashOf(operationId)) refuseChanged(row.status);
            observe = async () => {
              if (accounts.walletOwner(wallet) !== accountId) throw new OperationError('not_found', 'operation not found');
              let terms;
              try { terms = JSON.parse(rawOp.get(operationId, accountId)?.terms); } catch { refuse('the saved purchase state is unreadable'); }
              if (terms?.buyer?.wallet !== wallet) refuse('the saved purchase state is incomplete or unreadable');
              const rec = recoveryRow.get(operationId);
              if (!rec) throw rowMissing();
              if (rec.account_id !== accountId || rec.wallet !== wallet || rec.binding_generation !== accounts.walletLinkGeneration(wallet)) {
                refuse('the saved recovery context changed');
              }
              if (stopped()) throw new OperationError('writes_stopped', 'writes are stopped, so this purchase was not cancelled');
              proof = await proveRestartPayment(held, row, verifier);
            };
            await observe();
            cancel = createRestartPaymentCancel({ db, ops, payerNonce, closePayment: () => input => proof.close(closePayment(), input) });
          }
          await cancel({ accountId, operationId, wallet, journal, beforeClose: observe, read, end, refuse, done: (saved) => { result = saved; } });
          return;
        }
        if (changed) refuseChanged(row?.status);
        let lane = null;
        if (row && RECORDED_ORDER_STATUSES.has(row.status)) {
          try {
            const terms = JSON.parse(row.terms), chainIdentity = terms?.domain?.chainIdentity;
            if (text(terms?.network) && HEX_64.test(chainIdentity ?? '') && WALLET_ADDRESS.test(wallet)) {
              lane = nativeWalletLaneKey({ network: terms.network, chainIdentity }, wallet);
            }
          } catch { lane = null; }
        }
        const run = async () => {
          const entries = await journal.entries().catch(() => refuse('the wallet journal is unreadable'));
          result = transaction(db, () => cancelUnder(entries, lane));
        };
        await (lane ? journal.withWalletLock(lane, run) : run());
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
  cancelHeld.canCancelRecorded = canCancelRecorded;
  return cancelHeld;
}
