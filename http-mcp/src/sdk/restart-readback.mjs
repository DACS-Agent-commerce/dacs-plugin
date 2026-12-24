// After a restart: reads the purchases whose payment may be out back from the chain, and ends the restart hold of those that are
// paid and verified. The client compares and saves, through a purchase service without a protocol: nothing here can sign, send,
// free a wallet or say that a purchase is unpaid. Every outcome other than `verified` leaves the purchase as it was, held.
import { setTimeout as sleep } from 'node:timers/promises';
import { createCoordinateStore } from '@kynesyslabs/dacs-client';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { createOperationStore } from '../operations.mjs';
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

/**
 * Returns `{ due, check, close, drain }`. `due()` lists the held purchases whose payment was handed out, the last changed first.
 * `check(purchase, signal)` resolves the client's outcome for one of them; after `verified` its hold has ended, and `deliver`
 * was called unless the purchase path is held, `paused(id)` is true (the stop file) or a start already called it. `close()` closes the source, `drain()` waits a
 * bounded time for the started deliveries. `parts` is the composition's `restartParts`, `held` the holds of this process.
 */
export function createRestartCheck({ parts: { chain, openSource, verifyDealOver, pathHeld }, db, ops, coordinates, journal, held, deliver, now, paused = () => false }) {
  const rows = createRecoveryRows({ db, now });
  const paymentOut = db.prepare(`SELECT o.id AS operationId, o.account_id AS accountId, json_extract(o.terms, '$.buyer.wallet') AS wallet
    FROM operations o JOIN write_coordinates c ON c.operation_id = o.id WHERE o.kind = 'purchase' AND o.status IN (${PAYMENT_OUT.map(() => '?')})
    ORDER BY o.updated_at DESC, o.id`);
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

  // Read-only page recheck for a held purchase whose payment may be out: bounded per purchase with a growing pause.
  async function recheck(operation, { signal = new AbortController().signal, bounds = RECHECK_BOUNDS } = {}) {
    if (!operation) return null;
    if (activeDeliveries.has(operation.id)) {
      await activeDeliveries.get(operation.id);
      return { outcome: 'verified', retryAfterMs: null };
    }
    if (!isHeld(operation.id) || !PAYMENT_OUT.includes(operation.status) || !coordinates.get(operation.id)) return null;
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
    const outcome = await check({ operationId: operation.id, accountId: operation.accountId, wallet: operation.terms.buyer.wallet }, signal);
    if (outcome === 'verified') {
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
