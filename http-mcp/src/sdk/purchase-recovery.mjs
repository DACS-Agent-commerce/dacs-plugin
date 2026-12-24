import { randomBytes } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../operations.mjs';
import { transaction } from '../store/database.mjs';
import { sha256Hex } from '../util/ids.mjs';
import { CLOSED_PURCHASE_STATUSES } from '../portal/agreement-create-delivery.mjs';
import { createLaneView, walletLane } from '../portal/agreement-create-lane.mjs';
import { PURCHASE_SERVICE_ACTIVE, SESSION_BEGIN_ACTIONS } from './activation-seams.mjs';
import { purchasePathHeld } from './purchase-hold.mjs';
import { RESTART_HELD_TEXT, earlierVersionText } from './purchase-refusals.mjs';

/** The durable states of a purchase reservation, including the final write fence. */
export const RECOVERY_STATES = Object.freeze(['active', 'recovering', 'recovered', 'terminal']);
const ID_BYTES = 16, HISTORY_READ_LIMIT = 256, STAGE_LIMIT = 64, MAX_OPERATION_ID = 128;
const GATED_EFFECTS = [...PURCHASE_SERVICE_ACTIVE.filter(name => name !== 'prepare'), ...SESSION_BEGIN_ACTIONS];
const CLOSED_BUT_ACTIONABLE = ['settled_verified', 'cancelled'];
// A payment was handed to the wallet and nothing has settled it. The client alone decides whether a cancel may end it.
const HANDED_OUT = ['payment_handoff', 'payment_uncertain'];
const finalStatuses = [...CLOSED_PURCHASE_STATUSES].filter(status => !CLOSED_BUT_ACTIONABLE.includes(status));
const fail = (code, cause) => { throw new OperationError(code, code, cause ? { cause } : undefined); };
const newId = () => randomBytes(ID_BYTES).toString('base64url');
const text = value => typeof value === 'string' && value.length > 0;
/** Returns whether an operation id fits the recovery lookup limit. */
export function validRecoveryId(id) { return text(id) && id.length <= MAX_OPERATION_ID; }
const operationOf = row => ({ status: row.status, terms: JSON.parse(row.terms), state: JSON.parse(row.state) });
/** Returns the refusal of a purchase without a recovery row. Only `prepare` writes a row, so such a purchase is older than that. */
export const rowMissing = () => new OperationError('recovery_held', earlierVersionText({ held: purchasePathHeld() }), { cause: 'recovery_row_missing' });

/** Returns a digest stable across connections. Invalid binding fields fail canonicalization. */
export function bindingDigestOf({ profile, recordDigest, local: { endpoint, transportAuthority } }) {
  return sha256Hex(canonicalize({ profile, recordDigest, endpoint, transportAuthority }));
}

/** Returns whether no gated action remains. A paid purchase can still need a countersignature. */
export function isRecoveryTerminal({ status, terms, state }) {
  return finalStatuses.includes(status) || (status === 'settled_verified' && Boolean(terms?.protocol)
    && state?.protocol?.stage === 'completed' && state.protocol.bundle?.buyerCopyReadBack === true);
}

/** Throws the first OperationError for a changed owner, link, retained id or startup binding. */
export function assertSameContext(row, current) {
  if (current.accountId !== row.account_id) fail('recovery_account_changed');
  if (current.wallet !== row.wallet || current.walletOwner !== row.account_id) fail('recovery_wallet_changed');
  if (current.linkGeneration !== row.binding_generation) fail('recovery_generation_changed');
  const { delivery } = current;
  if (delivery && (delivery.id !== row.delivery_id || (delivery.startRecordId != null && delivery.startRecordId !== row.start_id))) fail('recovery_ids_changed');
  if (current.bindingDigest !== row.startup_binding_digest) fail('recovery_binding_changed');
}

// The release signs and sends nothing, so it alone may pass for a purchase whose request is proven never fetched.
const releases = (effect, operationId, provenUnfetched) => {
  try { return effect === 'retireUnsentAgreementPlan' && provenUnfetched?.(operationId) === true; } catch { return false; }
};

/**
 * Returns transactional reservation and revision methods. Conflicts throw OperationError and database errors propagate. `create`
 * writes the one row of a purchase that `prepare` saves, in the caller's transaction; `reserve` reads it and never writes one. With
 * `provenUnfetched(operationId)` true, `reserve` lets `retireUnsentAgreementPlan` pass on a row that is not active, and past a
 * changed wallet link while no payment was handed out. It reads that row and does not write it. `mayCancelHandedOut` says whether
 * the buyer's `cancel` of a purchase held after a restart may reach the client: its payment was handed out, and its row is as the
 * restart left it, with an unchanged account, wallet, link and startup binding. It writes nothing, and any doubt answers false.
 * `onlyRelinked(args, holds)` says whether the row differs from the present state in its wallet link and in nothing else, and
 * `holds()`, read in the same transaction, is true.
 */
export function createRecoveryRows({ db, now = Date.now, provenUnfetched }) {
  const iso = () => new Date(now()).toISOString();
  const byId = db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?');
  const get = id => byId.get(id);
  const purchase = db.prepare("SELECT account_id, status, terms FROM operations WHERE id = ? AND kind = 'purchase'");
  const payment = db.prepare('SELECT 1 FROM write_coordinates WHERE operation_id = ?');
  const insert = db.prepare(`INSERT INTO purchase_session_recovery
    (operation_id, account_id, wallet, binding_generation, startup_binding_digest, delivery_id, start_id, state, revision, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)`);
  const update = db.prepare(`UPDATE purchase_session_recovery SET state = ?, revision = revision + 1, updated_at = ?
    WHERE operation_id = ? AND revision = ? AND state <> 'terminal'`);
  const follow = db.prepare(`UPDATE purchase_session_recovery SET start_id = ?, revision = revision + 1, updated_at = ?
    WHERE operation_id = ? AND state = 'active'`);
  const finish = db.prepare(`UPDATE purchase_session_recovery SET state = 'terminal', revision = revision + 1, updated_at = ?
    WHERE operation_id = ? AND state <> 'terminal'`);
  const pending = db.prepare(`SELECT o.id, o.status, o.terms, o.state FROM operations o
    JOIN purchase_session_recovery r ON r.operation_id = o.id WHERE r.state <> 'terminal'`);

  // The link generation of the purchase's own wallet; not_found for another account's or wallet's purchase.
  function linkOf({ operationId, accountId, wallet, accounts }) {
    const operation = purchase.get(operationId), linkGeneration = accounts.walletLinkGeneration(wallet);
    if (!operation || operation.account_id !== accountId || JSON.parse(operation.terms)?.buyer?.wallet !== wallet
      || accounts.walletOwner(wallet) !== accountId || !linkGeneration) fail('not_found');
    return linkGeneration;
  }
  function create({ operationId, accountId, wallet, accounts, currentBindingDigest }) {
    return transaction(db, () => {
      const startId = newId(), deliveryId = newId(), at = iso();
      insert.run(operationId, accountId, wallet, linkOf({ operationId, accountId, wallet, accounts }), currentBindingDigest(), deliveryId, startId, at, at);
      return { startId, deliveryId };
    });
  }
  function reserve({ operationId, accountId, wallet, effect, accounts, currentBindingDigest }) {
    if (!validRecoveryId(operationId) || !text(accountId) || !text(wallet) || !GATED_EFFECTS.includes(effect)) fail('invalid_request');
    return transaction(db, () => {
      const row = get(operationId);
      if (!row) {
        linkOf({ operationId, accountId, wallet, accounts });
        throw rowMissing();
      }
      const walletOwner = accounts.walletOwner(wallet), linkGeneration = accounts.walletLinkGeneration(wallet);
      const unfetched = releases(effect, operationId, provenUnfetched), relinked = unfetched && !payment.get(operationId);
      assertSameContext(row, { accountId, wallet, walletOwner, linkGeneration: relinked ? row.binding_generation : linkGeneration, bindingDigest: currentBindingDigest() });
      if (row.state !== 'active' && !unfetched) fail('recovery_held', row.state);
      return { startId: row.start_id, deliveryId: row.delivery_id };
    });
  }
  function mayCancelHandedOut({ operationId, accountId, wallet, accounts, currentBindingDigest }) {
    try {
      const row = get(operationId);
      if (row?.state !== 'recovered' || !HANDED_OUT.includes(purchase.get(operationId)?.status)) return false;
      assertSameContext(row, { accountId, wallet, walletOwner: accounts.walletOwner(wallet), linkGeneration: linkOf({ operationId, accountId, wallet, accounts }), bindingDigest: currentBindingDigest() });
      return true;
    } catch { return false; }
  }
  function onlyRelinked({ operationId, accountId, wallet, accounts, currentBindingDigest }, holds) {
    try {
      return transaction(db, () => {
        const row = get(operationId), link = accounts.walletLinkGeneration(wallet);
        if (!row?.binding_generation || !link || link === row.binding_generation) return false;
        assertSameContext(row, { accountId, wallet, walletOwner: accounts.walletOwner(wallet), linkGeneration: row.binding_generation, bindingDigest: currentBindingDigest() });
        return holds() === true;
      });
    } catch { return false; }
  }
  return {
    get, create, reserve, mayCancelHandedOut, onlyRelinked,
    advance(id, state, revision) {
      transaction(db, () => {
        if (!update.run(state, iso(), id, revision).changes) fail('recovery_conflict');
      });
    },
    followStart(id, startId) {
      transaction(db, () => {
        if (!follow.run(startId, iso(), id).changes) fail('recovery_row_not_active');
      });
    },
    markTerminal(id) { transaction(db, () => { finish.run(iso(), id); }); },
    sweepTerminal(isTerminal) {
      transaction(db, () => {
        for (const row of pending.all()) if (isTerminal(operationOf(row))) finish.run(iso(), row.id);
      });
    },
  };
}

/**
 * Returns an admission callback that refuses startup holds and otherwise reads both reserved ids. A held purchase with a
 * recovery row stays held, but its release passes while `provenUnfetched(operationId)` is true, and a `cancel` of its handed-out
 * payment passes while the descriptor's `mayCancelHeld(args)` is true. The gate writes nothing for that cancel, and the hold stays.
 * After a new link of the same wallet the descriptor's `relinkDecision(args)` may answer for a `cancel` with an object, which the
 * gate returns, and its `mayRecheckRelinked(args)` lets the `protocolRecheck` of a paid purchase pass, each also after a restart.
 * Neither reserves anything.
 */
export function createRecoveryGate({ descriptor, held, provenUnfetched }) {
  return args => {
    const cause = held.get(args?.operationId);
    if (cause === 'recovery_row_missing') throw rowMissing();
    if (args?.effect === 'cancel') {
      const decision = descriptor.relinkDecision?.(args);
      if (decision) return decision;
    }
    if (args?.effect === 'protocolRecheck' && descriptor.mayRecheckRelinked?.(args) === true) return undefined;
    if (cause && args.effect === 'cancel' && descriptor.mayCancelHeld?.(args) === true) return undefined;
    if (held.has(args?.operationId) && !releases(args.effect, args.operationId, provenUnfetched)) throw new OperationError('recovery_held', RESTART_HELD_TEXT, { cause });
    return descriptor.reserveEffectIds(args);
  };
}

/** Subscribes to final status changes and returns the unsubscribe function. Startup repairs failed writes. */
export function watchClosings({ ops, rows, logger }) {
  return ops.onTransition(operation => {
    if (!isRecoveryTerminal(operation)) return;
    try { rows.markTerminal(operation.id); }
    catch (error) { logger.warn('purchase_recovery_close_failed', { operationId: operation.id, cause: error.code }); }
  });
}

function retainedLane(row) {
  let request;
  try { request = JSON.parse(Buffer.from(row.request_bytes).toString()); }
  catch { return null; }
  const network = request?.network, chainIdentity = request?.transaction?.content?.chainIdentity;
  return text(network) && text(chainIdentity) ? walletLane({ network, chainIdentity, address: row.wallet }) : null;
}
const stageOf = stage => typeof stage === 'string' && stage.length <= STAGE_LIMIT ? stage : null;

/** Builds the descriptor's two local readers. They return bounded summaries and propagate database errors. */
export function createRecoveryReaders({ db, accounts }) {
  const purchase = db.prepare("SELECT account_id, terms, terms_hash, state, status FROM operations WHERE id = ? AND kind = 'purchase'");
  const delivery = db.prepare(`SELECT delivery_id, state, request_hash, start_record_id, request_bytes, wallet
    FROM agreement_create_deliveries WHERE operation_id = ?`);
  const events = db.prepare('SELECT seq, at, type FROM operation_events WHERE operation_id = ? ORDER BY seq LIMIT ?');
  const stages = db.prepare(`SELECT seq, kind,
    CASE WHEN json_type(body, '$.stage') = 'text' THEN json_extract(body, '$.stage') END AS stage FROM agreement_create_events
    WHERE delivery_id = (SELECT delivery_id FROM agreement_create_deliveries WHERE operation_id = ?) ORDER BY seq LIMIT ?`);
  function readRetainedPurchase(operationId) {
    const row = validRecoveryId(operationId) && purchase.get(operationId);
    if (!row) return null;
    const operation = operationOf(row), wallet = operation.terms?.buyer?.wallet;
    const stored = delivery.get(operationId);
    return { operationId, accountId: row.account_id, wallet, walletOwner: text(wallet) ? accounts.walletOwner(wallet) : null,
      linkGeneration: text(wallet) ? accounts.walletLinkGeneration(wallet) : null, status: row.status,
      stage: stageOf(operation.state?.protocol?.stage), recoveryTerminal: isRecoveryTerminal(operation), termsHash: row.terms_hash,
      delivery: stored ? { id: stored.delivery_id, state: stored.state, requestHash: stored.request_hash,
        startRecordId: stored.start_record_id, lane: retainedLane(stored) } : null };
  }
  function readPurchaseHistory(operationId) {
    if (!validRecoveryId(operationId)) return { operationEvents: [], deliveryEvents: [], truncated: false };
    const operationEvents = events.all(operationId, HISTORY_READ_LIMIT + 1);
    const deliveryEvents = stages.all(operationId, HISTORY_READ_LIMIT + 1);
    const truncated = Math.max(operationEvents.length, deliveryEvents.length) > HISTORY_READ_LIMIT;
    return { operationEvents: operationEvents.slice(0, HISTORY_READ_LIMIT), truncated,
      deliveryEvents: deliveryEvents.slice(0, HISTORY_READ_LIMIT).map(event => ({ ...event, stage: stageOf(event.stage) })) };
  }
  return { readRetainedPurchase, readPurchaseHistory };
}

/** Reads one reservation locally. Throws OperationError on changed context, a stale revision or a failed lane read. */
export async function recoverPurchaseSession({ operationId, descriptor, journal, db, now = Date.now }) {
  if (!validRecoveryId(operationId)) fail('invalid_request');
  const rows = createRecoveryRows({ db, now }), row = rows.get(operationId);
  if (!row) fail('recovery_row_missing');
  if (row.state === 'terminal') return { operationId, state: 'terminal' };
  const retained = descriptor.readRetainedPurchase(operationId);
  if (!retained) fail('not_found');
  assertSameContext(row, { ...retained, bindingDigest: descriptor.currentBindingDigest() });
  rows.advance(operationId, 'recovering', row.revision);
  const { operationEvents, deliveryEvents, truncated } = descriptor.readPurchaseHistory(operationId);
  const { status, stage, delivery } = retained;
  let record;
  if (delivery?.lane) {
    try { record = await createLaneView({ journal }).get(delivery.lane); }
    catch (cause) { throw new OperationError('recovery_readback_failed', 'wallet journal read failed', undefined, { cause }); }
  }
  const state = retained.recoveryTerminal ? 'terminal' : 'recovered';
  rows.advance(operationId, state, row.revision + 1);
  return { operationId, state, outcome: { status, stage, delivery: delivery?.state ?? null, laneStage: stageOf(record?.stage),
    finished: Boolean(record?.anchorReceipt && record.observation), operationEvents: operationEvents.length,
    deliveryEvents: deliveryEvents.length, truncated } };
}

/** Holds all unfinished purchases before the first readback. Returns counts and rejects on database failure. */
export async function recoverAtStartup({ descriptor, journal, db, held, logger, now }) {
  const rows = createRecoveryRows({ db, now });
  const pending = db.prepare(`SELECT id, status, terms, state FROM operations WHERE kind = 'purchase'
    AND status NOT IN (${finalStatuses.map(() => '?').join(',')}) ORDER BY created_at, id`).all(...finalStatuses)
    .filter(row => !isRecoveryTerminal(operationOf(row)));
  for (const { id } of pending) held.set(id, 'recovery_pending');
  const counts = { recovered: 0, refused: 0, missingRow: 0 };
  for (const { id: operationId } of pending) {
    try {
      const result = await recoverPurchaseSession({ operationId, descriptor, journal, db, now });
      held.set(operationId, 'recovery_readback_only');
      logger.info('purchase_recovery_readback', result);
      counts.recovered++;
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      held.set(operationId, error.code);
      logger.warn(error.code, { operationId });
      if (error.code === 'recovery_row_missing') counts.missingRow++;
      else counts.refused++;
    }
  }
  rows.sweepTerminal(isRecoveryTerminal);
  return counts;
}
