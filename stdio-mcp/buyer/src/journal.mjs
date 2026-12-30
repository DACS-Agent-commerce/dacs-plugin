// Wallet-wide purchase journal.
//
// One file per keystore, `<realpath(keystore)>.purchases.json` (0600), beside an init marker
// `.purchase-initialized` that makes a later loss of the journal detectable. Every write goes to a
// fresh temp file, is fsynced, renamed over the journal, and the directory is fsynced. Updates are
// compare-and-set on `revision`, under one O_EXCL lock `<realpath(keystore)>.purchase-lock` shared by
// every buyer process for that wallet. The lock is never stolen on age: a crashed holder needs an
// operator to reconcile and remove it.
//
// Version 3 document:
//   { version: 3, revision: n, active: entryId | null, store?: { identity }, walletJournalId?: identity,
//     entries:   { [entryId]: { payment: <state>, agreementAnchor: <state> } },
//     reservations?: [...], moves?: [...], settlementIntents?: [...], resolutionAudit?: [...],
//     approvals?: {...}, useIntents?: {...}, approvalArchive?: <SHA-256> }
//   <state> is one of approved, issued, done, failed. A wallet entry also holds termsHash, state,
//   reservation, payee, amountOs and feeCeilingOs together. An entryId is the SDK's purchase ID, and
//   `reservation` is that same ID. `store` names the wallet's SQLite purchase store (purchase-store.mjs), and
//   `walletJournalId` the wallet's record of what it sent (wallet-journal.mjs).
// Approval maps have their own strict record validator. The journal schema checks all other keys.
// Finished approvals and the accounting of purchases that are over, paid or not, move to the same sealed .purchase-approvals.json file (0600).
// Nothing is deleted: the archive is written first, and the journal drops only what it reads back there.
// An `issued` agreement anchor or payment may have left the
// process, so that entry must be the one `active` holder until its outcome is reconciled, and no update
// may change or remove it. Only releaseIssuedAnchor and releaseIssuedPayment may, after settlement, and
// withdrawPaymentClaim, for one that is proven not to be signed.
import {deepFreeze} from './purchase-record.mjs';
import {isPurchaseId} from './purchase-id.mjs';
import * as nodeFs from 'node:fs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomBytes} from 'node:crypto';
import {dirname} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {
  accountingIds, APPROVAL_ARCHIVE_MAX_BYTES, checkApprovalMove, checkApprovalTransition, closedStages, isUnsentOnly, largestRest, MAX_APPROVAL_SECTION_BYTES, movedApprovals,
  operationIsOver, otherClosings, purchaseAccounting, purchaseRecords, readApprovalArchive, validateApprovalSection,
} from './approval-records.mjs';

/** Maximum serialized journal size, in bytes, on both read and write. */
export const PURCHASE_JOURNAL_MAX_BYTES = 1_048_576;
const JOURNAL_VERSION = 3;
/** Finished approvals leave the journal only while it is larger than this. */
const ARCHIVE_ABOVE_BYTES = 524_288;
/** Only these writes can hold a purchase active. */
const TRANSMITTING_KEYS = ['agreementAnchor', 'payment'];
const WRITE_STATES = ['approved', 'issued', 'done', 'failed'];
/** The write state whose outcome may have left the process: it holds the lane until reconciled. */
const HOLDING_STATES = ['issued'];
const MAX_TEXT_LENGTH = 256;
const MAX_STAGE_KEY_LENGTH = 1550; // A JSON-escaped purchase ID and its stage.
const MAX_MOVE_LENGTH = MAX_TEXT_LENGTH + ':payment'.length;
const MAX_RECORDS = 10_000;

const INVALID = 'purchase_journal_unreadable';
const UNCERTAIN = 'purchase_journal_commit_uncertain';
const CALLBACK_WRITE = {ownerCode: 'journal_update_not_locked', inCallback: true};

const text = {kind: 'text'}, amount = {kind: 'amount'}, optionalText = {...text, optional: true};
const stageFields = {stage: {kind: 'stage'}, key: {kind: 'stageKey'}};
/**
 * The only keys a journal document may hold, with each leaf's kind; anything else is refused.
 * The keys of an `each` map are SDK purchase IDs.
 */
export const JOURNAL_RECORD_SCHEMA = deepFreeze({fields: {
  version: {kind: 'version'},
  revision: {kind: 'revision'},
  active: {kind: 'active'},
  store: {optional: true, fields: {identity: {kind: 'identity'}}},
  walletJournalId: {kind: 'identity', optional: true},
  entries: {each: {
    fields: Object.fromEntries(TRANSMITTING_KEYS.map(key => [key, {kind: 'writeState'}])),
    group: {
      termsHash: {kind: 'hash'}, state: {kind: 'purchaseState'}, reservation: {kind: 'reservation'},
      payee: {kind: 'payee'}, amountOs: {kind: 'amount'}, feeCeilingOs: {kind: 'amount'},
    },
  }},
  approvals: {optional: true, approvalSection: true},
  useIntents: {optional: true, approvalSection: true},
  approvalArchive: {kind: 'hash', optional: true},
  archivedAccounting: {kind: 'flag', optional: true},
  withheldOrders: {optional: true, list: {fields: {
    purchaseId: {kind: 'reservation'}, originalRequestHash: {kind: 'hash'}, artifactHash: {kind: 'hash'}, closedRevision: {kind: 'revision'},
    contested: {kind: 'flag'},
  }}},
  reservations: {optional: true, list: {fields: {
    ...stageFields, purchaseId: text, intentId: text, state: {kind: 'intentState'},
    parts: {fields: {priceOs: amount, networkFeeOs: amount, storageFeeOs: amount}},
    code: optionalText, ledgerRevision: {kind: 'revision', optional: true},
    binding: {optional: true, fields: {operationId: optionalText, reservedWriteId: optionalText}},
  }}},
  moves: {optional: true, list: {fields: {...stageFields, moveId: {kind: 'moveId'}, state: {kind: 'moveState'}}}},
  settlementIntents: {optional: true, list: {fields: {
    ...stageFields, purchaseId: {kind: 'id'}, intentId: {kind: 'id'}, settlementId: {kind: 'id'}, release: {kind: 'flag'},
    retained: {fields: {priceOs: amount, networkFeeOs: amount, storageFeeOs: amount}},
    historySeq: {kind: 'revision'}, expectedRevision: {kind: 'revision'}, state: {kind: 'settlementState'}, code: optionalText,
  }}},
  resolutionAudit: {optional: true, list: {fields: {
    ...stageFields, purchaseId: {kind: 'id'}, kind: {kind: 'resolutionKind'},
    operatorId: {kind: 'operatorId'}, assertedAt: {kind: 'utcTime'}, state: {kind: 'auditState'},
    target: {fields: {
      intentId: {kind: 'id', optional: true},
      ledgerRevision: {kind: 'revision', optional: true},
      settlementId: {kind: 'id', optional: true},
    }},
  }}},
}});
const ENTRY = JOURNAL_RECORD_SCHEMA.fields.entries.each, PURCHASE_RECORD = {fields: {status: optionalText}, group: {...ENTRY.fields, ...ENTRY.group}};
function isUtcTime(v) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/.exec(v);
  if (!m) return false;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
const LEAVES = {
  stage: v => v === 'anchor' || v === 'payment',
  stageKey: v => typeof v === 'string' && v.length <= MAX_STAGE_KEY_LENGTH,
  moveId: v => typeof v === 'string' && v.length <= MAX_MOVE_LENGTH,
  intentState: v => ['open', 'linked', 'closed-refused', 'abandoned-no-write'].includes(v),
  moveState: v => v === 'open' || v === 'done',
  settlementState: v => ['open', 'done', 'closed-refused'].includes(v),
  resolutionKind: v => ['abandoned-no-write', 'link-ledger-only', 'replay-settlement'].includes(v),
  operatorId: v => typeof v === 'string' && v.length > 0 && v.length <= 128 && !/[\x00-\x1f\x7f-\x9f]/.test(v),
  utcTime: isUtcTime,
  auditState: v => v === 'pending' || v === 'done',
  id: v => typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXT_LENGTH,
  flag: v => typeof v === 'boolean',
  version: v => v === JOURNAL_VERSION,
  revision: v => Number.isSafeInteger(v) && v >= 0,
  active: v => v === null || isPurchaseId(v),
  identity: v => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v),
  text: v => typeof v === 'string' && v.length <= MAX_TEXT_LENGTH,
  writeState: v => WRITE_STATES.includes(v),
  hash: v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v),
  purchaseState: v => ['reserved', 'starting', 'started', 'paying', 'executed', 'failed'].includes(v),
  reservation: isPurchaseId,
  payee: v => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v),
  amount: v => typeof v === 'string' && /^(0|[1-9][0-9]{0,38})$/.test(v),
};

/** An Error whose message and `code` are the short code; no value from a document enters it or its cause. */
function journalError(code, cause, details) {
  return Object.assign(new Error(code, cause === undefined ? undefined : {cause}), {code}, details);
}
const plain = v => !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Whether a value has the shape of a schema node. A key the schema does not name throws
 * purchase_journal_field_unknown with its path, at any depth and whatever else is wrong. An array index
 * counts as a key, so the search goes no deeper than the schema.
 */
function matches(node, value, path) {
  if (node.approvalSection) return plain(value);
  const isObject = value !== null && typeof value === 'object';
  if (node.list && Array.isArray(value)) {
    const indices = Object.keys(value);
    let valid = value.length <= MAX_RECORDS && indices.length === value.length;
    for (const key of indices) {
      if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)
        throw journalError('purchase_journal_field_unknown', undefined, {path: [...path, key].join('.')});
      valid = matches(node.list, value[key], [...path, key]) && valid;
    }
    return valid;
  }
  // A partial group leaves its keys outside the schema, just like any other unknown field.
  const fields = isObject && node.group && Object.keys(node.group).every(key => Object.hasOwn(value, key))
    ? {...node.fields, ...node.group} : node.fields;
  if (isObject && !node.each) {
    const unknown = Object.keys(value).find(key => !Object.hasOwn(fields ?? {}, key));
    if (unknown !== undefined) throw journalError('purchase_journal_field_unknown', undefined, {path: [...path, unknown].join('.')});
  }
  if (node.kind) return LEAVES[node.kind](value);
  if (!isObject || node.list) return false;
  const keys = Object.keys(node.each ? value : fields);
  let valid = plain(value) && (!node.each || (keys.length <= MAX_RECORDS && keys.every(isPurchaseId)));
  for (const key of keys) {
    const child = node.each ?? fields[key];
    if (child.optional === true && !Object.hasOwn(value, key)) continue;
    // A fault does not end the loop, so an unknown key behind it is still named.
    valid = Object.hasOwn(value, key) && matches(child, value[key], [...path, key]) && valid;
    // Another version has its own schema, so this one does not judge the rest of that document.
    if (child.kind === 'version' && !valid) return false;
  }
  return valid;
}
function checkNode(node, value, path) {
  if (!matches(node, value, path)) throw journalError(INVALID);
}
/** Checks that an entry reserves under its own SDK purchase ID. An entry without a reservation passes. */
function checkReservations(document) {
  for (const [id, {reservation}] of Object.entries(document.entries)) {
    if (reservation === undefined) continue;
    if (reservation !== id) throw journalError(INVALID);
  }
}
/** A private copy of a saved purchase: a status, the eight fields of a full entry, or both. Refuses purchase_record_refused. */
export function checkPurchaseRecord(record) {
  let copy, cause;
  // The clone error quotes the value it cannot copy, so it is not kept as the cause.
  try { copy = structuredClone(record); } catch { throw journalError('purchase_record_refused'); }
  try { if (matches(PURCHASE_RECORD, copy, ['purchase']) && Object.keys(copy).length) return copy; } catch (error) { cause = error; }
  throw journalError('purchase_record_refused', cause);
}
const holds = entry => TRANSMITTING_KEYS.some(key => HOLDING_STATES.includes(entry[key]));
const entryOf = (document, id) => document.entries[id];
const holderOf = document => Object.keys(document.entries).filter(id => holds(entryOf(document, id)));
/** Whether the journal itself shows an unfinished reservation, day move, settlement or resolution for purchase `id`. A linked reservation of a
 * purchase that sent nothing stays, and only the ledger knows its day. */
function hasOpenAmount(document, id) {
  const {reservations = [], moves = [], settlementIntents = [], resolutionAudit = []} = document, isUnsent = sentNothing(document, id);
  const keys = ['anchor', 'payment'].map(stage => JSON.stringify([id, stage]));
  const released = stage => settlementIntents.some(row => row.purchaseId === id && row.stage === stage && row.state === 'done' && row.release === true);
  return reservations.some(row => row.purchaseId === id && (row.state === 'open' || (row.state === 'linked' && !isUnsent && !released(row.stage))))
    || moves.some(row => row.state === 'open' && keys.includes(row.key))
    || settlementIntents.some(row => row.purchaseId === id && row.state === 'open')
    || !Array.isArray(resolutionAudit) || resolutionAudit.some(row => row.purchaseId === id && row.state === 'pending');
}
const sealedRecord = (sealed, purchaseId) => sealed[purchaseId];
const archivedSection = (id, record) => ({approvals: {[id]: record.approvals}, useIntents: {[id]: record.useIntents}});
// A snapshot can check a moved purchase against its own seal without adding it to the live maps.
const snapshotArchives = new WeakMap();
/** Even a later, still active claim must check the seal of earlier paid purchases. */
export function checkArchivedAccounting(snapshot) {
  if (snapshot.archivedAccounting && !snapshotArchives.get(snapshot)?.()) throw journalError('approval_archive_missing');
}
export function savedApprovalSection(view, id, archived = snapshotArchives.get(view)) {
  if (Object.hasOwn(view.approvals ?? {}, id) || Object.hasOwn(view.useIntents ?? {}, id)) return view;
  const record = archived?.(id);
  if (!record) return view;
  const section = archivedSection(id, record);
  checkApprovals({...section, revision: view.revision});
  if (!closedStages(section, id)) throw journalError('approval_intent_invalid');
  return deepFreeze(section);
}
// Only a slot read from the sealed archive carries its first approval into this journal view.
const archivedOrders = new WeakMap();
/** A withheld confirmation belongs only to the exact closed order record and approval saved with it. */
export function withheldOrder(document, id, slot) {
  const archived = archivedOrders.get(slot);
  const first = document.approvals?.[id]?.[1] ?? (archived && archived.id === id && archived.orders === document.withheldOrders ? archived.first : null);
  return matchingProof(document, id, slot, first);
}
function matchingProof({withheldOrders = [], store, walletJournalId}, id, slot, first) {
  if (!store?.identity || !walletJournalId || !first?.closed || !slot?.closed || slot.writeState !== 'issued') return null;
  return withheldOrders.find(row => row.purchaseId === id && row.originalRequestHash === slot.originalRequestHash
    && row.closedRevision === first.closedRevision) ?? null;
}
/** A withheld order counts as unsent only when it was the sole claimed write. */
export function sentNothing(document, id) {
  const order = document.useIntents?.[id]?.['1:anchor-create'];
  return isUnsentOnly(document, id) || (withheldOrder(document, id, order)?.contested === false && closedStages(document, id)?.length === 1);
}
/** Whether the journal shows an amount that is reserved for purchase `id` and not released. */
export const isReserved = ({reservations = [], settlementIntents = []}, id) => reservations.some(({purchaseId, stage, state}) => purchaseId === id && ['open', 'linked'].includes(state)
  && !settlementIntents.some(row => row.purchaseId === id && row.stage === stage && row.state === 'done' && row.release === true));
/**
 * The closed paid stages of purchase `id` that the journal itself allows to move to the archive, or null.
 * Keeps `except`, the active purchase, any entry holding an issued write, any open or unreleased reservation, day move or settlement, and
 * any unfinished resolution. For a purchase that sent nothing, the ledger must show too that the day of its reservation is over.
 */
export function archivableStages(document, id, except) {
  if (id === except || document.active === id || holds(document.entries?.[id] ?? {}) || hasOpenAmount(document, id)) return null;
  return closedStages(document, id);
}
/** Checks that `active` names an entry, and that it names the one entry holding an outcome if there is one. */
function checkActive(document) {
  if (document.active !== null && !Object.hasOwn(document.entries, document.active)) throw journalError(INVALID);
  const holders = holderOf(document);
  if (holders.length > 1 || (holders.length === 1 && document.active !== holders[0])) throw journalError('purchase_journal_active_holder_invalid');
}

/** A settlement intent carries a code exactly when a refusal closed it. */
function checkSettlementCodes({settlementIntents = []}) {
  if (settlementIntents.some(i => (i.state === 'closed-refused') !== Object.hasOwn(i, 'code'))) throw journalError(INVALID);
}
const AUDIT_TARGET = {'abandoned-no-write': 'intentId', 'link-ledger-only': 'ledgerRevision', 'replay-settlement': 'settlementId'};
/** A resolution audit row is pending only for a replay and holds only the target key of its kind. */
function checkResolutionAudit({resolutionAudit = []}) {
  for (const row of resolutionAudit) {
    const keys = Object.keys(row.target);
    if (!row.key.length || (row.state === 'pending' && row.kind !== 'replay-settlement') ||
        keys.length !== 1 || keys[0] !== AUDIT_TARGET[row.kind]) throw journalError(INVALID);
  }
}

const approvalSection = ({approvals = {}, useIntents = {}}) => ({approvals, useIntents});

/** Checks a change of the approval records. Only a new seal may drop any, and a purchase that has moved gets no new approval. */
function checkApprovalChange(previous, section, document, openArchive, whole) {
  if (!whole && document.archivedAccounting !== previous.archivedAccounting) throw journalError('approval_transition_invalid');
  if (document.approvalArchive !== previous.approvalArchive) {
    const next = whole ? document : {...section, approvalArchive: document.approvalArchive};
    return checkApprovalMove(previous, next, openArchive(previous), whole);
  }
  checkApprovalTransition(previous, section);
  const added = Object.keys(section.approvals).filter(id => !Object.hasOwn(previous.approvals, id));
  // No entry, reservation, move or settlement of a purchase that has moved whole comes back either.
  const known = previous.archivedAccounting && accountingIds(previous), returned = known ? [...accountingIds(document)].filter(id => !known.has(id)) : [];
  if (!added.length && !returned.length) return;
  const {sealed} = openArchive(previous);
  if (added.some(id => Object.hasOwn(sealed, id)) || returned.some(id => sealedRecord(sealed, id)?.accounting)) throw journalError('approval_binding_closed');
}

function checkApprovals(document, previous, openArchive, whole) {
  const section = approvalSection(document);
  validateApprovalSection(section);
  if (previous) checkApprovalChange(previous, section, document, openArchive, whole);
  for (const [id, records] of Object.entries(section.approvals)) {
    for (const [key, record] of Object.entries(records)) {
      if (!record.closed) continue;
      if (!previous && record.closedRevision > document.revision) throw journalError('approval_intent_invalid');
      if (previous && !previous.approvals[id]?.[key]?.closed && record.closedRevision !== document.revision + 1)
        throw journalError('approval_transition_invalid');
    }
  }
}

/**
 * Validates a whole version-3 document and returns it.
 * Throws purchase_journal_field_unknown (with the key `path`) for a key outside JOURNAL_RECORD_SCHEMA at
 * any depth, purchase_journal_active_holder_invalid unless the one entry holding an outcome is `active`,
 * approval_intent_invalid for invalid approval records and purchase_journal_unreadable for other shape errors
 * or a reservation that does not belong to its entry's ID.
 */
export function validateJournal(document) {
  checkNode(JOURNAL_RECORD_SCHEMA, document, []);
  checkReservations(document);
  checkSettlementCodes(document);
  checkResolutionAudit(document);
  checkActive(document);
  checkApprovals(document);
  return document;
}

/** A copy of the entry holding an outcome, taken before a mutator edits the document in place, or null. */
function heldEntry(document) {
  const [id] = holderOf(document);
  return id === undefined ? null : {id, entry: structuredClone(document.entries[id])};
}
/**
 * Refuses an update that changed or removed the held entry. Its outcome may have left the process and an
 * update brings no evidence of what became of it, so the entry stays as it was and checkActive keeps
 * `active` on it. Nothing else decides whether such an entry may change: evidence from the outcome's own
 * source belongs here.
 */
function requireHeldEntry(held, document) {
  if (held && !isDeepStrictEqual(document.entries[held.id], held.entry)) throw journalError('purchase_journal_active_holder_invalid');
}
/** Checks what a mutator left while it still carries the revision it was read at, which must be able to rise by one. */
function checkCandidate(document, revision, held) {
  checkNode(JOURNAL_RECORD_SCHEMA, document, []);
  if (document.revision !== revision || !LEAVES.revision(revision + 1)) throw journalError(INVALID);
  checkSettlementCodes(document);
  checkResolutionAudit(document);
  requireHeldEntry(held, document);
  checkReservations(document);
  checkActive(document);
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
/** The purchase whose payment may be out, or null. Its result, its stop and one renewal must always find room. */
const paying = ({active, entries}) => isPurchaseId(active) && entries[active]?.payment === 'issued' ? active : null;
/** Whether the largest rest of `id`, and of a purchase whose payment may be out, fits both bounds. `spare` bytes of it may be missing. */
function hasRoom(document, id, spare = 0) {
  let section = jsonBytes(approvalSection(document)) - spare, file = jsonBytes(document) - spare;
  for (const each of new Set([id, paying(document) ?? id])) {
    const rest = largestRest(document, each);
    section += rest.section;
    file += rest.section + rest.other;
  }
  return section <= MAX_APPROVAL_SECTION_BYTES && file <= PURCHASE_JOURNAL_MAX_BYTES;
}
/** What the journal knows of a payment. An issued one counts as unknown until its settlement is saved. */
function paymentState({entries, useIntents = {}, settlementIntents = []}, id) {
  const slot = useIntents[id]?.['2:payment'], payment = entries[id]?.payment;
  const result = settlementIntents.findLast(row => row.purchaseId === id && row.stage === 'payment' && row.state === 'done');
  if (result) {
    if (result.retained.priceOs !== '0') return 'sent';
    if (result.release && result.settlementId.endsWith(':failed-unused')) return 'superseded';
    return Object.values(result.retained).every(part => part === '0') ? 'not sent' : 'failed';
  }
  if (payment === 'done') return 'sent';
  if (payment === 'failed' || (payment !== 'issued' && (!slot || slot.writeState === 'approved'))) return 'not sent';
  return 'unknown';
}
const PAYMENT_TEXT = {sent: 'was sent', failed: 'was sent and failed. The network fee was charged',
  superseded: 'was superseded by another verified payment using the same wallet number. The network fee still counts toward the daily limit',
  'not sent': 'was not sent', unknown: 'may have been sent, and its result is not known yet'};
const retry = 'Finish or close other purchases, then start again. A purchase that ended before its order record was sent makes room once the day of its reservation is over (UTC).';
const retryPayment = 'Finish or close other purchases, then approve the payment again.';
const restart = 'Close this purchase and start a new one.';
const resume = "Resume this purchase to finish it: that moves finished purchases to the archive and reads this payment's result back. It never signs or sends again.";
const paymentOf = state => state === 'superseded' ? 'unknown' : state === 'failed' ? 'sent' : state;
function fullText(id, state, step = state === 'not sent' ? restart : resume) {
  return `The purchase history is full. The payment of purchase ${id} ${PAYMENT_TEXT[state]}. ${step}`;
}
/** The payment status is 'sent', 'not sent' or 'unknown'. The message is null while there is room. */
export function purchaseRoom(document, id) {
  const room = hasRoom(document, id), state = paymentState(document, id);
  return Object.freeze({room, payment: paymentOf(state), message: room ? null : fullText(id, state)});
}
/** Check the whole purchase before Start, or the rest before the payment's approval is saved and just before the payment is issued. */
export function requireRoom(document, id) {
  if (!hasRoom(document, id)) throw historyFull(id, 'not sent', paying(document) === id ? restart : document.approvals?.[id] ? retryPayment : retry);
}
const historyFull = (purchaseId, state, step) => journalError('purchase_history_full', undefined,
  {purchaseId, payment: paymentOf(state), message: fullText(purchaseId, state, step)});
/** Compare other purchases at their closed sizes, even in an older journal already short of room. */
function bytesWithout(document, id) {
  const {entries, approvals = {}, useIntents = {}, reservations = [], moves = [], settlementIntents = [], resolutionAudit = [], store, walletJournalId} = document;
  const keys = ['anchor', 'payment'].map(stage => JSON.stringify([id, stage]));
  const drop = map => Object.fromEntries(Object.entries(map).filter(([key]) => key !== id));
  const closing = otherClosings(document, id);
  const section = jsonBytes({approvals: drop(approvals), useIntents: drop(useIntents)}) + closing.section;
  const file = section + closing.other + jsonBytes([store, walletJournalId, drop(entries), ...[reservations, moves, settlementIntents, resolutionAudit].map(rows => rows.filter(row => !keys.includes(row.key)))]);
  return {section, file};
}
/** Other purchases and further renewals must leave enough room for the payment's result. */
function keepRoom(next, {id, others, round}) {
  const renewed = (next.approvals?.[id]?.R?.round ?? 0) > round;
  const after = bytesWithout(next, id);
  const grew = after.section > others.section || after.file > others.file;
  if ((grew && !hasRoom(next, id)) || (renewed && !hasRoom(next, id, largestRest(next, id).renewal))) throw historyFull(id, paymentState(next, id));
}

/** Project the reservation lane's live fields without treating an unreadable operator log as an empty one. */
export function laneView(document) {
  const {revision, store, walletJournalId, entries, reservations = [], moves = [], settlementIntents = []} = document;
  const view = {revision, ...(store && {store}), ...(walletJournalId && {walletJournalId}), entries, reservations, moves, settlementIntents, resolutionAudit: []};
  if (document.withheldOrders) view.withheldOrders = document.withheldOrders;
  if (Object.hasOwn(document, 'resolutionAudit')) {
    try { view.resolutionAudit = document.resolutionAudit ?? null; } catch { view.resolutionAudit = null; }
  }
  return view;
}

/** The purchases whose accounting came from the archive, by the entries of their view. One that never started has no entry. */
const archivedIds = new WeakMap();
export const isArchivedEntry = ({entries}, id) => archivedIds.get(entries)?.has(id) === true;
const LISTS = ['reservations', 'moves', 'settlementIntents', 'resolutionAudit'];

// Keep the journal and its bounds active-only. Lane readers still see exactly one intent per
// ledger event, including bindings and move history needed for the ordinary two-way checks.
function withAccounting(lane, sealed) {
  const view = {...lane, entries: {...lane.entries}}, ids = new Set();
  const activeKeys = new Set(LISTS.flatMap(name => lane[name].map(row => row.key)));
  for (const name of LISTS) view[name] = lane[name].slice();
  for (const [id, {accounting}] of Object.entries(sealed)) {
    if (!accounting) continue;
    if (accounting.reservations.some(row => activeKeys.has(row.key))) throw journalError('approval_archive_conflict');
    ids.add(id);
    if (accounting.entry) view.entries[id] = accounting.entry;
    for (const name of LISTS) accounting[name].forEach(row => view[name].push(row));
  }
  archivedIds.set(view.entries, ids);
  return deepFreeze(view);
}
/** A snapshot of read() with the accounting of every moved purchase put back, and the approvals of `id` if it moved whole. A reader then
 * answers as before the move, or the archive's own refusal passes through. */
export function withMoved(snapshot, id) {
  if (!snapshot.archivedAccounting) return snapshot;
  const sealed = snapshotArchives.get(snapshot)?.();
  if (!sealed) throw journalError('approval_archive_missing');
  const lane = {...snapshot, ...Object.fromEntries(LISTS.map(name => [name, snapshot[name] ?? []]))}, record = sealedRecord(sealed, id);
  if (record?.accounting) for (const name of ['approvals', 'useIntents']) lane[name] = {...snapshot[name], [id]: record[name]};
  const whole = withAccounting(lane, sealed);
  snapshotArchives.set(whole, key => key === undefined ? sealed : sealedRecord(sealed, key));
  return whole;
}

/** The rows of a purchase if each has its own key and no saved confirmation still refers to it, or null. */
function ownAccounting(document, id) {
  const account = purchaseAccounting(document, id), rows = LISTS.flatMap(name => account[name]);
  if ((!account.entry && !rows.length) || document.withheldOrders?.some(row => row.purchaseId === id)) return null;
  return rows.some(row => row.key !== JSON.stringify([id, row.stage])) ? null : account;
}
/**
 * Whether the rows of a purchase that ended without a verified delivery can leave. Each stage that was claimed or marked done needs its own
 * saved, releasing settlement. Only a purchase that sent nothing has none, and then no payment may have been bound. A payment that may
 * still land has neither, so it stays.
 */
function endedAccounting(document, id) {
  const account = ownAccounting(document, id), claimed = closedStages(document, id);
  if (!account || !claimed || holds(account.entry ?? {})) return false;
  const marks = {anchor: account.entry?.agreementAnchor, payment: account.entry?.payment};
  if (sentNothing(document, id)) return !Object.values(marks).includes('done') && !account.reservations.some(row => row.stage === 'payment' && row.binding);
  return Object.keys(marks).every(stage => (marks[stage] !== 'done' && !claimed.includes(stage))
    || account.settlementIntents.some(row => row.stage === stage && row.state === 'done' && row.release));
}

// A paid purchase is over once it is delivered and read back, or rejected. The rows must show the same two executed writes for both.
const finishedAccounting = (document, id, operation) => operation?.id === id && operation.status === 'settled_verified' && !!operation.state?.protocol
  && operationIsOver(operation) && paidAccounting(document, id);
function paidAccounting(document, id) {
  const {entry, reservations, settlementIntents} = ownAccounting(document, id) ?? {};
  if (entry?.reservation !== id || entry.agreementAnchor !== 'done' || entry.payment !== 'done') return false;
  const {slots} = purchaseRecords(document, id);
  // An older issued slot has no writeState. A claim or a saved refusal cannot stand for an issued write.
  if (![slots['1:anchor-create'], slots['2:payment']].every(slot => slot && (slot.writeState ?? 'issued') === 'issued')) return false;
  return ['anchor', 'payment'].every(stage => {
    const linked = reservations.filter(row => row.stage === stage && row.state === 'linked');
    const done = settlementIntents.filter(row => row.stage === stage && row.state === 'done');
    return linked.length === 1 && linked[0].binding?.operationId === id && done.length === 1
      && done[0].release && done[0].settlementId.endsWith(':executed');
  });
}

/** What an answer of `isOver` lets leave besides the approvals. A plain true moves the approvals alone. */
const LEAVING = {paid: paidAccounting, ended: endedAccounting, either: (document, id) => paidAccounting(document, id) || endedAccounting(document, id)};
/**
 * The purchases that may leave `document` now: `ids` with their approvals, `whole` with their accounting too. One whose approvals moved
 * earlier is looked at again while its rows are still here. `sealed` holds what has moved.
 */
function movable(document, sealed, except, isOver) {
  const {approvals = {}} = document, ids = [], whole = [];
  const left = [...accountingIds(document)].filter(id => !Object.hasOwn(approvals, id) && Object.hasOwn(sealed, id));
  for (const id of [...Object.keys(approvals), ...left]) {
    const isLeft = !Object.hasOwn(approvals, id), source = isLeft ? {...document, ...archivedSection(id, sealedRecord(sealed, id))} : document;
    const stages = archivableStages(source, id, except);
    if (!stages || (isLeft && !LEAVING.either(source, id))) continue;
    const over = isOver(id, stages, sentNothing(source, id)), isKnown = Object.hasOwn(LEAVING, over), isWhole = isKnown && LEAVING[over](source, id);
    if (isWhole) whole.push(id);
    if (isWhole || (!isLeft && (over === true || isKnown))) ids.push(id);
  }
  return {ids, whole};
}
/**
 * The journal as a move would leave it, for a room check that moves nothing: `{document, used, isFull}`. `used` names every purchase that has
 * moved. `isFull` says that the archive file has no room for the move, and then `document` is the snapshot. An archive that cannot be read
 * counts as empty here: the first approval refuses it before anything is signed. Accounting leaves only when `isOver`, the move's own check, says so.
 */
export function afterMove(snapshot, isDayOver, isOver) {
  let sealed;
  try { sealed = snapshotArchives.get(snapshot)?.(); } catch { /* see above */ }
  const used = Object.keys(sealed ??= {}), {ids, whole} = movable(snapshot, sealed, undefined, (id, stages, isUnsent) => (!isUnsent || isDayOver(id)) && (isOver(id, stages, isUnsent) || true));
  if (!ids.length) return {document: snapshot, used, isFull: false};
  const {text, members} = movedApprovals(snapshot, {moved: sealed}, ids, whole);
  return Buffer.byteLength(text) > APPROVAL_ARCHIVE_MAX_BYTES ? {document: snapshot, used, isFull: true} : {document: {...snapshot, ...members}, used, isFull: false};
}

function tooLarge(action = '') {
  return journalError('purchase_journal_invalid', undefined,
    {message: `purchase journal${action} larger than ${PURCHASE_JOURNAL_MAX_BYTES} bytes`});
}

function readBounded(fs, path) {
  const fd = fs.openSync(path, 'r');
  try {
    const bytes = Buffer.allocUnsafe(PURCHASE_JOURNAL_MAX_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset);
      if (!count) return bytes.toString('utf8', 0, offset);
      offset += count;
    }
    throw tooLarge();
  } finally { fs.closeSync(fd); }
}

function syncPath(fs, path) {
  const fd = fs.openSync(path, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function removeQuietly(fs, path) {
  // Best effort: a file left behind is never read as state and never blocks a later write.
  try { fs.unlinkSync(path); } catch { /* see above */ }
}

/**
 * Writes bytes to a fresh exclusive temp file, fsyncs it, renames it over `path`, then fsyncs the
 * directory. A failure before the rename removes that temp file and rethrows the original error;
 * a failure of the directory fsync throws purchase_journal_commit_uncertain with it as the cause,
 * because the new bytes may already be in place.
 */
function writeDurably(fs, path, bytes) {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const data = Buffer.from(bytes);
  const fd = fs.openSync(temp, 'wx', 0o600);
  let failure;
  try {
    for (let offset = 0; offset < data.length;) offset += fs.writeSync(fd, data, offset, data.length - offset);
    fs.fsyncSync(fd);
  } catch (error) { failure = error; }
  try { fs.closeSync(fd); } catch (error) { failure ??= error; }
  if (!failure) try { fs.renameSync(temp, path); } catch (error) { failure = error; }
  if (failure) { removeQuietly(fs, temp); throw failure; }
  try { syncPath(fs, dirname(path)); } catch (cause) { throw journalError(UNCERTAIN, cause); }
}

/**
 * Durably replaces the file at `path` with `bytes`; resolves once the directory is fsynced.
 * Rejects with the original error when nothing was committed, or with purchase_journal_commit_uncertain.
 */
export async function durableWrite(path, bytes) {
  writeDurably(nodeFs, path, bytes);
}

// In-process callers of one lock path wait in this queue; another process is refused by O_EXCL.
const queues = new Map();
/** A path stays queued until the last local holder has finished releasing its lock. */
export function hasWalletLock() { return queues.size !== 0; }
// The lock paths the current async chain holds, so a nested update or withLock refuses instead of waiting on itself.
const heldLocks = new AsyncLocalStorage();
const holding = lockPath => heldLocks.getStore()?.get(lockPath)?.held === true;

/** Whether `path` still names the file open as `fd`. Without a clear answer it does not. As plain numbers, large file numbers would be rounded. */
function isOpenFile(fs, fd, path) {
  try {
    const mine = fs.fstatSync(fd, {bigint: true}), named = fs.lstatSync(path, {bigint: true});
    return mine.ino === named.ino && mine.dev === named.dev;
  } catch { return false; }
}

/** Whether the keystore has exactly one hard link. A second name has a wallet lock of its own. Without a clear answer it has not. */
function hasOneName(fs, keystore) {
  try { return fs.statSync(keystore).nlink === 1; } catch { return false; }
}

async function withWalletLock(fs, {lock: lockPath, keystore}, fn) {
  // Only open() comes here from inside a held lock. Without whileLocked its work is synchronous, so it ends before the release.
  if (holding(lockPath)) return fn();
  const previous = queues.get(lockPath) ?? Promise.resolve();
  let release; const mine = new Promise(resolve => { release = resolve; });
  const tail = previous.then(() => mine);
  queues.set(lockPath, tail);
  await previous;
  try {
    if (!hasOneName(fs, keystore)) throw journalError('keystore_hard_linked');
    let fd;
    try { fd = fs.openSync(lockPath, 'wx', 0o600); } catch (cause) {
      if (cause.code === 'EEXIST') throw journalError('journal_locked', cause);
      if (['EACCES', 'EPERM', 'EROFS'].includes(cause.code)) throw journalError('journal_folder_not_writable', cause);
      throw cause;
    }
    const token = {held: true, isOwn: () => isOpenFile(fs, fd, lockPath), hasOneName: () => hasOneName(fs, keystore)};
    try {
      // The pid is a hint for the operator; the lock holds by the file existing.
      try { fs.writeSync(fd, JSON.stringify({pid: process.pid})); } catch { /* see above */ }
      return await heldLocks.run(new Map([...(heldLocks.getStore() ?? []), [lockPath, token]]), fn);
    } finally {
      token.held = false;
      // A lock that cannot be removed stays in place and refuses later callers. A file that took its place belongs to someone else.
      const own = isOpenFile(fs, fd, lockPath);
      try { fs.closeSync(fd); } finally { if (own) removeQuietly(fs, lockPath); }
    }
  } finally {
    release();
    if (queues.get(lockPath) === tail) queues.delete(lockPath);
  }
}

/**
 * Creates the journal handle for one keystore. Construction touches no file. Without an explicit
 * owner, update and withLock take the wallet lock themselves and refuse journal_update_not_locked
 * if their caller already holds it.
 * Returns a handle with these operations:
 * - open({whileLocked}): under the wallet lock, creates the journal and its init marker once, or reads them.
 *   It then awaits the optional whileLocked() before the release; a failure there rejects open().
 *   Pass whileLocked only when the caller does not hold the lock already.
 * - read(): the current document.
 * - update(mutator): under the lock, rereads, refuses purchase_journal_conflict unless the revision
 *   equals the one this handle last read or committed, lets `mutator` edit a private copy in place
 *   (it must return nothing and leave `revision` alone), validates it, then bumps the revision and
 *   writes durably. A result that changes or removes the entry with an `issued` write, or moves
 *   `active` off it, refuses purchase_journal_active_holder_invalid; an unknown key refuses
 *   purchase_journal_field_unknown. Approval errors keep their codes. An oversized journal refuses
 *   purchase_journal_invalid and other invalid results refuse purchase_journal_write_refused.
 *   Calls on one handle run in turn, each mutator seeing the latest document.
 * - update(mutator, {expectedRevision, owner}): queues the same edit alongside updateUnderOwner.
 *   Requires the live owner in its withLock callback or refuses journal_update_not_locked.
 *   A missing or invalid revision throws TypeError('expected_revision_invalid'). The revision must
 *   match both disk and the owner's view and be safe to increment, or the call refuses
 *   purchase_journal_conflict before mutation. Success publishes the new view and returns the
 *   frozen document after the directory sync.
 * - withLock(fn, {owner}): runs fn under the lock, reusing an explicit live owner when supplied.
 *   A new lock passes fn a capability only for an initialized journal. It expires on return.
 * - isLive(owner) checks that capability, and each time that the lock path still names the held file. isInOwnerCallback(owner) also checks the async context.
 * - isLockLost() is true while a capability is out and the lock path does not clearly name the held file, or the keystore has a second name.
 *   A second name alone leaves isLive as it is, so that what a purchase did can still be saved.
 * - liveView() returns frozen entries and reservation state or throws purchase_lane_owner_required.
 * - approvalView(owner) returns frozen approval maps or refuses a missing or unusable owner.
 * - updateApprovals(owner, transition, newPurchase, purchaseId) returns {revision, unchanged} or rejects on owner or record errors.
 *   Returning the input section unchanged skips the write. With `newPurchase` it first refuses purchase_history_full
 *   unless the largest rest of that purchase fits, which for a new one is the largest whole purchase. With purchaseId a save over either bound reports that purchase’s payment status.
 * - archiveApprovals(owner, isOver, purchaseId, paidId, operation) moves every closed purchase for which the synchronous isOver(purchaseId, claimedStages)
 *   returns true, once the journal is above half its bound, or with `purchaseId` once that purchase lacks room for its
 *   largest rest. With paidId, moves just that closed purchase after both settlements, regardless of space. Resolves how many moved. Refuses approval_archive_write_failed.
 *   A paid operation that is over can also move its entry and accounting, including after an earlier approval-only move. Without paidId an
 *   isOver answer of 'paid' or 'ended' does the same for a purchase whose rows prove that end. While the archive has no room nothing moves,
 *   and a purchase that needs the room refuses approval_archive_full.
 * - archivedApproval(owner, purchaseId) returns the frozen {approvals, useIntents, accounting?} of a moved purchase, or null.
 *   Both, and any new purchase in the approval maps, refuse approval_archive_missing, approval_archive_invalid or
 *   approval_archive_conflict while the archive is not the sealed one. Reading the journal alone needs no archive.
 * - archivedBlock(document) returns {id} for an archived order without matching uncontested proof, or null.
 *   Check it before a purchase or paid write, including a payment for an order still in the journal.
 * - updateUnderOwner(owner, mutator) queues a revision-checked update under the held lock.
 *   An uncertain commit disables owner reads and writes until the next acquisition.
 * - releaseIssuedAnchor(owner, {purchaseId, expectedRevision, isProven}) marks an issued order done on its saved execution and live proof.
 * - releaseIssuedPayment(owner, {purchaseId, to, expectedRevision, isProven}) moves that entry's payment from `issued` to `done`,
 *   or to `failed` after a saved fee-only settlement, and changes nothing else. Resolves {revision}. Refuses purchase_lane_owner_required, then
 *   purchase_journal_conflict, then purchase_journal_active_holder_invalid for another entry or `to`, or unless isProven()
 *   returns exactly true directly before the write.
 * - withdrawPaymentClaim(owner, {purchaseId, expectedRevision, isProven}) takes back the claim of a payment that was not signed: in one write
 *   the entry's payment and its slot go from `issued` to `approved` and `active` to null, and nothing else changes. Same answer and refusals.
 * While the payment of one purchase may be out, a save for another purchase that would take the room its result still
 * needs refuses purchase_history_full, and so does a further renewal of it.
 * Documents are returned deep-frozen. After purchase_journal_commit_uncertain the handle refuses
 * updates until a read has fsynced the journal and its directory and read the actual revision.
 * Refusals: keystore_hard_linked, journal_locked, journal_folder_not_writable, journal_update_not_locked, purchase_journal_unreadable,
 * purchase_journal_missing_reconciliation_required and the validateJournal codes.
 * `fsImpl` replaces node:fs for fault injection.
 */
export function createPurchaseJournal({keystorePath, fsImpl = nodeFs}) {
  const fs = fsImpl;
  let paths = null, expectedRevision = null, uncertain = false;

  function resolvePaths() {
    if (paths) return paths;
    let base;
    try { base = fs.realpathSync(keystorePath); } catch (cause) { throw journalError(INVALID, cause); }
    paths = {keystore: base, journal: `${base}.purchases.json`, approvals: `${base}.purchase-approvals.json`, marker: `${base}.purchase-initialized`, lock: `${base}.purchase-lock`, directory: dirname(base)};
    return paths;
  }
  function readDocument(p) {
    let text;
    try { text = readBounded(fs, p.journal); } catch (cause) {
      if (cause.code === 'purchase_journal_invalid') throw cause;
      if (cause.code === 'ENOENT' && fs.existsSync(p.marker)) throw journalError('purchase_journal_missing_reconciliation_required', cause);
      throw journalError(INVALID, cause);
    }
    if (!fs.existsSync(p.marker)) throw journalError(INVALID);
    let document;
    // The parser's error quotes the text it read, so it is not kept as the cause.
    try { document = JSON.parse(text); } catch { throw journalError(INVALID); }
    if ([1, 2].includes(document?.version)) throw journalError(INVALID, undefined, {earlierVersion: true});
    validateJournal(document);
    if (Object.values(document.useIntents ?? {}).some(slots => slots['1:anchor-create']?.settledRefusal) && text !== JSON.stringify(document)) throw journalError(INVALID);
    // An uncertain handle gets here only after settle(), so that state ends with a validated read and not before.
    uncertain = false;
    return document;
  }
  /** Reads the archive that belongs to these approval records. Without a file and a seal nothing has moved yet. */
  function openArchive(p, document, expectedText) {
    let text;
    try {
      if (fs.statSync(p.approvals).size > APPROVAL_ARCHIVE_MAX_BYTES) throw new RangeError('larger than its limit');
      text = fs.readFileSync(p.approvals, 'utf8');
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw journalError('approval_archive_invalid', cause);
      if (document.approvalArchive !== undefined) throw journalError('approval_archive_missing', cause);
    }
    if (expectedText !== undefined && expectedText !== text) throw journalError('approval_archive_conflict');
    return readApprovalArchive(text, document);
  }
  function settle(p) {
    try { syncPath(fs, p.journal); syncPath(fs, p.directory); } catch (cause) { throw journalError(UNCERTAIN, cause); }
  }
  function remember(document) {
    expectedRevision = document.revision;
    return deepFreeze(document);
  }
  function commit(p, document) {
    const bytes = JSON.stringify(document);
    if (Buffer.byteLength(bytes) > PURCHASE_JOURNAL_MAX_BYTES) throw tooLarge(' update');
    try { writeDurably(fs, p.journal, bytes); } catch (error) {
      if (error.code === UNCERTAIN) uncertain = true;
      throw error;
    }
  }
  function initialise(p) {
    const document = {version: JOURNAL_VERSION, revision: 0, active: null, entries: {}};
    const marker = fs.openSync(p.marker, 'wx', 0o600);
    try {
      try { fs.fsyncSync(marker); } finally { fs.closeSync(marker); }
      syncPath(fs, p.directory);
      commit(p, document);
    } catch (error) {
      // Nothing was committed: remove the marker this call made so the next open can initialise.
      if (error.code !== UNCERTAIN && !fs.existsSync(p.journal)) removeQuietly(fs, p.marker);
      throw error;
    }
    return document;
  }

  async function open({whileLocked} = {}) {
    const p = resolvePaths();
    return withWalletLock(fs, p, async () => {
      if (uncertain) settle(p);
      const document = remember(fs.existsSync(p.journal) || fs.existsSync(p.marker) ? readDocument(p) : initialise(p));
      if (whileLocked) await whileLocked();
      return document;
    });
  }
  async function read() {
    const p = resolvePaths();
    if (uncertain) settle(p);
    const document = remember(readDocument(p));
    if (document.approvalArchive) snapshotArchives.set(document, id => {
      const {sealed} = openArchive(p, document);
      return id === undefined ? sealed : sealedRecord(sealed, id);
    });
    return document;
  }
  function archivedBlock(document) {
    let sealed;
    for (const proof of document.withheldOrders ?? []) {
      const id = proof.purchaseId;
      if (Object.hasOwn(document.approvals ?? {}, id)) continue;
      try { sealed ??= openArchive(resolvePaths(), document).sealed; } catch {
        return {id};
      }
      const record = sealedRecord(sealed, id);
      if (proof.contested || matchingProof(document, id, record?.useIntents?.['1:anchor-create'], record?.approvals[1]) !== proof) return {id};
    }
    return null;
  }
  async function update(mutator, options) {
    if (options !== undefined) {
      if (options === null || typeof options !== 'object') {
        throw journalError(CALLBACK_WRITE.ownerCode);
      }
      const {owner} = options;
      requireOwner(owner, CALLBACK_WRITE);
      const expected = options.expectedRevision;
      if (!LEAVES.revision(expected)) throw new TypeError('expected_revision_invalid');
      return queueOwnerUpdate(owner, mutator, expected, CALLBACK_WRITE);
    }

    const p = resolvePaths();
    if (holding(p.lock)) throw journalError('journal_update_not_locked');
    return withWalletLock(fs, p, async () => {
      if (uncertain) throw journalError(UNCERTAIN);
      const next = readDocument(p);
      if (expectedRevision === null || next.revision !== expectedRevision) throw journalError('purchase_journal_conflict');
      return remember(await change(p, next, mutator));
    });
  }
  /** What an update does to its private copy: mutate it, refuse a bad result, raise the revision once, write durably. */
  async function change(p, next, mutator, owner, checks) {
    const {revision} = next, held = heldEntry(next), id = paying(next);
    // A release is compared with the held entry like any other write. Only the stage it ends may differ.
    if (held && checks?.release) held.entry[checks.anchor ? 'agreementAnchor' : 'payment'] = checks.to;
    const out = id && {id, others: bytesWithout(next, id), round: next.approvals?.[id]?.R?.round ?? 0};
    const previous = structuredClone({...next, ...approvalSection(next)}), claimed = previous.useIntents[held?.id]?.['2:payment'];
    // A claim that is taken back is compared as if it had not been made. Nothing else of the approvals may differ.
    if (claimed && checks?.to === 'approved') claimed.writeState = 'approved';
    if (await mutator(next) !== undefined) throw journalError('purchase_journal_write_refused');
    try { checkCandidate(next, revision, held); } catch (error) { throw error.code === INVALID ? journalError('purchase_journal_write_refused', error) : error; }
    // With a payment out, a save over a bound says what became of that payment and what to do.
    if (out && (jsonBytes({...next, revision: revision + 1}) > PURCHASE_JOURNAL_MAX_BYTES || jsonBytes(approvalSection(next)) > MAX_APPROVAL_SECTION_BYTES)) throw historyFull(id, paymentState(next, id));
    checkApprovals(next, previous, document => openArchive(p, document, checks?.archiveText), checks?.whole);
    if (out) keepRoom(next, out);
    next.revision = revision + 1;
    if (owner) requireOwner(owner, checks);
    if (checks?.release && !checks.release()) throw journalError('purchase_journal_active_holder_invalid');
    try { commit(p, next); } catch (error) {
      if (owner && error.code === UNCERTAIN) active.view = null;
      throw error;
    }
    // Publish before yielding so synchronous coverage cannot see an older revision.
    if (owner) {
      if (expectedRevision === revision) expectedRevision = next.revision;
      active.view = viewOf(next);
      return deepFreeze(next);
    }
    return next;
  }
  let active;
  const writing = new AsyncLocalStorage();
  const isLockLost = () => !!active && !(active.token.isOwn() && active.token.hasOneName());
  const isLive = owner => !!active?.view && active.owner === owner && active.token.isOwn();
  const isInOwnerCallback = owner => isLive(owner) && active.token === heldLocks.getStore()?.get(paths.lock);
  // Lane writes require a live owner. Explicit revision checks also require its callback context.
  function requireOwner(owner, {ownerCode = 'purchase_lane_owner_required', inCallback = false} = {}) {
    // Keep an uncertain commit distinguishable from a missing or expired owner.
    if (active && active.owner === owner && !active.view) throw journalError(UNCERTAIN);
    if (!isLive(owner) || (inCallback && !isInOwnerCallback(owner))) throw journalError(ownerCode);
    return active.view;
  }
  const liveView = () => {
    const view = requireOwner(active?.owner);
    if (!view.document.archivedAccounting) return view.lane;
    if (active.source !== view) {
      active.accounting = withAccounting(view.lane, openArchive(paths, view.document).sealed);
      active.source = view;
    }
    return active.accounting;
  };
  const approvalView = owner => requireOwner(owner).section;
  // The desktop marks a payment issued before the wallet can sign. Only the
  // current lock holder can attest to the opposite, for this wallet and order.
  function paymentLane(walletJournalId, {operationId, kind}) {
    const {document, section} = requireOwner(active?.owner, {inCallback: true});
    const entry = document.entries[operationId], slot = section.useIntents[operationId]?.['2:payment'];
    if (kind === 'native' && walletJournalId && document.walletJournalId === walletJournalId
      && document.active === null && entry?.reservation === operationId && entry.agreementAnchor === 'done'
      && entry.payment === 'approved' && (slot === undefined || slot.writeState === 'approved')) return 'unsigned';
    return 'unknown';
  }
  function viewOf(document) {
    return deepFreeze({lane: laneView(document), section: approvalSection(document), document});
  }
  function commitUnderOwner(owner, mutator, expected, checks) {
    const view = requireOwner(owner, checks).lane;
    const next = readDocument(paths);
    const invalidExpectation = expected !== undefined &&
      (next.revision !== expected || !LEAVES.revision(expected + 1));
    if (next.revision !== view.revision || invalidExpectation) {
      throw journalError('purchase_journal_conflict');
    }
    return writing.run(owner, () => change(paths, next, mutator, owner, checks));
  }
  // Wait for earlier writes to publish their views before comparing revisions.
  // A mutator cannot queue another write behind itself.
  function queueOwnerUpdate(owner, mutator, expected, checks) {
    if (writing.getStore() === owner) throw journalError('journal_update_not_locked');
    const result = active.tail.then(() => commitUnderOwner(owner, mutator, expected, checks));
    active.tail = result.catch(() => {});
    return result;
  }
  async function updateUnderOwner(owner, mutator) {
    requireOwner(owner);
    return queueOwnerUpdate(owner, mutator);
  }
  // A promise, another truthy value, a throw or a missing function proves nothing.
  const provenBy = isProven => () => { try { return isProven() === true; } catch { return false; } };
  // Older entries can hold agreementAnchor: 'issued' as the active write. Only a verified execution can finish that entry.
  async function releaseIssuedAnchor(owner, {purchaseId, expectedRevision, isProven} = {}) {
    requireOwner(owner);
    const {revision} = await queueOwnerUpdate(owner, document => {
      const entry = document.entries[purchaseId];
      if (entry?.agreementAnchor !== 'issued' || !document.settlementIntents?.some(row => row.purchaseId === purchaseId && row.stage === 'anchor'
        && row.state === 'done' && row.release && row.settlementId.endsWith(':executed'))) throw journalError('purchase_journal_active_holder_invalid');
      entry.agreementAnchor = 'done';
    }, expectedRevision ?? null, {release: provenBy(isProven), anchor: true, to: 'done'});
    return {revision};
  }
  async function releaseIssuedPayment(owner, {purchaseId, to, expectedRevision, isProven} = {}) {
    requireOwner(owner);
    // Without a revision there is nothing to compare, so null matches none.
    const {revision} = await queueOwnerUpdate(owner, document => {
      const entry = document.entries[purchaseId];
      const failed = to === 'failed' && document.settlementIntents?.some(row => row.purchaseId === purchaseId && row.stage === 'payment'
        && row.state === 'done' && row.release && row.settlementId.endsWith(':failed-unused')
        && row.retained.priceOs === '0' && row.retained.storageFeeOs === '0');
      if (entry?.payment !== 'issued' || (to !== 'done' && !failed)) throw journalError('purchase_journal_active_holder_invalid');
      entry.payment = to;
    }, expectedRevision ?? null, {release: provenBy(isProven), to});
    return {revision};
  }
  async function withdrawPaymentClaim(owner, {purchaseId, expectedRevision, isProven} = {}) {
    requireOwner(owner);
    const {revision} = await queueOwnerUpdate(owner, document => {
      const entry = document.entries[purchaseId], slot = document.useIntents?.[purchaseId]?.['2:payment'];
      if (document.active !== purchaseId || entry?.payment !== 'issued' || slot?.writeState !== 'issued' || slot.closed) throw journalError('purchase_journal_active_holder_invalid');
      entry.payment = slot.writeState = 'approved';
      document.active = null;
    }, expectedRevision ?? null, {release: provenBy(isProven), to: 'approved'});
    return {revision};
  }
  async function updateApprovals(owner, transition, newPurchase, purchaseId) {
    requireOwner(owner);
    if (typeof transition !== 'function') throw journalError('approval_transition_invalid');
    const unchanged = Symbol();
    try {
      const {revision} = await updateUnderOwner(owner, document => {
        if (newPurchase !== undefined) requireRoom(document, newPurchase);
        const section = approvalSection(document);
        let result;
        try { result = transition(section); } catch (error) {
          if (purchaseId && error.sectionFull) throw historyFull(purchaseId, paymentState(document, purchaseId));
          throw error;
        }
        if (result === section) throw unchanged;
        if (!plain(result) || Object.keys(result).some(key => key !== 'approvals' && key !== 'useIntents'))
          throw journalError('approval_transition_invalid');
        Object.assign(document, approvalSection(result));
        if (purchaseId && jsonBytes({...document, revision: document.revision + 1}) > PURCHASE_JOURNAL_MAX_BYTES)
          throw historyFull(purchaseId, paymentState(document, purchaseId));
      });
      return {revision, unchanged: false};
    } catch (error) {
      if (error !== unchanged) throw error;
      return {revision: liveView().revision, unchanged: true};
    }
  }
  async function archiveApprovals(owner, isOver, purchaseId, paidId, operation) {
    const unchanged = Symbol(), checks = {};
    let count;
    try {
      requireOwner(owner);
      await queueOwnerUpdate(owner, document => {
        if (paidId !== undefined) {
          // A paid purchase can retire its own active marker only with both executed settlements and the ledger's agreement below.
          if (document.entries[paidId]?.payment !== 'done' || !['payment', 'anchor'].every(stage =>
            document.settlementIntents?.some(row => row.purchaseId === paidId && row.stage === stage && row.state === 'done'
              && row.release && row.settlementId.endsWith(':executed')))) throw unchanged;
        } else if (purchaseId === undefined ? jsonBytes(document) <= ARCHIVE_ABOVE_BYTES : hasRoom(document, purchaseId)) throw unchanged;
        const archive = openArchive(paths, document);
        let ids, whole;
        if (paidId === undefined) ({ids, whole} = movable(document, archive.sealed, purchaseId, isOver));
        else {
          const prior = sealedRecord(archive.sealed, paidId);
          const source = prior ? {...document, ...archivedSection(paidId, prior)} : {...document};
          if (paidId === source.active) source.active = null;
          const stages = archivableStages(source, paidId, purchaseId), isDone = !!stages && isOver(paidId, stages, sentNothing(source, paidId)) === true;
          whole = isDone && finishedAccounting(source, paidId, operation) ? [paidId] : [];
          ids = isDone && (!prior || whole.length) ? [paidId] : [];
        }
        if (!ids.length) throw unchanged;
        const {text, members} = movedApprovals(document, archive, ids, whole);
        if (Buffer.byteLength(text) > APPROVAL_ARCHIVE_MAX_BYTES) {
          // Nothing moves. Only a purchase that needs the room is refused.
          if (purchaseId === undefined) throw unchanged;
          throw journalError('approval_archive_full');
        }
        if (whole.length) checks.whole = whole;
        // Written even when the file already has this text: after a stop its rename may not have been synced.
        try { writeDurably(fs, paths.approvals, text); } catch (cause) { throw journalError('approval_archive_write_failed', cause); }
        openArchive(paths, document, text);
        checks.archiveText = text;
        if (paidId === document.active) document.active = null;
        Object.assign(document, members);
        count = ids.length;
      }, undefined, checks);
      return count;
    } catch (error) {
      if (error !== unchanged) throw error;
      return 0;
    }
  }
  function archivedApproval(owner, purchaseId) {
    const {document} = requireOwner(owner), {sealed} = openArchive(paths, document);
    if (!Object.hasOwn(sealed, purchaseId)) return null;
    const record = deepFreeze(sealedRecord(sealed, purchaseId)), slot = record.useIntents?.['1:anchor-create'];
    if (slot) archivedOrders.set(slot, {id: purchaseId, first: record.approvals[1], orders: liveView().withheldOrders});
    return record;
  }
  async function withLock(fn, {owner} = {}) {
    if (owner !== undefined) { requireOwner(owner); return fn(owner); }
    const p = resolvePaths();
    // A nested callback that nobody awaits would keep running after the outer call removed the lock.
    if (holding(p.lock)) throw journalError('journal_update_not_locked');
    return withWalletLock(fs, p, async () => {
      if (uncertain) settle(p);
      if (!fs.existsSync(p.journal) && !fs.existsSync(p.marker)) return fn();
      const view = viewOf(readDocument(p));
      active = {owner: Object.freeze({}), token: heldLocks.getStore().get(p.lock), view, tail: Promise.resolve()};
      try { return await fn(active.owner); } finally { active = undefined; }
    });
  }
  return Object.freeze({open, read, archivedBlock, update, withLock, updateUnderOwner, isLive, isLockLost, isInOwnerCallback, liveView, approvalView, updateApprovals,
    archiveApprovals, archivedApproval, releaseIssuedAnchor, releaseIssuedPayment, withdrawPaymentClaim, paymentLane});
}

const compositionInvalid = field => journalError('purchase_composition_invalid', undefined, {details: {field}});
/** Answers `{id, revision}`: the identity this journal records of the wallet journal, undefined until there is one, and the journal's revision.
 * Throws purchase_composition_invalid unless `owner` is live and inside its withLock callback, which needs an open journal. */
export function readWalletJournalIdentity(journal, owner) {
  if (!journal.isInOwnerCallback(owner)) throw compositionInvalid('owner');
  const {walletJournalId: id, revision} = journal.liveView();
  return {id, revision};
}
/** Records `id` as that identity, once, and resolves the recorded one. The same id again writes nothing. Refuses purchase_composition_invalid
 * for a malformed id or owner, and purchase_wallet_journal_missing_reconciliation_required for another id or a save that failed. */
export async function recordWalletJournalIdentity(journal, owner, id) {
  if (!LEAVES.identity(id)) throw compositionInvalid('id');
  const recorded = readWalletJournalIdentity(journal, owner), code = 'purchase_wallet_journal_missing_reconciliation_required';
  if (recorded.id === id) return id;
  if (recorded.id !== undefined) throw journalError(code);
  try {
    return (await journal.update(document => { document.walletJournalId = id; }, {expectedRevision: recorded.revision, owner})).walletJournalId;
  } catch (cause) { throw journalError(code, cause); }
}
