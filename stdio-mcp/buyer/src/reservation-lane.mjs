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
const PASSING = [CAP, LOCKED, RETRY_LATER, DAY_CHANGED];
const active = row => row.state === 'open' || row.state === 'linked';
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH;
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

/**
 * Whether the ledger proves that it never took a stage's last move, although the journal says done. Its record
 * must hold every earlier move and be at least as new as the link. A gap further back proves nothing.
 */
function provenUntaken(move, moves, record, intent) {
  return !!record && move === moves.at(-1) && !(intent.ledgerRevision > record.revision);
}

// A purchase can recover missing debits, unfinished moves or moves wrongly marked done. No exception grants coverage.
// Every settled ledger event needs its `done` settlement intent, and every `done` intent its event; `settling` admits a matching open one for completion.
function compare(view, records, purchaseId, {parts, moveId, settling} = {}) {
  const stages = {};
  const pending = [];
  const untaken = [];
  let missing = false;
  const rows = view.reservations.filter(r => r.purchaseId === purchaseId);
  const settled = view.settlementIntents.filter(i => i.purchaseId === purchaseId);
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
    // A new try carries the amounts of the current reservation and of every refused one.
    if (parts && rows.some(r => r.stage === stage && (r === intent || r.state === 'closed-refused') && !sameParts(r, parts[stage]))) refuse(CONFLICT);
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
        notTaken.some(m => m.state === 'done' && !(moveId && provenUntaken(m, moves, record, intent))) ||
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

function newIntent(purchaseId, stage, key, amounts) {
  const parts = Object.fromEntries(Object.entries(amounts).map(([name, amount]) => [name, String(amount)]));
  return {intentId: randomUUID(), purchaseId, stage, key, parts, state: 'open'};
}

/**
 * Reserve and roll over a purchase under the wallet lock. Mutations resolve after the
 * journal commit. Coverage checks are synchronous and throw on missing or stale authority.
 * settleStage, releaseUnsentStart and reconcileAtOpen run one at a time in call order and
 * always return a promise; they write the journal only through the live owner.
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
    const {revision} = journal.liveView();
    return journal.updateUnderOwner(owner, doc => {
      doc.reservations ??= [];
      doc.moves ??= [];
      // Another call under this owner may have queued the same intent first.
      if (additions.some(a => doc.reservations.some(r => active(r) && r.key === a.key))) refuse(CONFLICT);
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
      const charge = () => ledger.reserveKeyed(key, amounts, 'purchase', day);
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
        // A taken lock also refuses to save a debit again that is already there. That debit stays as it is.
        if (PASSING.includes(error.code) || error.code === CONFLICT) return closeRefused(owner, stages, error, error.code === LOCKED ? undefined : key);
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
   * therefore shows a missing or older ledger file. Its totals are too low, so no debit is added and none moves to another day. A done move of `purchaseId` itself does not count here: `compare` decides whether
   * that purchase may repair it.
   */
  function requireCurrentLedger(purchaseId) {
    const records = ledger.keyedAll(), {reservations, moves} = journal.liveView(), own = STAGES.map(stage => stageKey(purchaseId, stage));
    const lacks = (key, moveId) => !records.some(r => r.key === key && (!moveId || moved(r, moveId)));
    const loneOpen = row => row.state === 'open' &&
      !reservations.some(other => other.purchaseId === row.purchaseId && other.stage !== row.stage && active(other));
    if (reservations.some(row => active(row) && (row.state === 'linked' || row.binding || loneOpen(row)) && lacks(row.key)) ||
        moves.some(m => m.state === 'done' && !own.includes(m.key) && lacks(m.key, m.moveId))) {
      throw Object.assign(new Error('the spend ledger is missing or older than the purchase journal and lacks a reserved purchase or a finished move; ' +
        'nothing more can be reserved until the current ledger file is put back'), {code: WITHHELD, step: 'older-ledger'});
    }
  }
  /** What moves, and `need` more, must fit `today` like a new purchase, in every counted ledger. A purchase that counts today keeps its place. */
  function checkFits(purchaseId, stages, due, today, need = 0n) {
    const held = due.flatMap(m => Object.values(stages[m.stage].record.remaining));
    if (!due.length && !need) return;
    requireCurrentLedger(purchaseId);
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
    const withdrawn = untaken.filter(row => row.state === 'done' || !due.some(m => sameMove(m, row)));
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
   * durable operation. There is no `await` here, so nothing changes between the first check and the answer.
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

  const markDone = (owner, rows) => journal.updateUnderOwner(owner, doc => {
    for (const i of doc.settlementIntents) if (rows.some(r => r.key === i.key && r.intentId === i.intentId)) i.state = 'done';
  });
  /** Completes intents whose events the ledger already holds. The call that wrote them may have failed to save the ledger. */
  const completeSaved = async (owner, rows) => { ledger.saveAgain(); await markDone(owner, rows); };
  /** Closes a refused settlement intent with the refusal's code; when that cannot be shown safe or written, the intent stays open. */
  async function closeIntent(owner, row, error) {
    try {
      if (typeof error?.code !== 'string' || !journal.isLive(owner) ||
          ledger.keyed(row.key)?.settlements.some(e => e.id === row.settlementId)) refuse(WITHHELD);
      await journal.updateUnderOwner(owner, doc => {
        Object.assign(doc.settlementIntents.find(i => i.key === row.key && i.intentId === row.intentId), {state: 'closed-refused', code: error.code});
      });
    } catch (cause) { refuse(WITHHELD, cause); }
    throw error;
  }
  /**
   * Settles one stage. Held, unknown and unverified outcomes keep the full liability and write nothing. A verified
   * outcome writes an open intent, settles the ledger with release and marks the intent done; the same decision
   * again returns the record without a ledger call. Resolves with the stage's keyed record.
   */
  async function settleStage(owner, request) {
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
    const retained = outcome.kind === 'revoked' ? ZERO
      : {...record.remaining, networkFeeOs: outcome.feeOs, ...(outcome.kind === 'failed-unused' && {priceOs: 0n, storageFeeOs: 0n})};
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
    if (!journal.isLive(owner)) refuse(WITHHELD);
    // Nothing else may have written or happened since the fence: the intent is the one write after it.
    if (options.currentHistorySeq() !== historySeq || journal.liveView().revision !== revision || revision !== expectedRevision + 1)
      return closeIntent(owner, row, Object.assign(new Error(STALE), {code: STALE}));
    try { ledger.settle(key, settlementId, retained, {release: true}); } catch (error) { return closeIntent(owner, row, error); }
    await markDone(owner, [row]);
    return ledger.keyed(key);
  }

  /**
   * Lists every purchase whose journal and ledger disagree, with the stage and reason, and completes each open
   * settlement intent whose event the ledger already holds. Resolves after that completion is durable.
   */
  async function reconcileAtOpen(owner) {
    requireOwner(owner);
    const view = journal.liveView(), records = ledger.keyedAll();
    const matched = [], unmatched = [], completions = [];
    for (const purchaseId of new Set([...view.reservations, ...view.settlementIntents, ...records].map(r => r.purchaseId))) {
      try {
        compare(view, records, purchaseId, {settling: i => !i.settlementId.startsWith(UNSENT)});
        const open = view.settlementIntents.filter(i => i.purchaseId === purchaseId && i.state === 'open');
        const lost = open.find(i => !reachedLedger(records, i));
        if (lost) withhold(lost.stage, 'settlement intent absent from history');
        completions.push(...open);
        matched.push(...records.filter(r => r.purchaseId === purchaseId));
      } catch (error) {
        if (!error.reason) throw error;
        unmatched.push(Object.freeze({purchaseId, stage: error.stage, reason: error.reason}));
      }
    }
    if (completions.length) await completeSaved(owner, completions);
    return Object.freeze({matched: Object.freeze(matched), unmatched: Object.freeze(unmatched)});
  }

  /** Whether `id` is a reconciliation revocation settlement ID for this purchase's anchor stage. */
  const revokedAnchorId = (purchaseId, id) => {
    const prefix = `${purchaseId}:anchor:`, suffix = ':revoked';
    return typeof id === 'string' && id.startsWith(prefix) && id.endsWith(suffix)
      && /^(0|[1-9][0-9]*)$/.test(id.slice(prefix.length, -suffix.length));
  };

  /** The trusted reader's proof that the Start ended with no wallet anchor attempt and Approval 1 closed at that revision. */
  function proveUnsent(owner, {purchaseId, operationId, bindingClosedRevision}, floor, statuses = TERMINAL) {
    let proof;
    try { proof = options.readUnsentStart(owner, purchaseId); } catch (cause) { refuse(UNPROVEN, cause); }
    const {operation, history, approval1} = proof ?? {};
    const protocol = operation?.state?.protocol;
    if (operation?.id !== operationId || !statuses.includes(operation.status) || !plain(protocol) ||
        (Object.hasOwn(protocol, 'walletAnchor') ? protocol.walletAnchor !== null : 'walletAnchor' in protocol) ||
        protocol.stage === 'agreement-anchored' || protocol.agreement !== undefined || !Array.isArray(protocol.attempts) ||
        protocol.attempts.some(a => a?.outcome === 'anchored') || !Array.isArray(history) || history.length < Math.max(floor, 1) ||
        history[0]?.type !== 'created' || history.some((e, n) => e?.seq !== n + 1 || /^protocol_wallet_anchor_/.test(e.type) ||
          (e.type === 'protocol_agreement' && e.data?.outcome === 'anchored')) ||
        !isDeepStrictEqual(approval1, {purchaseId, operationId, closed: true, revision: bindingClosedRevision}) ||
        bindingClosedRevision > journal.liveView().revision) refuse(UNPROVEN);
    return history.length;
  }
  /**
   * Frees both stages of a Start that ended before any anchor attempt, on durable proof only. Writes both intents,
   * settles each missing stage to zero with release, then marks both done; a proved repeat finishes or returns the pair.
   * When reconciliation already freed the anchor stage as `revoked`, frees the remaining payment stage by the same proof.
   */
  async function releaseUnsentStart(owner, request) {
    const {purchaseId, operationId, bindingClosedRevision: closedAt} = plain(request) ? request : {};
    if (Object.keys(request ?? {}).length !== 3 || !validId(purchaseId) || !validId(operationId) || !count(closedAt)) refuse(UNPROVEN);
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
      if (!anchor.record || !payment.record || payment.intent.binding || (anchor.intent.binding && anchor.intent.binding.operationId !== operationId)) refuse(UNPROVEN);
      const exactUnsent = (i, n, state) => i.intentId === ids[n] && i.settlementId === ids[n] && i.stage === STAGES[n] && i.release &&
        sameParts(i, ZERO, 'retained') && i.state === state && i.state !== 'closed-refused';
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
        return {rows: payRow ? [payRow] : [], events, keys: [anchor.key, payment.key], anchorId: anchorRevoked.settlementId, floor: Math.max(anchorRevoked.historySeq, payRow?.historySeq ?? 1), revokedAnchor: true};
      }
      if ((rows.length ? rows.length !== 2 || !rows.every((i, n) => exactUnsent(i, n, rows[0].state)) : events.flat().length) ||
          events.some((seen, n) => seen.some(id => id !== ids[n])) || (events[1].length && !events[0].length)) refuse(UNPROVEN);
      return {rows, events, keys: [anchor.key, payment.key], anchorId: ids[0], floor: rows[0]?.historySeq ?? 1, revokedAnchor: false};
    };
    let {rows, events, keys, anchorId, floor, revokedAnchor} = pair();
    const checkProof = minSeq => proveUnsent(owner, request, minSeq, revokedAnchor ? ['cancelled'] : TERMINAL);
    const seq = checkProof(floor);
    if (!rows.length) {
      const {revision} = journal.liveView(), targetStages = revokedAnchor ? [1] : [0, 1];
      const added = targetStages.map(n => {
        const {parts, ...fields} = newIntent(purchaseId, STAGES[n], keys[n], ZERO);
        return {...fields, intentId: ids[n], settlementId: ids[n], retained: parts, release: true, historySeq: seq, expectedRevision: revision};
      });
      const committed = await journal.updateUnderOwner(owner, doc => { (doc.settlementIntents ??= []).push(...added); });
      requireOwner(owner);
      if (journal.liveView().revision !== committed.revision) refuse(UNPROVEN);
      ({rows, events, anchorId, revokedAnchor} = pair());
      checkProof(seq);
    }
    const targetStages = revokedAnchor ? [1] : [0, 1];
    if (rows[0].state === 'open') for (const n of targetStages) if (!events[n].length) ledger.settle(keys[n], ids[n], ZERO, {release: true});
    const [anchor, payment] = keys.map(key => ledger.keyed(key));
    const expectedIds = [anchorId, ids[1]];
    if (![anchor, payment].every((r, n) => r.released && r.settlements.length === 1 && r.settlements[0].id === expectedIds[n])) refuse(UNPROVEN);
    // With all target events there from an earlier call, nothing above has saved the ledger.
    if (rows[0].state === 'open') await (targetStages.every(n => events[n].length) ? completeSaved : markDone)(owner, rows);
    return Object.freeze({anchor, payment});
  }

  /**
   * Reads the ledger once and returns purchaseId → the frozen list of its released stages, or null while any debit,
   * reservation, move, settlement or operator decision of that purchase is unfinished.
   */
  function releasedStages() {
    const {reservations, moves, settlementIntents, resolutionAudit = []} = journal.liveView(), all = ledger.keyedAll();
    if (!Array.isArray(resolutionAudit) || resolutionAudit.some(row => !row?.purchaseId || !row.state)) return () => null;
    return purchaseId => {
      const own = row => row.purchaseId === purchaseId, records = all.filter(own), keys = STAGES.map(stage => stageKey(purchaseId, stage));
      const unfinished = records.some(record => record.released !== true) ||
        reservations.some(row => own(row) && (row.state === 'open' || (row.state === 'linked' && !records.some(record => record.key === row.key)))) ||
        moves.some(move => move.state === 'open' && keys.includes(move.key)) ||
        settlementIntents.some(intent => own(intent) && intent.state === 'open') ||
        resolutionAudit.some(row => own(row) && row.state === 'pending');
      return unfinished ? null : Object.freeze(records.map(record => record.stage));
    };
  }

  let queue = Promise.resolve();
  const queued = fn => (...args) => {
    const result = queue.then(() => fn(...args));
    queue = result.catch(() => {});
    return result;
  };
  return Object.freeze({reserveForPurchase, bindReservedWrite, rolloverIfDue, coverage, registerStep, egressAllowed, checkBudget, releasedStages,
    settleStage: queued(settleStage), releaseUnsentStart: queued(releaseUnsentStart), reconcileAtOpen: queued(reconcileAtOpen)});
}
