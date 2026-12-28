import { randomBytes } from 'node:crypto';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { OperationError } from '../operations.mjs';
import { transaction } from '../store/database.mjs';
import { relayRecord, savedGrant } from '../wallet/relay-record.mjs';
import { paymentHandedOut } from '../wallet/payment-handout-mark.mjs';
import { sha256Hex } from '../util/ids.mjs';
import { isDeepStrictEqual } from 'node:util';
import { CLOSED_PURCHASE_STATUSES } from '../portal/agreement-create-delivery.mjs';
import { createLaneView, walletLane } from '../portal/agreement-create-lane.mjs';
import { PURCHASE_SERVICE_ACTIVE, SESSION_BEGIN_ACTIONS } from './activation-seams.mjs';
import { purchasePathHeld } from './purchase-hold.mjs';
import { PAYMENT_OPEN_STATUSES, restartHeldText, earlierVersionText } from './purchase-refusals.mjs';
import { REPORTED_HASH_SQL } from './restart-payment-cancel.mjs';

/** The durable states of a purchase reservation, including the final write fence. */
export const RECOVERY_STATES = Object.freeze(['active', 'recovering', 'recovered', 'terminal']);
const OPEN_STATES = ['active', 'recovered'];
const ID_BYTES = 16, HISTORY_READ_LIMIT = 256, STAGE_LIMIT = 64, MAX_OPERATION_ID = 128;
const GATED_EFFECTS = [...PURCHASE_SERVICE_ACTIVE.filter(name => name !== 'prepare'), ...SESSION_BEGIN_ACTIONS];
const CLOSED_BUT_ACTIONABLE = ['settled_verified', 'cancelled'];
const finalStatuses = [...CLOSED_PURCHASE_STATUSES].filter(status => !CLOSED_BUT_ACTIONABLE.includes(status));
const fail = (code, cause) => { throw new OperationError(code, code, cause ? { cause } : undefined); };
const newId = () => randomBytes(ID_BYTES).toString('base64url');
const text = value => typeof value === 'string' && value.length > 0;
/** Returns whether an operation id fits the recovery lookup limit. */
export function validRecoveryId(id) { return text(id) && id.length <= MAX_OPERATION_ID; }
const operationOf = row => ({ status: row.status, terms: JSON.parse(row.terms), state: JSON.parse(row.state) });
/** Returns the refusal of a purchase without a recovery row. Only `prepare` writes a row, so such a purchase is older than that. */
export const rowMissing = () => new OperationError('recovery_held', earlierVersionText({ held: purchasePathHeld(), canDecline: false }), { cause: 'recovery_row_missing' });

/** Returns a digest stable across connections. Invalid binding fields fail canonicalization. */
export function bindingDigestOf({ profile, recordDigest, local: { endpoint, transportAuthority } }) {
  return sha256Hex(canonicalize({ profile, recordDigest, endpoint, transportAuthority }));
}

const CHAIN_HEX = /^[0-9a-f]{64}$/;
/** The time allowed for one observation of the node binding. */
export const BINDING_DEADLINE_MS = 10_000;
/** Returns whether saved purchase terms name the given network and chain identity and match their saved digest. */
export function savedChainMatches(terms, termsHash, { network, chainIdentity } = {}) {
  if (!terms || typeof terms !== 'object' || Array.isArray(terms)) return false;
  if (!text(network) || typeof chainIdentity !== 'string' || !CHAIN_HEX.test(chainIdentity)) return false;
  if (!text(termsHash) || contentHash(terms) !== termsHash) return false;
  return terms.network === network && terms.domain?.network === network && terms.domain?.chainIdentity === chainIdentity;
}

// The exact closing question carries the proof only for its synchronous close or finish.
const closeProofs = new WeakMap();

/** Proves the server's chain for one held payment. Each reader checks its own copy of the saved terms. */
export async function proveRestartPayment(held, { id, terms_hash: termsHash }, { chain, observeChain, cancelReads }) {
  const pins = { network: chain.network, chainIdentity: chain.pinnedIdentity };
  const control = new AbortController(), { signal } = control;
  const timer = setTimeout(() => control.abort(), BINDING_DEADLINE_MS);
  cancelReads?.add(control);
  try {
    const aborted = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const proven = await Promise.race([observeChain(signal), aborted]);
    signal.throwIfAborted();
    if (!proven) return null;
  } catch (error) {
    if (!signal.aborted && ['identity_mismatch', 'conflicting_identity', 'transport_mismatch'].includes(error?.code)) return null;
    throw new OperationError('recovery_held', 'The check of the node did not finish. Try again. Do not pay again.', { cause: 'recovery_binding_changed' });
  } finally {
    clearTimeout(timer);
    cancelReads?.delete(control);
  }
  function matches(operation) {
    if (held.get(id) !== 'recovery_binding_changed' || operation.id !== id || operation.terms_hash !== termsHash) return false;
    try { return savedChainMatches(JSON.parse(operation.terms), termsHash, pins); }
    catch { return false; }
  }
  function close(action, input) {
    closeProofs.set(input, matches);
    try { return action(input); } finally { closeProofs.delete(input); }
  }
  return { matches, close };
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
  if (current.bindingDigest !== row.startup_binding_digest && !closeProofs.get(current.closeInput)?.(current.operation)) {
    fail('recovery_binding_changed');
  }
}

// The release signs and sends nothing, so it alone may pass for a purchase whose request is proven never fetched.
const releases = (effect, operationId, provenUnfetched) => {
  try { return effect === 'retireUnsentAgreementPlan' && provenUnfetched?.(operationId) === true; } catch { return false; }
};

/**
 * Returns transactional reservation and revision methods. Conflicts throw OperationError and database errors propagate. `create`
 * writes the one row of a purchase that `prepare` saves, in the caller's transaction; `reserve` reads it and never writes one. With
 * `provenUnfetched(operationId)` true, `reserve` lets `retireUnsentAgreementPlan` pass on a row that is not active, and past a
 * changed wallet link while no payment was handed out. It reads that row and does not write it. `onlyRelinked(args, holds)`
 * says whether the row is active or recovered and differs from the present state in its wallet link and in nothing else, the ids of
 * the delivery and its Start included, and `holds()`, read in the same transaction, is true. It writes nothing, and any doubt
 * answers false.
 */
export function createRecoveryRows({ db, now = Date.now, provenUnfetched }) {
  const iso = () => new Date(now()).toISOString();
  const byId = db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?');
  const get = id => byId.get(id);
  const purchase = db.prepare("SELECT account_id, terms FROM operations WHERE id = ? AND kind = 'purchase'");
  const delivery = db.prepare('SELECT delivery_id, start_record_id FROM agreement_create_deliveries WHERE operation_id = ?');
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
      const unfetched = releases(effect, operationId, provenUnfetched);
      const releasable = unfetched && !paymentHandedOut(db, operationId) && relayRecord(db, operationId, 'pay', { at: now() }).lane === 'unsigned';
      assertSameContext(row, { accountId, wallet, walletOwner, effect, linkGeneration: releasable ? row.binding_generation : linkGeneration, bindingDigest: currentBindingDigest() });
      if ((unfetched || row.state !== 'active') && !releasable) fail('recovery_held', row.state);
      return { startId: row.start_id, deliveryId: row.delivery_id };
    });
  }
  function onlyRelinked({ operationId, accountId, wallet, accounts, currentBindingDigest }, holds) {
    try {
      return transaction(db, () => {
        const row = get(operationId), link = accounts.walletLinkGeneration(wallet), stored = delivery.get(operationId);
        if (!OPEN_STATES.includes(row?.state) || !row.binding_generation || !link || link === row.binding_generation) return false;
        assertSameContext(row, { accountId, wallet, walletOwner: accounts.walletOwner(wallet), linkGeneration: row.binding_generation, bindingDigest: currentBindingDigest(),
          delivery: stored && { id: stored.delivery_id, startRecordId: stored.start_record_id } });
        return holds() === true;
      });
    } catch { return false; }
  }
  return {
    get, create, reserve, onlyRelinked,
    /** Whether the purchase has a row and its wallet still has that row's account and link. */
    linkCurrent(id, accounts) {
      const row = get(id);
      return Boolean(row) && accounts.walletOwner(row.wallet) === row.account_id && accounts.walletLinkGeneration(row.wallet) === row.binding_generation;
    },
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
 * recovery row stays held, but its release passes while `provenUnfetched(operationId)` is true. After a new link of the same
 * wallet the descriptor's `relinkDecision(args)` may answer for a `cancel` with an object, which the gate returns, and its
 * `mayRecheckRelinked(args)` lets the `protocolRecheck` of a paid purchase pass when the caller marks it `plain`, each also after
 * a restart. `mayRecheckBindingChanged(args)` lets the `protocolRecheck` of a paid purchase whose node was changed pass when it is
 * marked `plain` or `resume`. None of them reserves anything. Every other `protocolRecheck` is decided like every other effect.
 */
export function createRecoveryGate({ descriptor, held, provenUnfetched }) {
  return (args, marks) => {
    const cause = held.get(args?.operationId);
    if (cause === 'recovery_row_missing') throw rowMissing();
    if (args?.effect === 'cancel') {
      const decision = descriptor.relinkDecision?.(args);
      if (decision) return decision;
    }
    if (args?.effect === 'protocolRecheck') {
      if (marks?.plain === true && descriptor.mayRecheckRelinked?.(args) === true) return undefined;
      if ((marks?.plain === true || marks?.resume === true) && descriptor.mayRecheckBindingChanged?.(args) === true) return undefined;
    }
    if (held.has(args?.operationId) && !releases(args.effect, args.operationId, provenUnfetched)) {
      throw restartRefusal(descriptor, args, cause);
    }
    return descriptor.reserveEffectIds(args);
  };
}

// The portal also checks the hold before returning saved Agreement progress. Reading the refusal reserves no IDs.
export function restartRefusal(descriptor, args, cause) {
  if (cause === 'recovery_row_missing') return rowMissing();
  const nodeChanged = cause === 'recovery_binding_changed' && descriptor.isNodeChangedReadback?.(args) === true;
  let proof;
  const checkCancel = !purchasePathHeld() && (nodeChanged || cause === 'recovery_readback_only');
  try { proof = descriptor.readRestartProof?.(args?.operationId, { checkCancel, nodeChanged }); } catch { proof = undefined; }
  return new OperationError('recovery_held', restartHeldText({ ...proof, nodeChanged }), { cause });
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

/**
 * Builds the descriptor's local readers. The first two return bounded summaries and propagate database errors. `readRestartProof`
 * says of a purchase whether a wallet fetched its Agreement request and whether a payment was handed out: true, false or null for
 * not known. It answers false only when what decides a release of the wallet says so: `releaseRecord` (the delivery's), `signedLane`
 * and `hasPayGrant`. Without them it never does.
 */
export function createRecoveryReaders({ db, accounts, releaseRecord, signedLane, hasPayGrant }) {
  const purchase = db.prepare("SELECT account_id, terms, terms_hash, state, status FROM operations WHERE id = ? AND kind = 'purchase'");
  const delivery = db.prepare(`SELECT delivery_id, state, request_hash, start_record_id, request_bytes, wallet
    FROM agreement_create_deliveries WHERE operation_id = ?`);
  const paymentRow = db.prepare('SELECT 1 FROM write_coordinates WHERE operation_id = ? LIMIT 1');
  // The hint only invites a request. Cancellation checks the nonce, journal and grant under both locks.
  const cancelRow = db.prepare(`SELECT r.state, r.wallet, r.binding_generation FROM purchase_session_recovery r
    JOIN operations o ON o.id = r.operation_id
    WHERE r.operation_id = ? AND r.account_id = ? AND r.state IN ('active', 'recovered')
      AND NOT EXISTS (SELECT 1 FROM returned_payment_reviews WHERE operation_id = o.id)
      AND NOT (${REPORTED_HASH_SQL})`);
  function cancelGrant(operationId, accountId) {
    const row = cancelRow.get(operationId, accountId), grant = savedGrant(db, operationId, 'pay');
    return grant?.lane_stage === 'signed' && grant.account_id === accountId && grant.wallet === row?.wallet && grant.issuer === 'handoff'
      && (grant.lease_hash === null || grant.lease_ended_at !== null) && grant.confirmed_hash === null ? row : undefined;
  }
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
  const orUnknown = read => { try { return read(); } catch { return null; } };
  function requestFetched(operationId, row) {
    const record = releaseRecord({ accountId: row.account_id, operationId });
    if (record?.complete !== true) return null;
    if (record.delivery === null || record.delivery?.state === 'issued') return false;
    if (record.delivery?.state === 'retired' && !delivery.get(operationId)) return null;
    return ['claimed', 'retired'].includes(record.delivery?.state) ? true : null;
  }
  function paymentHandedOut(operationId, { status }) {
    const lane = signedLane({ operationId, kind: 'pay' });
    if (lane !== 'unsigned' && lane !== 'signed') return null;
    if (paymentRow.get(operationId) || PAYMENT_OPEN_STATUSES.includes(status) || status === 'settled_verified') return true;
    return lane === 'unsigned' && hasPayGrant(db, operationId) === false ? false : null;
  }
  function readRestartProof(operationId, { checkCancel = false, nodeChanged = false } = {}) {
    const row = orUnknown(() => validRecoveryId(operationId) && purchase.get(operationId));
    if (!row) return { requestFetched: null, paymentHandedOut: null };
    const proof = { requestFetched: orUnknown(() => requestFetched(operationId, row)), paymentHandedOut: orUnknown(() => paymentHandedOut(operationId, row)) };
    if (checkCancel && proof.paymentHandedOut && ['payment_handoff', 'payment_uncertain'].includes(row.status) && orUnknown(() => {
      const grant = cancelGrant(operationId, row.account_id);
      return grant && (grant.state === 'recovered' || (nodeChanged && grant.state === 'active'))
        && paymentRow.get(operationId) && accounts.walletOwner(grant.wallet) === row.account_id
        && accounts.walletLinkGeneration(grant.wallet) === grant.binding_generation;
    })) proof.canCancelPayment = true;
    return proof;
  }
  return { readRetainedPurchase, readPurchaseHistory, readRestartProof };
}

// The code of an error as a log may name it. Its text can quote what was read, so it is never logged.
const codeOf = error => (typeof error?.code === 'string' && /^[\w-]{1,64}$/.test(error.code) ? error.code : 'unknown');

/**
 * Reads one reservation locally. Throws OperationError on changed context or a stale revision. A lane that cannot be read is
 * reported as unreadable in the outcome, and `logger` warns with the code of the error.
 */
export async function recoverPurchaseSession({ operationId, descriptor, journal, db, logger, now = Date.now, resume }) {
  if (!validRecoveryId(operationId)) fail('invalid_request');
  const rows = createRecoveryRows({ db, now }), row = rows.get(operationId);
  if (!row) fail('recovery_row_missing');
  if (row.state === 'terminal') return { operationId, state: 'terminal' };
  const retained = descriptor.readRetainedPurchase(operationId);
  if (!retained) fail('not_found');
  assertSameContext(row, { ...retained, bindingDigest: descriptor.currentBindingDigest() });
  // An explicit CREATE resume already holds the purchase and lane locks. Unlike startup
  // it must not change the revision until it saves the matching session result.
  if (resume) {
    const { delivery } = retained;
    // A retry can check the exact active row returned by the previous commit without advancing it again.
    const finishing = row.state === 'active' && isDeepStrictEqual(row, resume.savedRow);
    if ((!finishing && row.state !== 'recovered') || row.revision !== resume.revision || retained.status !== 'agreement_pending'
      || retained.recoveryTerminal || delivery?.state !== 'claimed' || delivery.startRecordId !== row.start_id
      || delivery.requestHash !== resume.requestHash || !delivery.lane) fail('recovery_conflict');
    const lane = await createLaneView({ journal }).get(delivery.lane);
    if (resume.paused() || !lane?.anchorReceipt || !isDeepStrictEqual(lane, resume.lane) || !isDeepStrictEqual(lane.anchorReceipt, resume.receipt)) fail('recovery_conflict');
    return transaction(db, () => {
      const current = descriptor.readRetainedPurchase(operationId);
      if (!isDeepStrictEqual(current, retained) || !isDeepStrictEqual(rows.get(operationId), row)) fail('recovery_conflict');
      const proof = descriptor.readRestartProof(operationId);
      if (proof.requestFetched !== true || proof.paymentHandedOut !== false) fail('recovery_held');
      resume.save(lane.anchorReceipt);
      if (!finishing) rows.advance(operationId, 'active', row.revision);
      return { operationId, state: 'active', row: rows.get(operationId) };
    });
  }
  rows.advance(operationId, 'recovering', row.revision);
  const { operationEvents, deliveryEvents, truncated } = descriptor.readPurchaseHistory(operationId);
  const { status, stage, delivery } = retained;
  let record, laneUnreadable = false;
  if (delivery?.lane) {
    try { record = await createLaneView({ journal }).get(delivery.lane); }
    catch (error) {
      laneUnreadable = true;
      logger?.warn('purchase_recovery_lane_unreadable', { operationId, code: codeOf(error) });
    }
  }
  const state = retained.recoveryTerminal ? 'terminal' : 'recovered';
  rows.advance(operationId, state, row.revision + 1);
  return { operationId, state, outcome: { status, stage, delivery: delivery?.state ?? null,
    laneStage: laneUnreadable ? 'unreadable' : stageOf(record?.stage),
    finished: laneUnreadable ? null : Boolean(record?.anchorReceipt && record.observation),
    operationEvents: operationEvents.length, deliveryEvents: deliveryEvents.length, truncated } };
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
      const result = await recoverPurchaseSession({ operationId, descriptor, journal, db, logger, now });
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
