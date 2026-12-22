import {randomUUID} from 'node:crypto';
import {reservationParts} from './fees.mjs';

const STAGES = ['anchor', 'payment'];
const MAX_ID_LENGTH = 256;
const INVALID = 'purchase_reservation_invalid';
const WITHHELD = 'purchase_budget_reconciliation_required';
const CONFLICT = 'purchase_reservation_key_conflict';
const CAP = 'purchase_budget_cap_exceeded';
const active = row => row.state === 'open' || row.state === 'linked';
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH;
const sameParts = (row, parts) => Object.entries(parts).every(([name, value]) => row.parts[name] === String(value));
const moved = (record, id) => record.moves.some(event => event.id === id);

function refuse(code = INVALID, cause) {
  throw Object.assign(new Error(code, {cause}), {code});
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

// A purchase can recover missing debits or unfinished moves. Neither exception grants coverage.
function compare(view, records, purchaseId, {parts, moveId} = {}) {
  const stages = {};
  const pending = [];
  let missing = false;
  const rows = view.reservations.filter(r => r.purchaseId === purchaseId);
  if (rows.some(r => r.binding && !active(r))) refuse(WITHHELD);
  for (const stage of STAGES) {
    const key = stageKey(purchaseId, stage);
    const record = records.find(r => r.key === key);
    const intents = rows.filter(r => active(r) && r.stage === stage);
    const [intent] = intents;
    if (intent && parts && !sameParts(intent, parts[stage])) refuse(CONFLICT);
    if (intents.length > 1 || (intent && (intent.key !== key || !validId(intent.intentId)))) refuse(WITHHELD);
    if (intent && view.reservations.some(r => r !== intent && r.intentId === intent.intentId)) refuse(WITHHELD);
    if (intent?.binding && (!record || !validBinding(stage, intent.binding) ||
        view.reservations.some(r => r !== intent && sameBinding(r.binding, intent.binding)))) refuse(WITHHELD);
    if (record) {
      if (!intent || record.purchaseId !== purchaseId || record.stage !== stage ||
          !sameParts(intent, record.parts) || record.settlements.length) refuse(WITHHELD);
    } else if (intent) {
      if (!parts || intent.state !== 'open') refuse(WITHHELD);
      missing = true;
    }
    const moves = view.moves.filter(m => m.key === key);
    if (moves.some(m => !intent || m.stage !== stage || (m.state === 'done' && (!record || !moved(record, m.moveId)))) ||
        record?.moves.some(event => !moves.some(m => m.moveId === event.id))) refuse(WITHHELD);
    const open = moves.filter(m => m.state === 'open');
    if (open.length > 1) refuse(WITHHELD);
    pending.push(...open);
    stages[stage] = {key, intent, record};
  }
  if (!missing && pending.some(m => !moved(stages[m.stage].record, m.moveId)) &&
      (!moveId || pending.some(m => m.moveId !== moveId + ':' + m.stage))) refuse(WITHHELD);
  return {stages, pending};
}

function newIntent(purchaseId, stage, key, amounts) {
  const parts = Object.fromEntries(Object.entries(amounts).map(([name, amount]) => [name, String(amount)]));
  return {intentId: randomUUID(), purchaseId, stage, key, parts, state: 'open'};
}

/**
 * Reserve and roll over a purchase under the wallet lock. Mutations resolve after the
 * journal commit. Coverage checks are synchronous and throw on missing or stale authority.
 */
export function createReservationLane(options) {
  const {ledger, journal} = options;
  for (const name of ['clock', 'isVerifiedEvidence', 'currentHistorySeq']) {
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
  async function closeRefused(owner, stages, key, error) {
    try {
      if (ledger.keyed(key)) refuse(WITHHELD, error);
      const absent = Object.values(stages).filter(s => !ledger.keyed(s.key));
      await write(owner, doc => {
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
  async function reserveForPurchase(owner, request) {
    requireOwner(owner);
    const {purchaseId, priceOs, storageReserveOs} = inputs(request, 'purchaseId');
    if (typeof priceOs !== 'bigint' || priceOs <= 0n || typeof storageReserveOs !== 'bigint' || storageReserveOs < 0n) refuse();
    const parts = reservationParts(priceOs, storageReserveOs);
    const {stages} = inspect(purchaseId, {parts});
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
    if (need) ledger.check(need, 'purchase');
    if (additions.length) await write(owner, doc => { doc.reservations.push(...additions); }, additions);
    requireOwner(owner);
    const pair = {};
    for (const stage of STAGES) {
      const {record, key} = stages[stage];
      try {
        pair[stage] = record ?? ledger.reserveKeyed(key, parts[stage], 'purchase');
      } catch (error) {
        if (error.code === CAP || error.code === CONFLICT) return closeRefused(owner, stages, key, error);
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

  async function rolloverIfDue(owner, request) {
    requireOwner(owner);
    const {purchaseId, moveId} = inputs(request, 'purchaseId', 'moveId');
    const {stages, pending} = inspect(purchaseId, {moveId});
    if (!pending.length) {
      const today = options.clock().toISOString().slice(0, 10);
      for (const stage of STAGES) {
        const {key, record} = stages[stage];
        const id = moveId + ':' + stage;
        if (record && !record.released && record.day !== today && !moved(record, id))
          pending.push({key, stage, moveId: id, state: 'open'});
      }
      if (!pending.length) return;
      await write(owner, doc => { doc.moves.push(...pending); });
    }
    requireOwner(owner);
    for (const m of pending) {
      if (!moved(stages[m.stage].record, m.moveId)) ledger.rollover(m.key, m.moveId);
    }
    await write(owner, doc => {
      for (const row of doc.moves) {
        if (pending.some(m => m.key === row.key && m.moveId === row.moveId)) row.state = 'done';
      }
    });
  }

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
  return Object.freeze({reserveForPurchase, bindReservedWrite, rolloverIfDue, coverage, registerStep, egressAllowed});
}
