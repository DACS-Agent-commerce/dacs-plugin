// After a restart: reads the purchases whose payment may be out back from the chain, and ends the restart hold of those that are
// paid and verified. The client compares and saves, through a purchase service without a protocol: nothing here can sign, send,
// free a wallet or say that a purchase is unpaid. Every outcome other than `verified` leaves the purchase as it was, held.
import { setTimeout as sleep } from 'node:timers/promises';
import { agreementRequestHash, createCoordinateStore, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '@kynesyslabs/dacs-client';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { createOperationStore, OperationError } from '../operations.mjs';
import { walletLane } from '../portal/agreement-create-lane.mjs';
import { openDatabase, transaction } from '../store/database.mjs';
import { createRecoveryRows } from './purchase-recovery.mjs';

/** For one start: how many purchases are read, the pause before each, and the time after which no further one is begun. */
export const RESTART_BOUNDS = Object.freeze({ purchases: 20, pauseMs: 1_000, totalMs: 60_000 });
/** Per-purchase limits for the page's read-only recheck after a restart: max attempts and growing pause. */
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
  return {
    get: async (key) => structuredClone(map.get(key)),
    put: async (key, value) => { map.set(key, structuredClone(value)); },
    entries: async () => [...map.entries()].map(([key, value]) => [key, structuredClone(value)]),
    withWalletLock: async (key, work) => {
      const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
      locks.set(key, next);
      try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
    },
  };
}

/**
 * Returns `{ due, check, close, drain }`. `due()` lists the held purchases whose payment was handed out, the last changed first.
 * `check(purchase, signal)` resolves the client's outcome for one of them; after `verified` its hold has ended, and `deliver`
 * was called unless the purchase path is held, `paused(id)` is true (the stop file) or a start already called it. `close()` closes the source, `drain()` waits a
 * bounded time for the started deliveries. `parts` is the composition's `restartParts`, `held` the holds of this process.
 */
export function createRestartCheck({ parts: { chain, openSource, verifyDealOver, pathHeld, openCreateSource, createPurchaseWalletBridge }, db, ops, coordinates, journal, held, deliver, now, paused = () => false }) {
  const rows = createRecoveryRows({ db, now });
  const paymentOut = db.prepare(`SELECT o.id AS operationId, o.account_id AS accountId, json_extract(o.terms, '$.buyer.wallet') AS wallet
    FROM operations o JOIN write_coordinates c ON c.operation_id = o.id WHERE o.kind = 'purchase' AND o.status IN (${PAYMENT_OUT.map(() => '?')})
    ORDER BY o.updated_at DESC, o.id`);
  const claimedCreate = db.prepare("SELECT account_id, wallet, request_bytes, request_hash FROM agreement_create_deliveries WHERE operation_id = ? AND state = 'claimed'");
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

  // One answer for each read, so the saved decision rests on the very answers the copy was decided with.
  function readerOf(signal) {
    const answers = new Map();
    const once = (name, read) => (...args) => {
      const key = `${name} ${args[0]}`;
      if (!answers.has(key)) answers.set(key, read(...args));
      return answers.get(key);
    };
    const transfer = once('transfer', async (hash) => (await getSource()).chainReader().observePassiveTransfer(hash, { signal, allowUnretained: false }));
    const tx = once('transaction', async (hash) => {
      const opened = await getSource();
      if (typeof opened.readRpc !== 'function') return chain.getTransaction(hash, { signal });
      const answer = await opened.readRpc('/', { method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash } }] }, { signal });
      if (answer?.result !== 200 || !Object.hasOwn(answer, 'response')) throw new Error('getTxByHash returned a non-200 result');
      return answer.response;
    });
    return { ...chain, get evidenceMode() { return chain.evidenceMode; }, networkIdentity: once('identity', () => chain.networkIdentity({ signal })),
      getTransaction: tx, observeTransfer: transfer, observePurchaseTransfer: transfer };
  }

  // Ends this hold. True for the one start, of all servers on this database, that is to start the delivery.
  const release = (operationId) => transaction(db, () => {
    const { state, revision } = rows.get(operationId);
    if (!['recovered', 'active'].includes(state)) return null;
    if (state === 'recovered') rows.advance(operationId, 'active', revision);
    if (pathHeld() || paused(operationId) || ops.history(operationId).some(({ type }) => type === DELIVERY_STARTED)) return false;
    ops.record(operationId, DELIVERY_STARTED, {});
    return true;
  });

  function check(purchase, signal) {
    const running = inFlight.get(purchase.operationId);
    if (running) return running;
    const work = runCheck(purchase, signal).finally(() => { if (inFlight.get(purchase.operationId) === work) inFlight.delete(purchase.operationId); });
    inFlight.set(purchase.operationId, work);
    return work;
  }

  async function runCheck({ operationId, accountId, wallet }, signal) {
    const { reportedTxHash, verifiedAt } = coordinates.get(operationId);
    const signed = verifiedAt ? null : await journal.get(nativeWalletLaneKey({ network: chain.network, chainIdentity: chain.pinnedIdentity }, wallet));
    const txHash = reportedTxHash ?? signed?.hash;
    if (!verifiedAt && (!signed?.signedTransaction || signed.hash !== txHash)) return 'no_signed_copy';
    // The client's settlement would also close another open payment of this wallet; both stay held instead.
    if (!verifiedAt && coordinates.unresolvedForSender(wallet, operationId, UNVERIFIED).length > 0) return 'another_payment_open';
    const reader = readerOf(signal), request = { accountId, operationId, txHash, attachOnly: true }, copy = copyOf(db, operationId);
    // The copy hands out no link, so its secret is a placeholder.
    const stores = { db: copy, ops: createOperationStore({ db: copy, handoffSecret: '-'.repeat(32), now }), coordinates: createCoordinateStore({ db: copy, now }) };
    try {
      const { verification } = await verifyDealOver({ ...stores, chain: reader })(request);
      if (verification.outcome !== 'verified') return verification.outcome;
    } finally { copy.close(); }
    if (signal.aborted) return 'stopped';
    const { verification } = await verifyDealOver({ db, ops, coordinates, chain: reader })(request);
    if (verification.outcome !== 'verified') return verification.outcome;
    const start = release(operationId);
    if (start === null) return 'hold_changed';
    held.delete(operationId);
    recheckState.delete(operationId);
    if (start) {
      const delivery = Promise.resolve().then(() => deliver({ operationId, accountId }))
        .finally(() => { if (activeDeliveries.get(operationId) === delivery) activeDeliveries.delete(operationId); });
      activeDeliveries.set(operationId, delivery);
      deliveries.push(delivery);
    }
    return 'verified';
  }

  const isHeld = (operationId) => held.get(operationId) === 'recovery_readback_only';

  // Read-only check of a claimed Agreement CREATE after a restart: reads it back on a copy first, then finishes the journal record.
  async function runCreateCheck({ operationId, accountId, wallet }, signal, { resume = false } = {}) {
    const row = claimedCreate.get(operationId), operation = ops.get(accountId, operationId);
    if (!row || !operation || row.account_id !== accountId || row.wallet !== wallet || operation.terms?.buyer?.wallet !== wallet) return 'no_signed_copy';
    let request;
    try { request = JSON.parse(Buffer.from(row.request_bytes).toString('utf8')); } catch { return 'no_signed_copy'; }
    if (agreementRequestHash(request) !== row.request_hash || request.artifactKind !== 'Agreement' || request.network !== operation.terms.network
      || request.jobId !== operation.terms.protocol?.jobId || request.owner !== `did:demos:agent:${wallet.slice(2)}`) return 'no_signed_copy';
    const lane = walletLane({ network: request.network, chainIdentity: request.transaction?.content?.chainIdentity, address: wallet });
    const entries = await journal.entries(), walletRecord = entries.find(([key]) => key === `sr2/wallet/${lane}`)?.[1];
    if (!walletRecord?.signedTransaction) return 'no_signed_copy';
    if (walletRecord.stage === 'broadcast-accepted' && walletRecord.anchorReceipt && walletRecord.observation === 'native-read-visible') return 'verified';
    if (walletRecord.approved?.logicalAddress !== request.logicalAddress || walletRecord.approved?.contentHash !== request.contentHash
      || walletRecord.approved?.envelopeHash !== request.envelopeHash || walletRecord.nonce !== request.transaction.content.nonce
      || walletRecord.signedTransaction.hash !== walletRecord.hash) return 'no_signed_copy';
    const plan = entries.find(([key, value]) => key.startsWith('sr2/adapter/') && value?.logicalAddress === request.logicalAddress
      && value?.writer === request.owner && value?.artifactKind === 'Agreement' && value?.hash === request.contentHash
      && value?.envelopeHash === request.envelopeHash && value?.stage !== 'prepared' && value?.artifact)?.[1];
    if (!plan) return 'no_signed_copy';
    const input = { logicalAddress: request.logicalAddress, artifact: plan.artifact, writer: request.owner, artifactKind: 'Agreement', receiptContentHash: request.contentHash };
    const readOnlyWallet = () => ({ getPublicAccount: () => ({ address: wallet }),
      getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network: request.network, transactionKinds: [DEVNET_AGREEMENT_KIND] }),
      request: () => { throw new Error('read-only CREATE recheck never asks a wallet'); } });
    if (!resume && paused(operationId)) return 'readback_only';
    const createSource = await openCreateSource();
    try {
      const bridgeOver = (targetJournal) => createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: createSource.pins.endpoint,
        network: createSource.pins.network, journal: targetJournal, sourceCapability: createSource, requestWallet: readOnlyWallet }) });
      const probe = await bridgeOver(memoryJournal(entries)).resume(input);
      if (probe.status !== 'native-read-visible') return probe.status;
      if (signal.aborted) return 'stopped';
      if (!resume && paused(operationId)) return 'readback_only';
      const finished = await bridgeOver(journal).resume(input);
      return finished.status === 'native-read-visible' ? 'verified' : finished.status;
    } finally { await createSource.close(); }
  }

  function checkCreate(purchase, signal, options) {
    const running = inFlight.get(purchase.operationId);
    if (running) return running;
    const work = runCreateCheck(purchase, signal, options).finally(() => { if (inFlight.get(purchase.operationId) === work) inFlight.delete(purchase.operationId); });
    inFlight.set(purchase.operationId, work);
    return work;
  }

  // Read-only page recheck for a held purchase whose payment or Agreement CREATE may be out: bounded per purchase with a growing pause.
  async function recheck(operation, { signal = new AbortController().signal, bounds = RECHECK_BOUNDS, resume = false } = {}) {
    if (!operation) return null;
    if (activeDeliveries.has(operation.id)) {
      await activeDeliveries.get(operation.id);
      return { outcome: 'verified', retryAfterMs: null };
    }
    if (!isHeld(operation.id)) return null;
    const hasPayment = PAYMENT_OUT.includes(operation.status) && Boolean(coordinates.get(operation.id));
    const hasCreate = !hasPayment && Boolean(openCreateSource && createPurchaseWalletBridge && claimedCreate.get(operation.id));
    if (!hasPayment && !hasCreate) return null;
    const running = inFlight.get(operation.id);
    if (running) {
      const outcome = await running;
      if (outcome === 'verified' && activeDeliveries.has(operation.id)) await activeDeliveries.get(operation.id);
      return { outcome, retryAfterMs: null };
    }
    const state = recheckState.get(operation.id) ?? { attempts: 0, nextAt: 0 };
    const at = now();
    if (state.attempts >= bounds.limit) return { outcome: 'recheck_limit', retryAfterMs: null };
    if (at < state.nextAt) return { outcome: 'recheck_paused', retryAfterMs: state.nextAt - at };
    state.attempts += 1;
    const pauseMs = Math.min(bounds.maxPauseMs, bounds.basePauseMs * (2 ** (state.attempts - 1)));
    state.nextAt = at + pauseMs;
    recheckState.set(operation.id, state);
    const target = { operationId: operation.id, accountId: operation.accountId, wallet: operation.terms.buyer.wallet };
    const outcome = await (hasPayment ? check(target, signal) : checkCreate(target, signal, { resume }));
    if (outcome === 'verified') {
      recheckState.delete(operation.id);
      if (activeDeliveries.has(operation.id)) await activeDeliveries.get(operation.id);
      return { outcome, retryAfterMs: null };
    }
    state.nextAt = now() + pauseMs;
    return { outcome, retryAfterMs: state.attempts >= bounds.limit ? null : pauseMs };
  }

  async function close() {
    if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()]);
    if (inFlight.size > 0 || !source) return;
    const current = source;
    source = null;
    await (await current.catch(() => null))?.close();
  }

  return { check, recheck, isHeld, due: () => paymentOut.all(...PAYMENT_OUT).filter(({ operationId }) => held.get(operationId) === 'recovery_readback_only'),
    close, drain: () => Promise.race([Promise.allSettled(deliveries), sleep(DRAIN_MS, undefined, { ref: false })]) };
}

/** Runs `check` over `due()` within `bounds`, in the background. Returns `stop()`, which ends it and resolves once it has ended. */
export function startRestartReadback({ due, check, close, drain, logger, now, bounds = RESTART_BOUNDS, pause = (ms, signal) => sleep(ms, undefined, { signal, ref: false }) }) {
  const control = new AbortController(), { signal } = control;
  async function run() {
    const list = due(), until = now() + bounds.totalMs;
    let read = 0;
    for (const purchase of list.slice(0, bounds.purchases)) {
      await pause(bounds.pauseMs, signal).catch(() => {});
      if (signal.aborted || now() >= until) break;
      read += 1;
      const outcome = await check(purchase, signal).catch((error) => error?.code ?? 'failed');
      logger.info('purchase_restart_readback', { operationId: purchase.operationId, outcome });
    }
    if (list.length > read) logger.warn('purchase_restart_readback_left', { left: list.length - read });
  }
  const running = run()
    .catch((error) => logger.warn('purchase_restart_readback_failed', { cause: error?.code ?? 'unknown' }))
    .then(close)
    .catch((error) => logger.warn('purchase_restart_readback_close_failed', { cause: error?.code ?? 'unknown' }));
  return () => { control.abort(); return running.then(drain); };
}

const CANCELLABLE_STATUSES = new Set(['agreement_pending', 'awaiting_approval', 'approved']);
const CANCELLABLE_STAGES = new Set(['prepared', 'identity', 'agreement-planning', 'agreement-signing']);
const BLOCKING_EVENTS = new Set(['protocol_wallet_anchor_intent', 'payment_handoff', 'broadcast_reported', 'settled_verified', DELIVERY_STARTED]);
const CANCELLABLE_CAUSES = new Set(['recovery_readback_only', 'recovery_row_missing']);
const BLOCKING_PROTOCOL = [
  ['agreement', 'agreement_present', 'an Agreement is already recorded'],
  ['signatures', 'signatures_present', 'Agreement signatures are already recorded'],
  ['walletAnchorClaimed', 'anchor_claimed', 'an Agreement anchor was already claimed'],
  ['paymentEvidence', 'payment_evidence_present', 'payment evidence is already recorded'],
  ['delivery', 'delivery_present', 'delivery state is already recorded'],
  ['bundle', 'bundle_present', 'a completion bundle is already recorded'],
];
const BLOCKING_TABLES = [
  ['write_coordinates', 'payment_coordinates_present', 'payment coordinates exist for this purchase'],
  ['purchase_wallet_reports', 'wallet_report_present', 'a wallet report exists for this purchase'],
  ['relay_capabilities', 'relay_capability_present', 'a wallet relay capability was issued for this purchase'],
  ['signed_relay_grants', 'signed_grant_present', 'a signed relay grant exists for this purchase'],
];
const plainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Cancels a purchase held after a restart when its saved state, read under the purchase's own SQLite write lock,
 * proves that nothing was signed, claimed, issued or sent (no Agreement, hold, payment or delivery). Kills any
 * saved approval (`withdrawn_at`) and marks any recovery row `terminal` in the same transaction.
 */
export function createRestartCancel({ db, ops, accounts, held, starts, journalOf, currentBindingDigest, stopped, now }) {
  const pausedRow = db.prepare("SELECT 1 FROM stop_suspensions WHERE operation_id IN (?, '*') LIMIT 1");
  const rawOp = db.prepare("SELECT status, terms, state FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'");
  const recoveryRow = db.prepare('SELECT account_id, wallet, binding_generation, startup_binding_digest FROM purchase_session_recovery WHERE operation_id = ?');
  const deliveryRow = db.prepare('SELECT state FROM agreement_create_deliveries WHERE operation_id = ? LIMIT 1');
  const tableChecks = BLOCKING_TABLES.map(([table, reason, detail]) => [db.prepare(`SELECT 1 FROM ${table} WHERE operation_id = ? LIMIT 1`), reason, detail]);
  const opEvents = db.prepare('SELECT type FROM operation_events WHERE operation_id = ? ORDER BY seq');
  const withdraw = db.prepare('UPDATE operations SET withdrawn_at = COALESCE(withdrawn_at, ?) WHERE id = ?');
  const finishRecovery = db.prepare("UPDATE purchase_session_recovery SET state = 'terminal', revision = revision + 1, updated_at = ? WHERE operation_id = ? AND state <> 'terminal'");

  return async function cancelHeld({ accountId, operationId, wallet }) {
    if (stopped()) throw new OperationError('writes_stopped', 'writes are stopped, so this purchase was not cancelled');
    const cause = held.get(operationId);
    const refuse = (reason, detail) => { throw new OperationError('recovery_held', `${detail}, so this purchase was not cancelled`, { cause, reason }); };
    if (!CANCELLABLE_CAUSES.has(cause)) refuse('hold_cause_refused', `purchase hold (${cause ?? 'unknown'}) cannot be cancelled`);
    const preview = rawOp.get(operationId, accountId);
    if (!preview) throw new OperationError('not_found', 'operation not found');
    let previewJobId = null;
    try { previewJobId = JSON.parse(preview.terms)?.protocol?.jobId ?? null; } catch { refuse('state_unreadable', 'the saved purchase terms are unreadable'); }
    const journal = journalOf?.();
    if (journal && previewJobId) {
      let entries;
      try { entries = await journal.entries(); } catch { refuse('journal_unreadable', 'the wallet journal is unreadable'); }
      const target = `dacs3:agreement:${previewJobId}`;
      if (entries.some(([, value]) => value?.logicalAddress === target || value?.approved?.logicalAddress === target)) {
        refuse('journal_plan_present', 'a wallet journal record exists for this purchase');
      }
    }
    const result = transaction(db, () => {
      if (stopped()) throw new OperationError('writes_stopped', 'writes are stopped, so this purchase was not cancelled');
      if (pausedRow.get(operationId)) throw new OperationError('writes_suspended', 'writes for this purchase are suspended, so it was not cancelled');
      if (accounts.walletOwner(wallet) !== accountId) throw new OperationError('not_found', 'operation not found');
      const row = rawOp.get(operationId, accountId);
      if (!row) throw new OperationError('not_found', 'operation not found');
      if (row.status === 'cancelled') return { operation: ops.get(accountId, operationId), cancelled: true };
      if (!CANCELLABLE_STATUSES.has(row.status)) refuse('status_not_cancellable', `purchase status ${row.status} does not prove nothing was signed, claimed, issued or sent`);
      let terms, state;
      try { terms = JSON.parse(row.terms); state = JSON.parse(row.state); } catch { refuse('state_unreadable', 'the saved purchase state is unreadable'); }
      if (!plainObject(terms) || !plainObject(state) || terms.buyer?.wallet !== wallet || !plainObject(terms.protocol)) {
        refuse('state_unreadable', 'the saved purchase state is incomplete or unreadable');
      }
      const rec = recoveryRow.get(operationId);
      if (rec && (rec.account_id !== accountId || rec.wallet !== wallet || rec.binding_generation !== accounts.walletLinkGeneration(wallet)
        || rec.startup_binding_digest !== currentBindingDigest())) refuse('context_changed', 'the saved recovery context changed');
      const p = state.protocol;
      if (p !== undefined && !plainObject(p)) refuse('state_unreadable', 'the saved protocol state is unreadable');
      for (const [key, reason, detail] of BLOCKING_PROTOCOL) if (p?.[key]) refuse(reason, detail);
      if (Array.isArray(p?.attempts) && p.attempts.length > 0) refuse('attempts_present', 'a write attempt is already recorded');
      if (p?.stage && !CANCELLABLE_STAGES.has(p.stage)) refuse('stage_not_cancellable', `protocol stage ${p.stage} does not prove nothing was signed or sent`);
      const del = deliveryRow.get(operationId);
      if (del) refuse('delivery_row_present', `an Agreement CREATE delivery (${del.state}) exists for this purchase`);
      for (const [stmt, reason, detail] of tableChecks) if (stmt.get(operationId)) refuse(reason, detail);
      if (opEvents.all(operationId).some(({ type }) => BLOCKING_EVENTS.has(type))) {
        refuse('effect_event_present', 'a wallet hold, payment or delivery event exists for this purchase');
      }
      const at = now();
      if (!Number.isSafeInteger(at)) refuse('clock_unreadable', 'the server clock is unreadable');
      const iso = new Date(at).toISOString();
      ops.transition(operationId, row.status, 'cancelled', { data: { reason: 'cancelled after restart; saved state proved nothing was signed, claimed, issued or sent' } });
      withdraw.run(iso, operationId);
      finishRecovery.run(iso, operationId);
      return { operation: ops.get(accountId, operationId), cancelled: true, message: `Cancelled ${operationId}. Nothing was signed, claimed, issued or sent.` };
    });
    held.delete(operationId);
    starts?.revoke?.(operationId);
    return result;
  };
}
