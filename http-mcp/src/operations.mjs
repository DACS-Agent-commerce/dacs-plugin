// Durable, owner-scoped operations with idempotency keys, compare-and-swap
// status transitions and an append-only event log, stored in the client's
// purchase schema. Every write runs in the app database's single transaction
// owner (the client's PurchaseStore), so an operation, its event and any
// coordinates saved beside it commit or roll back together. Every read takes
// the authenticated account id; only two lookups cross accounts: the portal's
// handoff-token resolution, which requires a high-entropy token, and the
// read-only job-id lookup the client's authority reader makes.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError, sellerSessionTransitionState } from '@kynesyslabs/dacs-client';
import { transaction, isUniqueViolation } from './store/database.mjs';
import { newId, sha256Hex } from './util/ids.mjs';
import { PAYMENT_OPEN_STATUSES } from './sdk/purchase-refusals.mjs';
import { handoffExpiry } from './wallet/relay-access.mjs';
import { CONFIRMED_PAYMENT_COPY_EVENT } from './wallet/confirmed-payment-copy.mjs';

// The client's class, so the client's recovery branches recognise this store's errors.
export { OperationError };
export const paymentReports = new AsyncLocalStorage();

const PURCHASE_HANDOFF_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DELIVERED = new Set(['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed']);

/** Scope of an authenticated purchase link, from the stored operation and both clocks. */
export function purchaseLinkAccess(operation, now) {
  if (operation?.kind !== 'purchase') return null;
  const expiry = handoffExpiry(operation.handoffExpiresAt);
  let business, wall;
  try { business = now(); wall = Date.now(); } catch { return null; }
  if (![business, wall, expiry].every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= 8640000000000000)) return null;
  if (expiry > Math.max(business, wall)) return 'live';
  if (!(expiry > handoffExpiry(operation.createdAt))) return null;
  if (PAYMENT_OPEN_STATUSES.includes(operation.status)) return 'readback';
  const stage = operation.state?.protocol?.stage;
  return operation.status === 'settled_verified' && operation.terms?.protocol && typeof stage === 'string' && stage
    && !DELIVERED.has(stage) && !/-(rejected|failed)$/.test(stage) ? 'readback' : null;
}

function hydrate(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    kind: row.kind,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    status: row.status,
    subjectId: row.subject_id,
    terms: JSON.parse(row.terms),
    termsHash: row.terms_hash,
    state: JSON.parse(row.state),
    expiresAt: row.expires_at,
    // The approval window for a purchase link ends seven days after creation. Older rows and other operation kinds may have no expiry.
    handoffExpiresAt: row.handoff_expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}


export function requestHashOf(request) {
  return sha256Hex(canonicalize(request));
}

export function createOperationStore({ db, handoffSecret, now = () => Date.now(), timeline = null }) {
  if (!handoffSecret || handoffSecret.length < 32) throw new Error('handoff secret is required');
  // Portal links carry HMAC(secret, operation id): stable across status calls,
  // unguessable, and never stored in plaintext.
  const handoffTokenFor = (id) => createHmac('sha256', handoffSecret).update(`dacs-handoff:${id}`).digest('base64url');
  const hashHandoffToken = (token) => sha256Hex(`dacs-handoff-hash:${token}`);
  const iso = () => new Date(now()).toISOString();
  const insert = db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const byKey = db.prepare('SELECT * FROM operations WHERE account_id = ? AND kind = ? AND idempotency_key = ?');
  const byIdForAccount = db.prepare('SELECT * FROM operations WHERE id = ? AND account_id = ?');
  const byId = db.prepare('SELECT * FROM operations WHERE id = ?');
  const byHandoff = db.prepare('SELECT * FROM operations WHERE id = ? AND handoff_token_hash = ?');
  const byJobId = db.prepare("SELECT * FROM operations WHERE job_id = ? AND kind = 'purchase'");
  const listForAccount = db.prepare('SELECT * FROM operations WHERE account_id = ? ORDER BY created_at DESC LIMIT ?');
  const listByWallet = db.prepare("SELECT * FROM operations WHERE account_id = ? AND kind = 'purchase' AND json_extract(terms, '$.buyer.wallet') = ? ORDER BY created_at DESC");
  const listBySubject = db.prepare('SELECT * FROM operations WHERE account_id = ? AND kind = ? AND subject_id = ? ORDER BY created_at DESC');
  const cas = db.prepare('UPDATE operations SET status = ?, state = ?, updated_at = ? WHERE id = ? AND status = ?');
  const nextSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM operation_events WHERE operation_id = ?');
  const insertEvent = db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)');
  const events = db.prepare('SELECT seq, at, type, data FROM operation_events WHERE operation_id = ? ORDER BY seq');

  function stageEvent(operation,previous=null) {
    if(operation.kind!=='purchase')return;
    const stage=operation.state?.protocol?.stage ?? operation.status,fromStage=previous?.state?.protocol?.stage ?? previous?.status ?? null;
    try { if(stage!==fromStage||operation.status!==previous?.status)timeline?.record({purchaseId:operation.id,jobId:operation.terms.protocol?.jobId ?? null,timestampMs:now(),step:'stage-change',phase:'complete',durationMs:0,stage,status:operation.status,fromStage,fromStatus:previous?.status ?? null}); } catch { /* logging never changes operation authority */ }
  }

  function appendEvent(operationId, type, data = {}) {
    // Transitions and their events commit together. Reject a late result under that same write lock.
    const report = paymentReports.getStore();
    if (report?.db === db && report.id === operationId) report.check();
    const { seq } = nextSeq.get(operationId);
    insertEvent.run(operationId, seq, iso(), type, JSON.stringify(data));
  }

  // Same (account, kind, key) + same request -> the existing operation.
  // Same key with a different request -> conflict, never a silent overwrite.
  function createIdempotent({ accountId, kind, idempotencyKey, request, status, subjectId = null, terms, termsHash, expiresAt, state = {}, jobId = null }) {
    const requestHash = requestHashOf(request);
    return transaction(db, () => {
      const existing = byKey.get(accountId, kind, idempotencyKey);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new OperationError('idempotency_conflict', 'this idempotency key was already used for a different request');
        }
        return { operation: hydrate(existing), created: false, handoffToken: handoffTokenFor(existing.id) };
      }
      const id = newId(kind === 'purchase' ? 'pur' : kind === 'identity' ? 'idn' : 'pub');
      const handoffToken = handoffTokenFor(id);
      const created = now();
      const createdAt = new Date(created).toISOString();
      const purchase = kind === 'purchase';
      const linkExpiresAt = purchase ? new Date(created + PURCHASE_HANDOFF_TTL_MS).toISOString() : null;
      try {
        insert.run(id, accountId, kind, idempotencyKey, requestHash, status, subjectId, JSON.stringify(terms), termsHash, JSON.stringify(state),
          hashHandoffToken(handoffToken), expiresAt, createdAt, createdAt, linkExpiresAt, purchase ? jobId : null);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        if (/operations\.job_id/.test(error.message)) throw new OperationError('job_id_collision', 'the job id is already used by a retained operation');
        throw new OperationError('idempotency_conflict', 'concurrent request with the same idempotency key');
      }
      appendEvent(id, 'created', { status });
      const operation=hydrate(byId.get(id));stageEvent(operation);
      return { operation, created: true, handoffToken };
    });
  }

  function findByKey(accountId, kind, idempotencyKey) {
    return hydrate(byKey.get(accountId, kind, idempotencyKey));
  }

  function get(accountId, id) {
    return hydrate(byIdForAccount.get(id, accountId));
  }

  // The purchase saved for a seller job id, or null. It crosses accounts because
  // the client's authority reader asks by job; the reader itself accepts the row
  // only when its buyer wallet is the session's own.
  function findByJobId(jobId) {
    return typeof jobId === 'string' ? hydrate(byJobId.get(jobId)) : null;
  }

  function getByHandoff(id, token) {
    if (typeof token !== 'string' || token.length < 16) return null;
    const expected = Buffer.from(handoffTokenFor(id));
    const given = Buffer.from(token);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    return hydrate(byHandoff.get(id, hashHandoffToken(token)));
  }

  // Status listeners run after the transition's transaction settled (the
  // body is synchronous), so a listener re-reads the stored operation before
  // acting; they only drop caches and never change an operation.
  const transitionListeners = new Set();
  function onTransition(listener) {
    if (typeof listener !== 'function') throw new TypeError('transition listener required');
    transitionListeners.add(listener);
    return () => transitionListeners.delete(listener);
  }
  const notifyTransition = (operation) => {
    if (!transitionListeners.size) return;
    queueMicrotask(() => { for (const listener of transitionListeners) { try { listener(operation); } catch { /* listeners never change operation authority */ } } });
  };

  function transition(id, fromStatus, toStatus, { state, event, data } = {}) {
    return transaction(db, () => {
      const current = hydrate(byId.get(id));
      if (!current) throw new OperationError('not_found', 'operation not found');
      if (current.status !== fromStatus) {
        throw new OperationError('invalid_state', `operation is ${current.status}, expected ${fromStatus}`, { status: current.status });
      }
      const nextState = sellerSessionTransitionState(current, toStatus, state ? { ...current.state, ...state } : current.state, now());
      const result = cas.run(toStatus, JSON.stringify(nextState), iso(), id, fromStatus);
      if (result.changes !== 1) throw new OperationError('invalid_state', 'operation changed concurrently');
      appendEvent(id, event ?? toStatus, data ?? {});
      const operation=hydrate(byId.get(id));stageEvent(operation,current);
      if (toStatus !== fromStatus) notifyTransition(operation);
      return operation;
    });
  }

  function record(id, type, data) {
    transaction(db, () => appendEvent(id, type, data));
  }

  function list(accountId, limit = 20) {
    return listForAccount.all(accountId, Math.min(limit, 100)).map(hydrate);
  }

  /** Every purchase of the account whose buyer wallet is `wallet`, newest first, without a limit. */
  function listPurchasesOfWallet(accountId, wallet) {
    return listByWallet.all(accountId, wallet).map(hydrate);
  }

  function listForSubject(accountId, kind, subjectId) {
    return listBySubject.all(accountId, kind, subjectId).map(hydrate);
  }

  // The saved copy of a confirmed payment stays in its row: a history names it by its confirmed hash only.
  function history(id) {
    return events.all(id).map((e) => {
      const data = JSON.parse(e.data);
      return { seq: e.seq, at: e.at, type: e.type, data: e.type === CONFIRMED_PAYMENT_COPY_EVENT ? { confirmedHash: data.confirmedHash } : data };
    });
  }

  return { createIdempotent, findByKey, findByJobId, get, getByHandoff, handoffTokenFor, transition, onTransition, record, list, listPurchasesOfWallet, listForSubject, history, appendEvent };
}
