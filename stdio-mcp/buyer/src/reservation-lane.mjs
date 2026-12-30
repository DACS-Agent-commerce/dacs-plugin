import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {reservationParts} from './fees.mjs';

const STAGES = ['anchor', 'payment'];
const MAX_ID_LENGTH = 256;
const INVALID = 'purchase_reservation_invalid';
const WITHHELD = 'purchase_budget_reconciliation_required';
const CONFLICT = 'purchase_reservation_key_conflict';
const CAP = 'purchase_budget_cap_exceeded';
const STALE = 'purchase_settlement_stale_evidence';
const BAD_REQUEST = 'purchase_settlement_invalid_request';
const UNPROVEN = 'purchase_release_unproven';
const RES_INVALID = 'purchase_resolution_invalid';
const RES_MISMATCH = 'purchase_resolution_mismatch';
const RES_PROOFS = {
  'abandoned-no-write': ['operatorId', 'assertedAt', 'intentId', 'key', 'stage', 'noDispatch'],
  'link-ledger-only': ['operatorId', 'assertedAt', 'key', 'stage', 'parts', 'ledgerRevision'],
  'replay-settlement': ['operatorId', 'assertedAt', 'key', 'stage', 'settlementId', 'retained', 'evidence'],
};
/** Settlement IDs with this prefix belong to the unsent Start release alone. */
export const UNSENT = 'unsent:';
/** Starts the ID of a move that a repeated reservation makes itself. The day follows it. */
const RESTART = 'restart:';
const TERMINAL = ['agreement_rejected', 'cancelled', 'expired'];
const HELD = ['pending', 'unsigned-authorized', 'signed', 'signed-held', 'dispatch-withheld'];
/** The members of each outcome kind besides `kind`. */
const OUTCOMES = {held: ['state'], unknown: [], executed: ['feeOs'], 'failed-unused': ['feeOs', 'evidence'],
  revoked: ['bindingClosedRevision', 'clientOperation']};
const ZERO = {priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n};
const RETRY_LATER = 'purchase_budget_clock_behind_retry_later';
const DAY_CHANGED = 'purchase_reservation_day_changed';
const LOCKED = 'purchase_budget_locked_reconcile_before_retry';
/** Refusals of a debit or a move that can pass on a later try. */
const PASSING = [CAP, LOCKED, RETRY_LATER, DAY_CHANGED, 'writes_stopped'];
const active = row => row.state === 'open' || row.state === 'linked';
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH;
const validOperator = v => typeof v === 'string' && v.length > 0 && v.length <= 128 && !/[\x00-\x1f\x7f-\x9f]/.test(v);
const validParts = v => plain(v) && Object.keys(v).length === 3 && ['priceOs', 'networkFeeOs', 'storageFeeOs'].every(k => typeof v[k] === 'bigint' && v[k] >= 0n);
function validUtc(v) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/.exec(v);
  if (!m) return false;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
const sameAudit = (a, b) => a.purchaseId === b.purchaseId && a.kind === b.kind && a.key === b.key &&
  a.stage === b.stage && a.operatorId === b.operatorId && a.assertedAt === b.assertedAt && isDeepStrictEqual(a.target, b.target);
const deriveRetained = (outcome, remaining) => outcome.kind === 'revoked' ? ZERO
  : {...remaining, networkFeeOs: outcome.feeOs, ...(outcome.kind === 'failed-unused' && {priceOs: 0n, storageFeeOs: 0n})};
const count = n => Number.isSafeInteger(n) && n >= 0;
const plain = v => !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const sameParts = (row, parts, field = 'parts') => Object.entries(parts).every(([name, value]) => row[field][name] === String(value));
const moved = (record, id) => record.moves.some(event => event.id === id);
const sameMove = (a, b) => a.key === b.key && a.moveId === b.moveId;
/** Whether the ledger took the settlement of this row. A row whose key, release or retained amounts do not match says nothing about them. */
const reachedLedger = (records, row) => row.key === stageKey(row.purchaseId, row.stage) &&
  records.some(r => r.key === row.key && r.settlements.some(event => event.id === row.settlementId &&
    event.released === row.release && sameParts(row, event.retained, 'retained')));
/** Whether this row belongs to the unsent Start release, which writes the prefix in both of its IDs. */
const isUnsentRelease = row => row.intentId.startsWith(UNSENT) && row.settlementId.startsWith(UNSENT);

const ASKED = 'protocol_wallet_anchor_intent', NOT_ISSUED = 'protocol_wallet_anchor_not_issued', RELEASE_REFUSED = 'protocol_wallet_anchor_release_refused';
const filled = v => typeof v === 'string' && v.length > 0;
/**
 * Whether a purchase's whole history proves that no order record was given out: it has no gap, and every order record that the client asked
 * for has its own later record of that, for the same address and Agreement hash. A refused release of the plan says nothing either way.
 * Any other event of this family, and any value that is missing or malformed, leaves it unproven.
 */
export function noneGivenOut(history) {
  const open = [];
  return Array.isArray(history) && history.every((event, n) => {
    const {seq, type, data} = event ?? {};
    if (seq !== n + 1 || !filled(type)) return false;
    if (!type.startsWith('protocol_wallet_anchor_') || type === RELEASE_REFUSED) return true;
    if (!filled(data?.logicalAddress) || !filled(data.agreementHash)) return false;
    const scope = JSON.stringify([data.logicalAddress, data.agreementHash]), at = open.indexOf(scope);
    if (type === ASKED) return open.push(scope) > 0;
    return type === NOT_ISSUED && at >= 0 && open.splice(at, 1).length === 1;
  }) && open.length === 0;
}

/** Whether the journal's entry of a purchase leaves open that its order record or its payment was given out: every state but `approved`. No entry says nothing. */
export const isEntryIssued = ({entries}, purchaseId) => ['agreementAnchor', 'payment'].some(write => ![undefined, 'approved'].includes(entries[purchaseId]?.[write]));

function refuse(code = INVALID, cause) {
  throw Object.assign(new Error(code, {cause}), {code});
}
/** Refuses reconciliation required, naming the stage (null for the whole purchase) and the reason for the inventory at open. */
function withhold(stage, reason) {
  throw Object.assign(new Error(WITHHELD), {code: WITHHELD, stage, reason});
}
function stageKey(purchaseId, stage) {
  return JSON.stringify([purchaseId, stage]);
}
function inputs(request, ...ids) {
  if (!request || Object.getPrototypeOf(request) !== Object.prototype || !ids.every(id => validId(request[id]))) refuse();
  return request;
}
function validBinding(stage, binding) {
  return validId(binding.operationId) && validId(binding.reservedWriteId) &&
    (stage !== 'payment' || /^dem-transfer:[^:]+:[0-9]+$/.test(binding.reservedWriteId));
}
function sameBinding(a, b) {
  return a?.operationId === b.operationId && a?.reservedWriteId === b.reservedWriteId;
}

// A purchase can recover missing debits and unfinished moves. A finished move that the ledger lacks shows an older ledger, because a move is
// marked done only after the ledger file held it. It holds the purchase for every caller. No exception grants coverage.
// Every settled ledger event needs its `done` settlement intent, and every `done` intent its event; `settling` admits a matching open one for completion.
function compare(view, records, purchaseId, {parts, moveId, settling, completingAudit} = {}) {
  const stages = {};
  const pending = [];
  const untaken = [];
  let missing = false;
  const rows = view.reservations.filter(r => r.purchaseId === purchaseId);
  const settled = view.settlementIntents.filter(i => i.purchaseId === purchaseId);
  const {resolutionAudit: auditRows = []} = view;
  if (!Array.isArray(auditRows)) withhold(null, 'pending resolution audit');
  const pendingAudits = auditRows.filter(a => a?.purchaseId === purchaseId && a.state === 'pending');
  for (const a of pendingAudits) {
    const matched = a.kind === 'replay-settlement' && STAGES.includes(a.stage) && a.key === stageKey(purchaseId, a.stage) &&
      validOperator(a.operatorId) && validUtc(a.assertedAt) && validId(a.target?.settlementId) && !a.target.settlementId.startsWith(UNSENT) &&
      pendingAudits.filter(b => b.key === a.key).length === 1 &&
      settled.filter(i => i.state === 'open' && i.key === a.key && i.stage === a.stage && i.settlementId === a.target.settlementId).length === 1;
    if (!completingAudit || !matched) withhold(STAGES.includes(a.stage) ? a.stage : null, 'pending resolution audit');
  }
  if (rows.some(r => r.binding && !active(r))) withhold(null, 'binding on a closed reservation');
  if (settled.some(i => i.state === 'open' && isUnsentRelease(i) && !settling?.(i))) withhold(null, 'unsent release pending');
  // A settlement that was started and never reached the ledger holds the whole purchase for every caller. An unsent release finishes its own rows.
  const unfinished = settled.find(i => i.state === 'open' && !isUnsentRelease(i) && !reachedLedger(records, i));
  if (unfinished) withhold(unfinished.stage, 'settlement intent absent from history');
  for (const stage of STAGES) {
    const key = stageKey(purchaseId, stage);
    const record = records.find(r => r.key === key);
    const intents = rows.filter(r => active(r) && r.stage === stage);
    const [intent] = intents;
    // A new try carries the amounts of the current reservation and of every refused or abandoned one.
    if (parts && rows.some(r => r.stage === stage && (r === intent || r.state === 'closed-refused' || r.state === 'abandoned-no-write') && !sameParts(r, parts[stage]))) refuse(CONFLICT);
    if (intents.length > 1 || (intent && (intent.key !== key || !validId(intent.intentId)))) withhold(stage, 'reservation intent mismatch');
    if (intent && view.reservations.some(r => r !== intent && r.intentId === intent.intentId)) withhold(stage, 'reservation intent mismatch');
    if (intent?.binding && (!record || !validBinding(stage, intent.binding) ||
        view.reservations.some(r => r !== intent && sameBinding(r.binding, intent.binding))))
      withhold(stage, record ? 'binding incomplete or duplicated' : 'intent without record');
    if (record) {
      if (!intent) withhold(stage, 'record without intent');
      if (record.purchaseId !== purchaseId || record.stage !== stage || !sameParts(intent, record.parts)) withhold(stage, 'amounts differ');
      if (record.settlements.some(event => !settled.some(i => i.key === key && i.settlementId === event.id && i.release === event.released &&
          sameParts(i, event.retained, 'retained') && (i.state === 'done' || (i.state === 'open' && settling?.(i))))))
        withhold(stage, 'settlement without journal entry');
    } else if (intent) {
      if (!parts || intent.state !== 'open') withhold(stage, 'intent without record');
      missing = true;
    }
    // A ledger older than the journal shows a settled stage as still reserved, and a done row under another key or values does not match it.
    if (settled.some(i => i.stage === stage && i.state === 'done' && !reachedLedger(records, i)))
      withhold(stage, 'settlement absent from history');
    const moves = view.moves.filter(m => m.key === key);
    const notTaken = moves.filter(m => !record || !moved(record, m.moveId));
    if (moves.some(m => !intent || m.stage !== stage) ||
        notTaken.some(m => m.state === 'done') ||
        record?.moves.some(event => !moves.some(m => m.moveId === event.id))) withhold(stage, 'move without journal entry');
    untaken.push(...notTaken);
    const open = moves.filter(m => m.state === 'open');
    // A move goes on when the ledger took all but one of a stage's open rows. The check below decides about that one.
    if (open.length > 1 && (!moveId || open.filter(m => notTaken.includes(m)).length > 1)) withhold(stage, 'move without journal entry');
    pending.push(...open);
    stages[stage] = {key, intent, record};
  }
  const lost = untaken.find(m => m.state === 'open' && (!moveId || m.moveId !== moveId + ':' + m.stage));
  if (!missing && lost) withhold(lost.stage, 'move absent from history');
  return {stages, pending, untaken};
}

/** Whether `outcome` is one exact outcome form; a revocation cannot name a revision above the caller's. */
function validOutcome(outcome, expectedRevision) {
  const members = plain(outcome) && Object.hasOwn(OUTCOMES, outcome.kind) && OUTCOMES[outcome.kind];
  if (!members || Object.keys(outcome).length !== members.length + 1 || !members.every(m => Object.hasOwn(outcome, m))) return false;
  const {kind, state, feeOs, evidence, bindingClosedRevision: closed} = outcome;
  if (kind === 'held') return HELD.includes(state);
  if (kind === 'revoked') return count(closed) && closed <= expectedRevision && outcome.clientOperation === 'cancelled';
  return kind === 'unknown' || (typeof feeOs === 'bigint' && feeOs >= 0n && (kind === 'executed' || (!!evidence && typeof evidence === 'object')));
}
function settlementRequest(request) {
  const {purchaseId, stage, settlementId, outcome, historySeq, expectedRevision} = plain(request) ? request : {};
  if (Object.keys(request ?? {}).length !== 6 || !validId(purchaseId) || !STAGES.includes(stage) || !validId(settlementId) ||
      settlementId.startsWith(UNSENT) || !count(historySeq) || !count(expectedRevision) || !validOutcome(outcome, expectedRevision)) refuse(BAD_REQUEST);
  return request;
}
function resolutionRequest(request) {
  const {purchaseId, kind, proof} = plain(request) ? request : {};
  const members = typeof kind === 'string' && Object.hasOwn(RES_PROOFS, kind) && RES_PROOFS[kind];
  if (!members || Object.keys(request).length !== 3 || !validId(purchaseId) || !plain(proof) ||
      Object.keys(proof).length !== members.length || !members.every(m => Object.hasOwn(proof, m)) ||
      !validOperator(proof.operatorId) || !validUtc(proof.assertedAt) || typeof proof.key !== 'string' || !proof.key.length ||
      !STAGES.includes(proof.stage)) refuse(RES_INVALID);
  if (kind === 'abandoned-no-write' && (!validId(proof.intentId) || proof.noDispatch !== true)) refuse(RES_INVALID);
  if (kind === 'link-ledger-only' && (!validParts(proof.parts) || !count(proof.ledgerRevision))) refuse(RES_INVALID);
  if (kind === 'replay-settlement' && (!validId(proof.settlementId) || !validParts(proof.retained))) refuse(RES_INVALID);
  return request;
}

function newIntent(purchaseId, stage, key, amounts) {
  const parts = Object.fromEntries(Object.entries(amounts).map(([name, amount]) => [name, String(amount)]));
  return {intentId: randomUUID(), purchaseId, stage, key, parts, state: 'open'};
}

/**
 * Reserve and roll over a purchase under the wallet lock. Mutations resolve after the
 * journal commit. Coverage checks are synchronous and throw on missing or stale authority.
 * settleStage, releaseUnsentStart, reconcileAtOpen and resolveMismatch run one at a time in
 * call order and always return a promise; they write the journal only through the live owner.
 */
export function createReservationLane(options) {
  const {ledger, journal} = options;
  for (const name of ['clock', 'isVerifiedEvidence', 'currentHistorySeq', 'readUnsentStart', 'stopCheck']) {
    if ((name === 'clock' || Object.hasOwn(options, name)) && typeof options[name] !== 'function') refuse();
  }
  const registry = new Map();
  function requireOwner(owner) {
    if (!journal.isLive(owner)) refuse('purchase_lane_owner_required');
  }
  function inspect(purchaseId, recovery) {
    return compare(journal.liveView(), ledger.keyedAll(), purchaseId, recovery);
  }
  function write(owner, edit, additions = []) {
    const {revision, reservations} = journal.liveView();
    return journal.updateUnderOwner(owner, doc => {
      doc.reservations ??= [];
      doc.moves ??= [];
      // Another call under this owner may have queued the same intent first. The live view also has those of moved purchases.
      if (additions.some(a => [...doc.reservations, ...reservations].some(r => active(r) && r.key === a.key))) refuse(CONFLICT);
      if (doc.revision !== revision) refuse('purchase_journal_conflict');
      edit(doc);
    });
  }
  /**
   * After a refused debit or move: closes the intent of each stage without a debit and, in the same save, takes back the
   * move of the other stage that this reservation asked for. A move the ledger has taken stays. Then throws the refusal.
   */
  async function closeRefused(owner, stages, error, key) {
    try {
      if (key && ledger.keyed(key)) refuse(WITHHELD, error);
      const records = ledger.keyedAll(), own = Object.values(stages), absent = own.filter(s => !records.some(r => r.key === s.key));
      const untaken = row => row.state === 'open' && row.moveId.startsWith(RESTART) && own.some(s => s.key === row.key) &&
        records.some(r => r.key === row.key && !moved(r, row.moveId));
      await write(owner, doc => {
        doc.moves = doc.moves.filter(row => !untaken(row));
        for (const row of doc.reservations) {
          if (row.state === 'open' && absent.some(s => s.intent.intentId === row.intentId && s.key === row.key)) {
            row.state = 'closed-refused';
            row.code = error.code;
          }
        }
      });
    } catch (cause) {
      if (cause.code === 'purchase_journal_commit_uncertain') throw cause;
      refuse(WITHHELD, cause);
    }
    throw error;
  }
  /** Today's date. Refuses while the clock is behind a day one of the stages is charged to. */
  function todayFor(stages) {
    const today = options.clock().toISOString().slice(0, 10);
    if (STAGES.some(stage => stages[stage].record?.day > today)) refuse(RETRY_LATER);
    return today;
  }
  async function reserveForPurchase(owner, request) {
    requireOwner(owner);
    const {purchaseId, priceOs, storageReserveOs} = inputs(request, 'purchaseId');
    if (typeof priceOs !== 'bigint' || priceOs <= 0n || typeof storageReserveOs !== 'bigint' || storageReserveOs < 0n) refuse();
    const parts = reservationParts(priceOs, storageReserveOs);
    const {stages, pending} = inspect(purchaseId, {parts});
    let day = todayFor(stages);
    const additions = [];
    let need = 0n;
    for (const stage of STAGES) {
      const row = stages[stage];
      if (!ledger.keyed(row.key)) for (const amount of Object.values(parts[stage])) need += amount;
      if (!row.intent) {
        row.intent = newIntent(purchaseId, stage, row.key, parts[stage]);
        additions.push(row.intent);
      }
    }
    // Both debits of a purchase are on one day. After a restart the saved one may be on an earlier day: it moves first, if both fit.
    // It may leave a day that takes no new debit. A ledger that lost the day, or cannot be read, has refused in `inspect`.
    const moveId = RESTART + day, due = need ? dueMoves(stages, moveId, day) : [];
    checkFits(purchaseId, stages, due, day, need);
    if (STAGES.some(s => stages[s].intent.state === 'open')) ledger.checkDebitLock();
    if (additions.length) await write(owner, doc => { doc.reservations.push(...additions); }, additions);
    if (need && (due.length || pending.length)) {
      try { await moveToToday(owner, {purchaseId, moveId}, {parts, need}); } catch (error) {
        if (PASSING.includes(error.code)) return closeRefused(owner, stages, error);
        throw error;
      }
    }
    requireOwner(owner);
    // Midnight may have passed during the move. The missing debit joins the one that moved.
    if (due.length) ({day} = ledger.keyed(due[0].key));
    /** Charges the day that was checked. After midnight the ledger writes nothing, and the new day is checked first. A second change refuses. */
    const debit = (key, amounts) => {
      // The stop may have come while the rows or the first debit were saved.
      const charge = () => { if (options.stopCheck?.()) refuse('writes_stopped'); return ledger.reserveKeyed(key, amounts, 'purchase', day); };
      try { return charge(); } catch (error) { if (error.code !== DAY_CHANGED) throw error; }
      day = todayFor(stages);
      ledger.check(need, 'purchase', day);
      return charge();
    };
    const pair = {};
    for (const stage of STAGES) {
      const {record, key} = stages[stage];
      try {
        // An unlinked debit may be left from a call whose save failed. The ledger counts it once and saves it again.
        pair[stage] = stages[stage].intent.state === 'linked' ? record : debit(key, parts[stage]);
      } catch (error) {
        // A taken lock and a stop also refuse to save a debit again that is already there. That debit stays as it is.
        if (PASSING.includes(error.code) || error.code === CONFLICT) return closeRefused(owner, stages, error, [LOCKED, 'writes_stopped'].includes(error.code) ? undefined : key);
        throw error;
      }
    }
    if (STAGES.some(s => stages[s].intent.state === 'open')) await write(owner, doc => {
      for (const row of doc.reservations) {
        if (row.purchaseId === purchaseId && row.state === 'open') {
          row.state = 'linked';
          row.ledgerRevision = pair[row.stage].revision;
        }
      }
    });
    return pair;
  }

  /** The moves that bring the purchase to today. */
  function dueMoves(stages, moveId, today) {
    const due = [];
    for (const stage of STAGES) {
      const {key, record} = stages[stage];
      if (!record) continue;
      const id = moveId + ':' + stage;
      if (!record.released && record.day < today && !moved(record, id)) due.push({key, stage, moveId: id, state: 'open'});
    }
    return due;
  }
  /**
   * An intent is linked or bound, a move is marked done, or an intent is left open alone after a refused second debit, a refused move, or a
   * lock during the repeated save, only after the ledger file held that debit, and no record is ever removed. One that the ledger lacks
   * therefore shows a missing or older ledger file. Its totals are too low, so no debit is added and none moves to another day. The one
   * exception for a row left open alone is an unbound payment beside an order record that a person gave up as never written: the order record
   * is debited first, so neither had a debit. Beside a refused order record the payment still counts.
   */
  function requireCurrentLedger() {
    const records = ledger.keyedAll(), {reservations, moves} = journal.liveView();
    const lacks = (key, moveId) => !records.some(r => r.key === key && (!moveId || moved(r, moveId)));
    const loneOpen = row => row.state === 'open' &&
      !reservations.some(other => other.purchaseId === row.purchaseId && other.stage !== row.stage &&
        (active(other) || (row.stage === 'payment' && other.state === 'abandoned-no-write')));
    if (reservations.some(row => active(row) && (row.state === 'linked' || row.binding || loneOpen(row)) && lacks(row.key)) ||
        moves.some(m => m.state === 'done' && lacks(m.key, m.moveId))) {
      throw Object.assign(new Error('the spend ledger is missing or older than the purchase journal and lacks a reserved purchase or a finished move; ' +
        'nothing more can be reserved until the current ledger file is put back'), {code: WITHHELD, step: 'older-ledger'});
    }
  }
  /** What moves, and `need` more, must fit `today` like a new purchase, in every counted ledger. A purchase that counts today keeps its place. */
  function checkFits(purchaseId, stages, due, today, need = 0n) {
    const held = due.flatMap(m => Object.values(stages[m.stage].record.remaining));
    if (!due.length && !need) return;
    requireCurrentLedger();
    ledger.check(held.reduce((sum, amount) => sum + amount, need), 'purchase', today, purchaseId);
  }
  /**
   * Move a purchase charged to an earlier day to today. Only the ledger's record makes a move done: a saved move
   * the ledger never took is asked for again, or withdrawn if the stage is charged today. A saved move it did take
   * is marked done in the same commit that saves new rows, so a stop never leaves a stage with two open rows.
   * With `parts` and `need`, the one debit of a purchase whose other debit is missing moves, if both fit today.
   */
  async function moveToToday(owner, request, {parts, need, repeat = false} = {}) {
    requireOwner(owner);
    const {purchaseId, moveId} = inputs(request, 'purchaseId', 'moveId');
    const {stages, pending, untaken} = inspect(purchaseId, {parts, moveId});
    const today = todayFor(stages);
    const due = dueMoves(stages, moveId, today);
    // Before a move is saved.
    checkFits(purchaseId, stages, due, today, need);
    const withdrawn = untaken.filter(row => !due.some(m => sameMove(m, row)));
    const added = due.filter(m => !pending.some(row => sameMove(row, m)));
    const taken = pending.filter(row => !untaken.includes(row));
    const markDone = (doc, done) => {
      for (const row of doc.moves) if (done.some(m => sameMove(m, row))) row.state = 'done';
    };
    // The call that moved these may have failed to save the ledger. A move counts as done only once that is on disk.
    if (taken.length) ledger.saveAgain();
    if (withdrawn.length || added.length || taken.length) await write(owner, doc => {
      doc.moves = doc.moves.filter(row => !withdrawn.some(m => sameMove(m, row)));
      markDone(doc, taken);
      doc.moves.push(...added);
    });
    requireOwner(owner);
    for (const m of due) {
      try { ledger.rollover(m.key, m.moveId, today); } catch (error) {
        if (error.code !== DAY_CHANGED || repeat) throw error;
        // Midnight passed and nothing has moved: check the new day before asking for the saved rows again. A second change refuses.
        return moveToToday(owner, request, {parts, need, repeat: true});
      }
    }
    if (due.length) await write(owner, doc => markDone(doc, due));
  }
  const rolloverIfDue = (owner, request) => moveToToday(owner, request);

  function coveredPair(purchaseId) {
    const {stages} = inspect(purchaseId);
    if (!STAGES.every(s => stages[s].record)) refuse();
    return stages;
  }
  function coverage(request) {
    journal.liveView();
    const {purchaseId, stage} = inputs(request, 'purchaseId');
    if (!STAGES.includes(stage)) refuse();
    ledger.egressSnapshot(coveredPair(purchaseId)[stage].key, stage);
  }
  /**
   * Resolves when a purchase that is already reserved may ask for its payment approval. Runs under the caller's live owner,
   * takes no lock, reserves and writes nothing, and is no permission to pay. Terms, hash, fee and storage come from the
   * durable operation. The journal and the ledger are checked in one go. The saved purchase in the store is read after that,
   * with an `await`, so the caller checks its owner and the stop again afterwards.
   */
  async function checkBudget(terms, feeCeiling, anchorCeilingOs, purchaseId, {owner, termsHash} = {}) {
    requireOwner(owner);
    if (!options.stopCheck || options.stopCheck()) refuse('funded_purchase_unavailable');
    if (typeof anchorCeilingOs !== 'bigint' || anchorCeilingOs <= 0n) refuse('purchase_storage_reserve_required');
    const amountOs = terms?.price?.amountOs;
    if (typeof amountOs !== 'string' || !/^[1-9][0-9]*$/.test(amountOs)) refuse();
    const parts = reservationParts(BigInt(amountOs), anchorCeilingOs);
    if (feeCeiling !== String(parts.payment.networkFeeOs)) refuse('purchase_authority_refused');
    const {entries, settlementIntents} = journal.liveView();
    const entry = Object.hasOwn(entries, purchaseId) && entries[purchaseId];
    const saved = {state: 'started', agreementAnchor: 'done', payment: 'approved', termsHash, amountOs, feeCeilingOs: feeCeiling,
      payee: terms.seller?.payee, reservation: purchaseId};
    const field = entry ? Object.keys(saved).find(name => entry[name] !== saved[name]) : 'record';
    if (field) throw Object.assign(new Error(INVALID), {code: INVALID, field});
    const {stages} = inspect(purchaseId, {parts});
    if (!STAGES.every(stage => stages[stage].record) || settlementIntents.some(i => i.purchaseId === purchaseId && i.state === 'open')) refuse(WITHHELD);
    ledger.checkPurchase(0n, 'purchase');
    if (options.purchaseStore) {
      let row;
      try { row = await options.purchaseStore.getPurchase(purchaseId, {owner}); } catch (error) {
        if (error?.code === 'purchase_record_refused' || error?.code === 'purchase_store_unavailable') throw error;
        throw Object.assign(new Error('purchase_store_unavailable', {cause: error}), {code: 'purchase_store_unavailable'});
      }
      const storeField = row ? Object.keys(saved).find(name => row[name] !== saved[name]) : 'record';
      if (storeField) throw Object.assign(new Error(INVALID), {code: INVALID, field: storeField});
    }
  }
  function registered(step, stage) {
    if (!step || !journal.isLive(step.owner) || !step.snapshots.has(stage)) refuse();
    const {key, record, intent} = coveredPair(step.purchaseId)[stage];
    const snapshot = step.snapshots.get(stage);
    if (record.revision !== snapshot.revision) refuse();
    ledger.stillCovers(key, stage, snapshot);
    return intent;
  }
  function registerStep(owner, request) {
    requireOwner(owner);
    const {purchaseId, operationId, stages} = inputs(request, 'purchaseId', 'operationId');
    if (!Array.isArray(stages) || !stages.length || stages.length > STAGES.length ||
        new Set(stages).size !== stages.length || ![...stages].every(s => STAGES.includes(s))) refuse();
    for (const [id, step] of registry) if (!journal.isLive(step.owner)) registry.delete(id);
    if (registry.has(operationId)) refuse();
    const pair = coveredPair(purchaseId);
    const snapshots = new Map(stages.map(s => [s, ledger.egressSnapshot(pair[s].key, s)]));
    const step = {purchaseId, owner, snapshots};
    registry.set(operationId, step);
    return Object.freeze({
      release() { if (registry.get(operationId) === step) registry.delete(operationId); },
      stillCovers(stage) {
        if (arguments.length !== 1 || registry.get(operationId) !== step) refuse();
        registered(step, stage);
      },
    });
  }
  function egressAllowed(request) {
    const {operationId, stage} = inputs(request, 'operationId');
    const {binding} = registered(registry.get(operationId), stage);
    if (!binding) refuse('purchase_reservation_unbound');
    if (binding.operationId !== operationId) refuse();
  }
  async function bindReservedWrite(owner, request) {
    requireOwner(owner);
    const {purchaseId, operationId, stage, reservedWriteId} = inputs(request, 'purchaseId');
    if (!STAGES.includes(stage) || !validBinding(stage, request)) refuse();
    const {intent, key} = inspect(purchaseId).stages[stage];
    if (!intent) refuse('purchase_reservation_missing');
    if (intent.binding) {
      if (sameBinding(intent.binding, request)) return;
      refuse();
    }
    if (journal.liveView().reservations.some(row => sameBinding(row.binding, request))) refuse();
    const step = registry.get(operationId);
    if (step && journal.isLive(step.owner)) {
      if (step.purchaseId !== purchaseId) refuse();
      registered(step, stage);
    } else ledger.egressSnapshot(key, stage);
    await write(owner, doc => {
      doc.reservations.find(row => row.intentId === intent.intentId).binding = {operationId, reservedWriteId};
    });
  }

  const markDone = (owner, rows, audits = []) => journal.updateUnderOwner(owner, doc => {
    for (const i of doc.settlementIntents ?? []) if (rows.some(r => r.key === i.key && r.intentId === i.intentId)) i.state = 'done';
    for (const a of doc.resolutionAudit ?? []) if (a.state === 'pending' && audits.some(p => sameAudit(p, a))) a.state = 'done';
  });
  /** Completes intents and paired replay audits whose events the ledger already holds. */
  const completeSaved = async (owner, rows, audits = []) => { ledger.saveAgain(); await markDone(owner, rows, audits); };
  /** Closes a refused settlement intent with the refusal's code; when that cannot be shown safe or written, the intent stays open. */
  async function recordRefusal(owner, row, code, expected) {
    try {
      if (typeof code !== 'string' || !journal.isLive(owner)) refuse(WITHHELD);
      const debit = ledger.keyed(row.key);
      if (expected && !isDeepStrictEqual(debit, expected)) refuse(WITHHELD);
      if (debit?.settlements.some(e => e.id === row.settlementId)) refuse(WITHHELD);
      await journal.updateUnderOwner(owner, doc => {
        const intent = doc.settlementIntents.find(i => i.key === row.key && i.intentId === row.intentId);
        if (!isDeepStrictEqual(intent, row)) refuse(WITHHELD);
        Object.assign(intent, {state: 'closed-refused', code});
      });
    } catch (cause) { refuse(WITHHELD, cause); }
  }
  async function closeIntent(owner, row, error, expected) {
    await recordRefusal(owner, row, error?.code, expected);
    throw error;
  }
  /**
   * Settles one stage. Held, unknown and unverified outcomes keep the full liability and write nothing. A verified
   * outcome writes an open intent, settles the ledger with release and marks the intent done; the same decision
   * again returns the record without a ledger call. Resolves with the stage's keyed record.
   */
  async function settleStage(owner, request, checkClose) {
    const {purchaseId, stage, settlementId, outcome, historySeq, expectedRevision} = settlementRequest(request);
    requireOwner(owner);
    const key = stageKey(purchaseId, stage);
    const same = i => i.key === key && i.settlementId === settlementId;
    const {intent, record} = inspect(purchaseId, {settling: same}).stages[stage];
    if (!record) refuse('purchase_reservation_missing');
    const prior = journal.liveView().settlementIntents.findLast(i => same(i) && i.purchaseId === purchaseId && i.state !== 'closed-refused');
    const binding = intent.binding, lowers = outcome.kind !== 'held' && outcome.kind !== 'unknown';
    if (lowers && !binding) refuse('purchase_reservation_unbound');
    const verified = lowers && !!options.currentHistorySeq && options.isVerifiedEvidence?.(outcome,
      {purchaseId, operationId: binding.operationId, stage, reservedWriteId: binding.reservedWriteId}) === true;
    if (!verified) {
      if (prior?.state === 'open') refuse(WITHHELD);
      return record;
    }
    // The verified outcome decides what stays charged; a caller amount never lowers it.
    const retained = deriveRetained(outcome, record.remaining);
    if (prior) {
      if (prior.state === 'open' && !record.settlements.some(e => e.id === settlementId)) refuse(WITHHELD);
      if (!sameParts(prior, retained, 'retained') || !prior.release) refuse('purchase_reservation_id_conflict');
      if (prior.state === 'open') await completeSaved(owner, [prior]);
      return record;
    }
    if (record.released) refuse('purchase_reservation_released');
    if (options.currentHistorySeq() !== historySeq || journal.liveView().revision !== expectedRevision) refuse(STALE);
    const {parts, ...fields} = newIntent(purchaseId, stage, key, retained);
    const row = {...fields, settlementId, retained: parts, release: true, historySeq, expectedRevision};
    const {revision} = await journal.updateUnderOwner(owner, doc => { (doc.settlementIntents ??= []).push(row); });
    try {
      if (!journal.isLive(owner)) refuse(WITHHELD);
      if (checkClose) {
        await checkClose();
        if (!options.isVerifiedEvidence(outcome, {purchaseId, operationId: binding.operationId, stage, reservedWriteId: binding.reservedWriteId})) refuse(WITHHELD);
      }
      // Nothing else may have written or happened since the fence: the intent is the one write after it.
      if (options.currentHistorySeq() !== historySeq || journal.liveView().revision !== revision || revision !== expectedRevision + 1)
        return closeIntent(owner, row, Object.assign(new Error(STALE), {code: STALE}));
    } catch (error) {
      if (!checkClose) throw error;
      return closeIntent(owner, row, Object.assign(new Error(WITHHELD), {code: WITHHELD}), record);
    }
    try { ledger.settle(key, settlementId, retained, {release: true}); } catch (error) { return closeIntent(owner, row, error); }
    await markDone(owner, [row]);
    return ledger.keyed(key);
  }

  /**
   * Lists every purchase whose journal and ledger disagree, with the stage and reason, and completes each open
   * settlement intent whose event the ledger already holds. Resolves after that completion is durable. A release of an order record alone
   * that was cut off is finished first, on its proof of then: no later call repeats it.
   */
  async function reconcileAtOpen(owner, checkClose) {
    requireOwner(owner);
    const {settlementIntents, reservations} = journal.liveView();
    for (const {purchaseId, stage, state, key, settlementId} of settlementIntents) {
      if (state !== 'open' || stage !== 'anchor' || !settlementId.startsWith(UNSENT) || settlementIntents.some(i => i.purchaseId === purchaseId && i.stage === 'payment' && i.state !== 'closed-refused')) continue;
      const operationId = reservations.find(r => r.key === key && r.binding)?.binding.operationId, bindingClosedRevision = Number(settlementId.split(':').at(-1));
      await releaseUnsentStart(owner, {purchaseId, operationId, bindingClosedRevision}).catch(error => { if (error.code !== UNPROVEN) throw error; });
    }
    // Retire only the attempt. The full order charge stays in place for a fresh read of the order.
    for (const row of settlementIntents) {
      const {purchaseId, stage, key, historySeq} = row;
      if (row.state !== 'open' || stage !== 'anchor' || !row.release || key !== stageKey(purchaseId, stage)
        || historySeq < 1 || row.settlementId !== `${purchaseId}:anchor:${historySeq}:executed`) continue;
      const view = journal.liveView(), debit = ledger.keyed(key);
      if (!debit || debit.released || debit.settlements.length || !isDeepStrictEqual(debit.parts, debit.remaining)
        || !sameParts(row, debit.parts, 'retained') || row.expectedRevision >= view.revision
        || view.resolutionAudit?.some(a => a.purchaseId === purchaseId && a.state === 'pending')) continue;
      const attempts = view.settlementIntents.filter(i => i.purchaseId === purchaseId && i.stage === stage && i.state !== 'closed-refused');
      if (attempts.length !== 1 || !isDeepStrictEqual(attempts[0], row)) continue;
      const rest = view.settlementIntents.filter(i => i !== attempts[0]);
      try {
        const {stages, pending} = compare({...view, settlementIntents: rest}, ledger.keyedAll(), purchaseId);
        const {intent, record} = stages.anchor;
        if (pending.length || intent?.state !== 'linked' || !validBinding(stage, intent.binding) || !isDeepStrictEqual(record, debit)) continue;
      } catch (error) {
        if (!error.reason) throw error;
        continue;
      }
      await recordRefusal(owner, row, WITHHELD, debit).catch(error => { if (error.code !== WITHHELD) throw error; });
    }
    // A new owner may retire an interrupted wallet check only against its intact debit and a fresh proof.
    if (checkClose) for (const row of settlementIntents) {
      const {purchaseId, stage, key, historySeq} = row;
      if (row.state !== 'open' || stage !== 'payment' || !row.release || key !== stageKey(purchaseId, stage)
        || row.settlementId !== `${purchaseId}:payment:${historySeq}:revoked` || Object.values(row.retained).some(v => v !== '0')) continue;
      const view = journal.liveView(), debit = ledger.keyed(key);
      if (!debit || debit.released || debit.settlements.length || !isDeepStrictEqual(debit.parts, debit.remaining)
        || view.resolutionAudit?.some(a => a.purchaseId === purchaseId && a.state === 'pending')) continue;
      if (await checkClose(purchaseId, historySeq)) {
        // An open row still goes through the normal comparison below.
        await recordRefusal(owner, row, WITHHELD, debit).catch(error => { if (error.code !== WITHHELD) throw error; });
      }
    }
    const view = journal.liveView(), records = ledger.keyedAll();
    const matched = [], unmatched = [], completions = [], auditCompletions = [];
    for (const purchaseId of new Set([...view.reservations, ...view.settlementIntents, ...(view.resolutionAudit ?? []), ...records].map(r => r.purchaseId))) {
      try {
        compare(view, records, purchaseId, {settling: i => !i.settlementId.startsWith(UNSENT), completingAudit: true});
        const open = view.settlementIntents.filter(i => i.purchaseId === purchaseId && i.state === 'open');
        const lost = open.find(i => !reachedLedger(records, i));
        if (lost) withhold(lost.stage, 'settlement intent absent from history');
        if (checkClose && open.some(i => i.stage === 'payment' && i.settlementId.endsWith(':revoked')) && !await checkClose(purchaseId))
          withhold('payment', 'payment closure unconfirmed');
        completions.push(...open);
        auditCompletions.push(...(view.resolutionAudit ?? []).filter(a => a.purchaseId === purchaseId && a.state === 'pending'));
        matched.push(...records.filter(r => r.purchaseId === purchaseId));
      } catch (error) {
        if (!error.reason) throw error;
        unmatched.push(Object.freeze({purchaseId, stage: error.stage, reason: error.reason}));
      }
    }
    if (completions.length) await completeSaved(owner, completions, auditCompletions);
    return Object.freeze({matched: Object.freeze(matched), unmatched: Object.freeze(unmatched)});
  }

  /** Whether `id` is a reconciliation revocation settlement ID for this purchase's anchor stage. */
  const revokedAnchorId = (purchaseId, id) => {
    const prefix = `${purchaseId}:anchor:`, suffix = ':revoked';
    return typeof id === 'string' && id.startsWith(prefix) && id.endsWith(suffix)
      && /^(0|[1-9][0-9]*)$/.test(id.slice(prefix.length, -suffix.length));
  };

  /**
   * Resolves one mismatched stage of a purchase on explicit operator proof and lane verification.
   * Writes durable audit rows under the live owner, checks the repaired stage and returns the purchase's keyed records.
   */
  async function resolveMismatch(owner, request) {
    const {purchaseId, kind, proof} = resolutionRequest(request);
    requireOwner(owner);
    const {operatorId, assertedAt, key, stage} = proof;
    if (key !== stageKey(purchaseId, stage)) refuse(RES_MISMATCH);
    const view = journal.liveView();
    const rows = view.reservations.filter(r => r.purchaseId === purchaseId);
    const settled = view.settlementIntents.filter(i => i.purchaseId === purchaseId);
    const audits = (view.resolutionAudit ?? []).filter(a => a.purchaseId === purchaseId);
    if (settled.some(i => i.state === 'open' && i.settlementId.startsWith(UNSENT))) refuse(RES_MISMATCH);
    const target = kind === 'abandoned-no-write' ? {intentId: proof.intentId}
      : kind === 'link-ledger-only' ? {ledgerRevision: proof.ledgerRevision} : {settlementId: proof.settlementId};
    const sameTarget = audits.filter(a => a.kind === kind && a.key === key && a.stage === stage && isDeepStrictEqual(a.target, target));
    if (sameTarget.some(a => a.operatorId !== operatorId || a.assertedAt !== assertedAt)) refuse(RES_MISMATCH);
    const doneAudit = sameTarget.find(a => a.state === 'done');
    const readBack = () => Object.freeze(STAGES.map(s => ledger.keyed(stageKey(purchaseId, s))).filter(Boolean));
    function verifyStage() {
      const cur = journal.liveView(), rec = ledger.keyed(key);
      const activeStage = cur.reservations.filter(r => r.purchaseId === purchaseId && active(r) && r.stage === stage);
      const stageSettled = cur.settlementIntents.filter(i => i.purchaseId === purchaseId && i.key === key);
      const stageMoves = cur.moves.filter(m => m.key === key);
      if ((cur.resolutionAudit ?? []).some(a => a.purchaseId === purchaseId && a.key === key && a.state === 'pending') ||
          stageSettled.some(i => i.state === 'open')) refuse(WITHHELD);
      if (rec) {
        const [intent] = activeStage;
        if (activeStage.length !== 1 || intent.key !== key || intent.state !== 'linked' || rec.purchaseId !== purchaseId || rec.stage !== stage ||
            !sameParts(intent, rec.parts) ||
            (intent.binding && (!validBinding(stage, intent.binding) || cur.reservations.some(r => r !== intent && sameBinding(r.binding, intent.binding)))) ||
            rec.settlements.some(e => !stageSettled.some(i => i.state === 'done' && i.settlementId === e.id && i.release === e.released && sameParts(i, e.retained, 'retained'))) ||
            stageSettled.some(i => i.state === 'done' && !rec.settlements.some(e => e.id === i.settlementId)) ||
            stageMoves.some(m => m.stage !== stage || m.state !== 'done' || !moved(rec, m.moveId)) ||
            rec.moves.some(e => !stageMoves.some(m => m.moveId === e.id))) refuse(WITHHELD);
      } else if (activeStage.length || stageSettled.some(i => i.state === 'done') || stageMoves.length) refuse(WITHHELD);
    }
    if (kind === 'abandoned-no-write') {
      if (doneAudit) {
        if (!rows.some(r => r.intentId === proof.intentId && r.key === key && r.stage === stage && r.state === 'abandoned-no-write') ||
            rows.some(r => active(r) && r.stage === stage) || ledger.keyed(key)) refuse(RES_MISMATCH);
        verifyStage();
        return readBack();
      }
      const stageIntents = rows.filter(r => active(r) && r.stage === stage), [intent] = stageIntents;
      if (ledger.keyed(key) || stageIntents.length !== 1 || intent.state !== 'open' || intent.intentId !== proof.intentId ||
          intent.key !== key || intent.binding || view.reservations.some(r => r !== intent && r.intentId === intent.intentId) ||
          settled.some(i => i.key === key && i.state !== 'closed-refused') || view.moves.some(m => m.key === key) ||
          audits.some(a => a.key === key && a.state === 'pending')) refuse(RES_MISMATCH);
      await write(owner, doc => {
        doc.reservations.find(r => r.intentId === intent.intentId && r.key === key).state = 'abandoned-no-write';
        (doc.resolutionAudit ??= []).push({purchaseId, kind, key, stage, operatorId, assertedAt, state: 'done', target});
      });
      verifyStage();
      return readBack();
    }
    if (kind === 'link-ledger-only') {
      const record = ledger.keyed(key), stageMoves = view.moves.filter(m => m.key === key);
      if (!record || record.purchaseId !== purchaseId || record.stage !== stage || record.revision !== proof.ledgerRevision ||
          !isDeepStrictEqual(record.parts, proof.parts) || audits.some(a => a.key === key && a.state === 'pending') ||
          record.settlements.some(e => !settled.some(i => i.key === key && i.settlementId === e.id && i.release === e.released && sameParts(i, e.retained, 'retained') && i.state === 'done')) ||
          settled.some(i => i.key === key && (i.state === 'open' || (i.state === 'done' && !record.settlements.some(e => e.id === i.settlementId)))) ||
          record.moves.some(e => !stageMoves.some(m => m.moveId === e.id && m.stage === stage && m.state === 'done')) ||
          stageMoves.some(m => m.stage !== stage || m.state !== 'done' || !moved(record, m.moveId))) refuse(RES_MISMATCH);
      const stageIntents = rows.filter(r => active(r) && r.stage === stage);
      if (doneAudit) {
        if (stageIntents.length !== 1 || stageIntents[0].state !== 'linked' || stageIntents[0].ledgerRevision !== proof.ledgerRevision ||
            !sameParts(stageIntents[0], proof.parts)) refuse(RES_MISMATCH);
        verifyStage();
        return readBack();
      }
      if (stageIntents.length) refuse(RES_MISMATCH);
      ledger.saveAgain();
      const linked = {...newIntent(purchaseId, stage, key, proof.parts), state: 'linked', ledgerRevision: proof.ledgerRevision};
      await write(owner, doc => {
        doc.reservations.push(linked);
        (doc.resolutionAudit ??= []).push({purchaseId, kind, key, stage, operatorId, assertedAt, state: 'done', target});
      }, [linked]);
      verifyStage();
      return readBack();
    }
    if (proof.settlementId.startsWith(UNSENT)) refuse(RES_MISMATCH);
    const pendingStage = audits.filter(a => a.key === key && a.state === 'pending');
    if (pendingStage.length > 1 || (pendingStage.length === 1 && !sameTarget.includes(pendingStage[0]))) refuse(RES_MISMATCH);
    const intent = settled.findLast(i => i.key === key && i.stage === stage && i.settlementId === proof.settlementId && i.state !== 'closed-refused');
    const stageRes = rows.filter(r => active(r) && r.stage === stage), [resIntent] = stageRes, record = ledger.keyed(key);
    const stageMoves = view.moves.filter(m => m.key === key);
    if (!intent || settled.filter(i => i.key === key && i.state === 'open').length > (intent.state === 'open' ? 1 : 0) ||
        (doneAudit ? intent.state !== 'done' : intent.state !== 'open') || stageRes.length !== 1 || resIntent.key !== key || resIntent.state !== 'linked' ||
        !record || record.purchaseId !== purchaseId || record.stage !== stage || !sameParts(resIntent, record.parts) ||
        !resIntent.binding || !validBinding(stage, resIntent.binding) ||
        view.reservations.some(r => r !== resIntent && sameBinding(r.binding, resIntent.binding)) ||
        stageMoves.some(m => m.stage !== stage || m.state !== 'done' || !moved(record, m.moveId)) ||
        record.moves.some(e => !stageMoves.some(m => m.moveId === e.id)) ||
        record.settlements.some(e => e.id !== proof.settlementId && !settled.some(i => i.key === key && i.settlementId === e.id && i.state === 'done' && i.release === e.released && sameParts(i, e.retained, 'retained'))))
      refuse(RES_MISMATCH);
    const bound = {purchaseId, operationId: resIntent.binding.operationId, stage, reservedWriteId: resIntent.binding.reservedWriteId};
    const verifyEvidence = rev => {
      if (!options.isVerifiedEvidence || !options.currentHistorySeq || !validOutcome(proof.evidence, Number.MAX_SAFE_INTEGER) ||
          proof.evidence.kind === 'held' || proof.evidence.kind === 'unknown' ||
          options.isVerifiedEvidence(proof.evidence, bound) !== true) refuse(WITHHELD);
      if (proof.evidence.kind === 'revoked' && proof.evidence.bindingClosedRevision > rev) refuse(RES_MISMATCH);
    };
    verifyEvidence(view.revision);
    const event = record.settlements.find(e => e.id === proof.settlementId);
    const derived = deriveRetained(proof.evidence, event ? event.prior : record.remaining);
    if (!sameParts(intent, derived, 'retained') || !intent.release || !isDeepStrictEqual(derived, proof.retained)) refuse(RES_MISMATCH);
    if (event ? (!event.released || !isDeepStrictEqual(event.retained, derived))
      : (doneAudit || record.released || record.moves.some(m => m.id === proof.settlementId) ||
        Object.entries(derived).some(([k, v]) => v > record.remaining[k]))) refuse(RES_MISMATCH);
    if (doneAudit) { verifyStage(); return readBack(); }
    const seq = options.currentHistorySeq();
    const auditRow = {purchaseId, kind, key, stage, operatorId, assertedAt, state: 'pending', target};
    if (!pendingStage.length) {
      await write(owner, doc => { (doc.resolutionAudit ??= []).push(auditRow); });
      if (!journal.isLive(owner)) refuse(WITHHELD);
      if (options.currentHistorySeq() !== seq) refuse(STALE);
      verifyEvidence(view.revision);
    }
    const current = ledger.keyed(key);
    const already = current?.settlements.some(e => e.id === proof.settlementId && e.released && isDeepStrictEqual(e.retained, derived));
    if (already) ledger.saveAgain();
    else ledger.settle(key, proof.settlementId, derived, {release: true});
    await markDone(owner, [intent], [auditRow]);
    verifyStage();
    return readBack();
  }

  /**
   * The proof, all read now, that the Start ended, that none of its order records was given out, that nothing of its payment was approved, and
   * that Approval 1 is closed at that revision. The trusted reader gives the purchase, the journal the approvals.
   */
  function proveUnsent(owner, {purchaseId, operationId, bindingClosedRevision}, floor, statuses = TERMINAL) {
    let proof, second, slots;
    try {
      proof = options.readUnsentStart(owner, purchaseId);
      const {approvals, useIntents} = journal.approvalView(owner);
      second = approvals[purchaseId]?.[2];
      slots = useIntents[purchaseId] ?? {};
    } catch (cause) { refuse(UNPROVEN, cause); }
    const {operation, history, approval1} = proof ?? {}, slot = slots['1:anchor-create'];
    const protocol = operation?.state?.protocol;
    if (second || slots['2:payment'] || (slot !== undefined && slot?.writeState !== 'approved') || !noneGivenOut(history) ||
        operation?.id !== operationId || !statuses.includes(operation.status) || !plain(protocol) ||
        // The client marks its claim of the order record and keeps the mark. The journal's own entry names each write that was given out.
        protocol.walletAnchorClaimed === true || isEntryIssued(journal.liveView(), purchaseId) ||
        // The client saves a cancel and an expiry each with an event of that name. A rejected Agreement has no event of its own.
        (operation.status !== 'agreement_rejected' && !history.some(e => e.type === operation.status)) ||
        // It saves an explicit null when it drops a request.
        (Object.hasOwn(protocol, 'walletAnchor') ? protocol.walletAnchor !== null : 'walletAnchor' in protocol || history.some(e => e.type === ASKED)) ||
        protocol.stage === 'agreement-anchored' || protocol.agreement !== undefined || !Array.isArray(protocol.attempts) ||
        protocol.attempts.some(a => a?.outcome === 'anchored') || history.length < Math.max(floor, 1) ||
        history[0].type !== 'created' || history.some(e => e.type === 'protocol_agreement' && e.data?.outcome === 'anchored') ||
        !isDeepStrictEqual(approval1, {purchaseId, operationId, closed: true, revision: bindingClosedRevision}) ||
        bindingClosedRevision > journal.liveView().revision) refuse(UNPROVEN);
    return history.length;
  }
  /**
   * Frees both stages of a Start that ended and gave out no order record, on durable proof only. Writes both intents,
   * settles each missing stage to zero with release, then marks both done; a proved repeat finishes or returns the pair.
   * When reconciliation already freed the anchor stage as `revoked`, frees the remaining payment stage by the same proof.
   * When the debit of the payment was refused, frees the anchor stage alone. That one was never bound, so `anchorWriteId` names its write,
   * and the same save links and binds it: the read-back asks a binding of every settled debit.
   */
  async function releaseUnsentStart(owner, request) {
    const {purchaseId, operationId, bindingClosedRevision: closedAt, anchorWriteId, ...others} = plain(request) ? request : {};
    if (Object.keys(others).length || !validId(purchaseId) || !validId(operationId) || !count(closedAt)) refuse(UNPROVEN);
    requireOwner(owner);
    const ids = STAGES.map(stage => `${UNSENT}${stage}:${closedAt}`);
    // Either the untouched/unsent pair, or a cancelled Start whose bound anchor stage is already freed as `revoked`.
    const pair = () => {
      let stages;
      try { ({stages} = inspect(purchaseId, {settling: i => i.settlementId.startsWith(UNSENT)})); } catch (cause) { refuse(UNPROVEN, cause); }
      // A refused row never reached the ledger and says nothing about this release.
      const rows = journal.liveView().settlementIntents.filter(i => i.purchaseId === purchaseId && i.state !== 'closed-refused');
      const [anchor, payment] = STAGES.map(stage => stages[stage]);
      const events = [anchor, payment].map(s => s.record?.settlements.map(e => e.id) ?? []);
      const isAlone = !payment.record && !payment.intent && journal.liveView().reservations.some(r => r.key === payment.key && r.state === 'closed-refused');
      if (!anchor.record || !(payment.record || isAlone) || payment.intent?.binding || (anchor.intent.binding && anchor.intent.binding.operationId !== operationId)) refuse(UNPROVEN);
      const exactUnsent = (i, n, state) => i.intentId === ids[n] && i.settlementId === ids[n] && i.stage === STAGES[n] && i.release &&
        sameParts(i, ZERO, 'retained') && i.state === state && i.state !== 'closed-refused';
      if (isAlone) {
        const binding = anchor.intent.binding ?? {operationId, reservedWriteId: anchorWriteId};
        if (!validBinding('anchor', binding) || (rows.length ? rows.length !== 1 || !exactUnsent(rows[0], 0, rows[0].state) : events[0].length) || events[0].some(id => id !== ids[0])) refuse(UNPROVEN);
        return {rows, events, keys: [anchor.key, payment.key], anchorId: ids[0], floor: rows[0]?.historySeq ?? 1, targets: [0], link: {intentId: anchor.intent.intentId, ledgerRevision: anchor.record.revision, binding}};
      }
      const anchorRevoked = rows.length >= 1 && rows.length <= 2 && rows.find(i => i.stage === 'anchor' && !isUnsentRelease(i));
      if (anchorRevoked) {
        const payRow = rows.find(i => i !== anchorRevoked);
        const anchorOk = anchor.intent.binding?.operationId === operationId && anchorRevoked.state === 'done' && anchorRevoked.key === anchor.key &&
          anchorRevoked.release === true && sameParts(anchorRevoked, ZERO, 'retained') && count(anchorRevoked.historySeq) &&
          revokedAnchorId(purchaseId, anchorRevoked.settlementId) && anchor.record.released === true &&
          Object.values(anchor.record.remaining).every(part => part === 0n) &&
          events[0].length === 1 && events[0][0] === anchorRevoked.settlementId;
        const payOk = payRow
          ? exactUnsent(payRow, 1, payRow.state) && events[1].every(id => id === ids[1])
          : events[1].length === 0;
        if (!anchorOk || !payOk) refuse(UNPROVEN);
        return {rows: payRow ? [payRow] : [], events, keys: [anchor.key, payment.key], anchorId: anchorRevoked.settlementId, floor: Math.max(anchorRevoked.historySeq, payRow?.historySeq ?? 1), targets: [1]};
      }
      if ((rows.length ? rows.length !== 2 || !rows.every((i, n) => exactUnsent(i, n, rows[0].state)) : events.flat().length) ||
          events.some((seen, n) => seen.some(id => id !== ids[n])) || (events[1].length && !events[0].length)) refuse(UNPROVEN);
      return {rows, events, keys: [anchor.key, payment.key], anchorId: ids[0], floor: rows[0]?.historySeq ?? 1, targets: [0, 1]};
    };
    let {rows, events, keys, anchorId, floor, targets, link} = pair();
    const checkProof = minSeq => proveUnsent(owner, request, minSeq, targets[0] === 1 ? ['cancelled'] : TERMINAL);
    const seq = checkProof(floor);
    if (!rows.length) {
      const {revision} = journal.liveView();
      const added = targets.map(n => {
        const {parts, ...fields} = newIntent(purchaseId, STAGES[n], keys[n], ZERO);
        return {...fields, intentId: ids[n], settlementId: ids[n], retained: parts, release: true, historySeq: seq, expectedRevision: revision};
      });
      const committed = await journal.updateUnderOwner(owner, doc => {
        (doc.settlementIntents ??= []).push(...added);
        if (link) Object.assign(doc.reservations.find(row => row.intentId === link.intentId), {state: 'linked', ...link});
      });
      requireOwner(owner);
      if (journal.liveView().revision !== committed.revision) refuse(UNPROVEN);
      ({rows, events, anchorId, targets} = pair());
      checkProof(seq);
    }
    if (rows[0].state === 'open') for (const n of targets) if (!events[n].length) ledger.settle(keys[n], ids[n], ZERO, {release: true});
    const [anchor, payment] = keys.map(key => ledger.keyed(key));
    const expectedIds = [anchorId, ids[1]];
    if ((link && payment) || ![anchor, ...(link ? [] : [payment])].every((r, n) => r.released && r.settlements.length === 1 && r.settlements[0].id === expectedIds[n])) refuse(UNPROVEN);
    // With all target events there from an earlier call, nothing above has saved the ledger.
    if (rows[0].state === 'open') await (targets.every(n => events[n].length) ? completeSaved : markDone)(owner, rows);
    return Object.freeze({anchor, payment});
  }

  /**
   * Reads the ledger once and returns purchaseId → the frozen list of its released stages, or null while any debit,
   * reservation, move, settlement or operator decision of that purchase is unfinished. With `isUnsent`, for a purchase that sent nothing, a
   * debit of an earlier day is finished too: it stays charged to that day. `matched` also asks that its rows and the ledger agree in full.
   */
  function releasedStages() {
    const view = journal.liveView(), {reservations, moves, settlementIntents, resolutionAudit = []} = view, all = ledger.keyedAll();
    if (!Array.isArray(resolutionAudit) || resolutionAudit.some(row => !row?.purchaseId || !row.state)) return () => null;
    return (purchaseId, isUnsent = false, paid = false, matched = paid) => {
      const today = isUnsent && options.clock().toISOString().slice(0, 10);
      const own = row => row.purchaseId === purchaseId, records = all.filter(own), keys = STAGES.map(stage => stageKey(purchaseId, stage));
      const unfinished = records.some(record => record.released !== true && !(isUnsent && record.day < today)) ||
        reservations.some(row => own(row) && (row.state === 'open' || (row.state === 'linked' && !records.some(record => record.key === row.key)))) ||
        moves.some(move => move.state === 'open' && keys.includes(move.key)) ||
        settlementIntents.some(intent => own(intent) && intent.state === 'open') ||
        resolutionAudit.some(row => own(row) && row.state === 'pending');
      if (unfinished) return null;
      if (paid && (isUnsent || records.length !== STAGES.length || records.some(row => row.settlements.length !== 1))) return null;
      if (matched) try { compare(view, all, purchaseId); } catch { return null; }
      return Object.freeze(records.map(record => record.stage));
    };
  }

  let queue = Promise.resolve();
  const queued = fn => (...args) => {
    const result = queue.then(() => fn(...args));
    queue = result.catch(() => {});
    return result;
  };
  return Object.freeze({reserveForPurchase, bindReservedWrite, rolloverIfDue, coverage, registerStep, egressAllowed, checkBudget, releasedStages,
    settleStage: queued(settleStage), releaseUnsentStart: queued(releaseUnsentStart), reconcileAtOpen: queued(reconcileAtOpen),
    resolveMismatch: queued(resolveMismatch)});
}
