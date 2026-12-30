// The checks that decide whether a purchase may start or go on. They sign, send and write nothing, and open no page, key or wallet.
import { CREATE_STORAGE_RESERVE_OS, isOfflineWalletAgreement, OFFLINE_AGREEMENT_MODE, OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { operationIsOver } from './approval-records.mjs';
import { MARK_FAILED, OLDER_FILES } from './claim-mark.mjs';
import { claimIdentity, LISTING_ID, normalizeVersion } from './directory.mjs';
import { afterMove, purchaseRoom, withheldOrder } from './journal.mjs';
import { isPurchaseId } from './purchase-id.mjs';
import { readPaymentNetworkFeeOs } from './purchase-store.mjs';
import { markRefusalProof } from './seller-output.mjs';

const refuse = (code, message = code, details) => { throw new OperationError(code, message, details && Object.freeze(details)); };

const MEMBERS = {
  listingId: value => typeof value === 'string' && LISTING_ID.test(value),
  version: value => normalizeVersion(value) !== null,
  seller: value => claimIdentity(value) !== null,
};
const FLAGS = ['newPurchase', 'new_purchase'];
const INPUT_TEXT = {
  ...Object.fromEntries(Object.keys(MEMBERS).map(name => [name + ':missing', name + ' is missing.'])),
  ...Object.fromEntries(FLAGS.map(name => [name + ':wrong', name + ' must be true or false.'])),
  'listingId:wrong': 'listingId is not a valid Listing ID.',
  'version:wrong': 'version must be a whole number of at least 1.',
  'seller:wrong': "seller must be the seller's full lowercase identity.",
  'null:extra': 'The request has a field that this tool does not know.',
};

/** One sentence for each row of `fields`, or null when a row is not one that purchaseInput makes. */
function inputText(fields) {
  const sentences = fields.map(({ field, problem }) => Object.hasOwn(INPUT_TEXT, `${field}:${problem}`) ? INPUT_TEXT[`${field}:${problem}`] : null);
  return sentences.length && !sentences.includes(null) ? [...sentences, 'Nothing was signed or paid.'].join(' ') : null;
}

const EXTRA = Object.freeze([Object.freeze({ field: null, problem: 'extra' })]);
const isPlain = v => v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));

/**
 * The request for a purchase in its one spelling, frozen: `{listingId, version, seller, newPurchase}`, or `{purchaseId}` when `flag` is
 * `'new_purchase'` and the object carries `purchaseId`. `flag` is the caller's name for the last one, newPurchase or new_purchase, which is
 * false when it is left out. Throws buy_input_invalid or purchase_id_invalid. Its `fields` name each member that is missing or wrong, and
 * one row stands for all unknown members. No supplied value or unknown name is repeated.
 */
export function purchaseInput(args, flag) {
  if (flag === 'new_purchase' && args !== null && typeof args === 'object' && 'purchaseId' in args) {
    const keys = Reflect.ownKeys(args), desc = Object.getOwnPropertyDescriptor(args, 'purchaseId');
    if (!isPlain(args) || keys.length !== 1 || keys[0] !== 'purchaseId' || !desc?.enumerable || !('value' in desc)) {
      refuse('buy_input_invalid', inputText(EXTRA), { fields: EXTRA });
    }
    if (!isPurchaseId(desc.value)) refuse('purchase_id_invalid');
    return Object.freeze({ purchaseId: desc.value });
  }
  const given = args !== null && typeof args === 'object' ? args : {}, { [flag]: newPurchase = false } = given;
  const rows = Object.keys(MEMBERS).filter(name => !MEMBERS[name](given[name])).map(field => ({ field, problem: given[field] === undefined ? 'missing' : 'wrong' }));
  if (typeof newPurchase !== 'boolean') rows.push({ field: flag, problem: 'wrong' });
  if (Object.keys(given).some(name => name !== flag && !Object.hasOwn(MEMBERS, name))) rows.push({ field: null, problem: 'extra' });
  if (rows.length) refuse('buy_input_invalid', inputText(rows), { fields: Object.freeze(rows.map(Object.freeze)) });
  const { listingId, version, seller } = given;
  return Object.freeze({ listingId, version, seller, newPurchase });
}

/** What a person reads when an open order record may still be running or awaiting a restart check. */
export const OPEN_ORDER_WAIT_TEXT = 'If its dacs_buy call is still running, wait for it. If the purchase is still open after that, restart this server and call dacs_buy with its purchase ID. If the answer stays unknown, the wallet stays blocked.';

/** What a person reads when an earlier paid write of purchase `id` blocks the wallet. `paying` is true in a payment step, and `final` when no saved record can ever clear it. */
export function walletBlockedText(id, stage, paying, final = false) {
  const nothing = paying ? 'No payment was signed or sent for this purchase. The fee for starting it was already spent.' : 'Nothing was signed or paid for this new request.';
  if (final && stage === 'anchor') return `This wallet is blocked for good by purchase ${id}. That purchase has ended, but the saved records do not prove that its order record was never signed or sent, and no saved record can ever prove it now. `
    + `Asking again or restarting this server does not free the wallet. Keep the saved files. You can buy with another wallet. ${nothing}`;
  const [blocked, freed, unsent] = stage === 'payment'
    ? [`an unfinished payment for purchase ${id}. That payment may or may not have been sent, so no new purchase or payment can start from this wallet.`, paying
      ? 'that it was paid, restart this server to free the wallet.'
      : 'that it was paid, try the Listing again or restart this server to check the payment.',
      'the wallet can be freed only if the saved records prove it, for example when another verified purchase used the same wallet number. Otherwise it stays blocked.']
    : [`purchase ${id}. Its order record may or may not have been sent, so no new purchase or payment can start from this wallet.`, 'what happened to it, try again. A contested archived order keeps this wallet blocked even after a restart.',
      'restarting this server and trying again may free the wallet if the saved records prove it, but this version may keep it blocked even after a restart.'];
  const check = stage === 'anchor' && !paying ? `${OPEN_ORDER_WAIT_TEXT} Check again` : 'Check it';
  return `This wallet is blocked by ${blocked} ${check} with dacs_purchase_status and that purchase ID. If the network shows ${freed} `
    + `If it was never sent, ${unsent} You can buy with another wallet. ${nothing}`;
}

/** The text for a refusal of these checks that a person can act on, made from its closed code and details and never from its message.
 * Null for every other error and for details that these checks did not make. */
export function gateRefusalText(error) {
  try {
    const { code, details } = error;
    if (code === 'purchase_files_older') return OLDER_FILES;
    if (code === 'purchase_claim_mark_failed') return MARK_FAILED;
    if (code === 'buy_input_invalid') return inputText(details.fields);
    const { blockingPurchaseId: id, stage, paying, final } = details;
    if (code === 'purchase_wallet_blocked' && isPurchaseId(id) && Object.hasOwn(SLOTS, stage) && typeof paying === 'boolean') return walletBlockedText(id, stage, paying, final === true);
  } catch { /* nothing to say */ }
  return null;
}

// The paid slot of each stage. A payment is named before an order record.
const SLOTS = { payment: '2:payment', anchor: '1:anchor-create' };
// The mark of the same write in the purchase's own entry.
const MARKS = { payment: 'payment', anchor: 'agreementAnchor' };

/** An ended order has both writes marked failed in the same save that closes its issued request. Its debits remain linked. */
export function retiredOrder(snapshot, id) {
  const {entries, approvals, useIntents, reservations = [], settlementIntents = [], walletJournalId, store} = snapshot;
  const entry = entries[id], first = approvals?.[id]?.[1], slot = useIntents?.[id]?.['1:anchor-create'];
  return !!walletJournalId && !!store?.identity && entry?.agreementAnchor === 'failed' && entry.payment === 'failed'
    && !entry.reservation && first?.closed === true && slot?.closed === true && slot.writeState === 'issued'
    && slot.bindingHash === first.bindingHash && !approvals[id][2] && !useIntents[id]['2:payment']
    && !settlementIntents.some(row => row.purchaseId === id)
    && reservations.some(row => row.purchaseId === id && row.stage === 'anchor' && row.state === 'linked'
      && row.binding?.operationId === id && row.binding.reservedWriteId)
    && reservations.some(row => row.purchaseId === id && row.stage === 'payment' && row.state === 'linked' && !row.binding);
}

// The gate and the reconciliation share one reservation lane, including when each has its own journal reader.
const closureChecks = new WeakMap();
export function registerClosureCheck(lane, check, paymentHold, isFinal) {
  closureChecks.set(lane, {check, paymentHold, isFinal});
}

/** The purchase and stage whose paid write may have left and is not settled yet, or null. */
function blockingWrite(snapshot, except, lane) {
  const {check, paymentHold} = closureChecks.get(lane) ?? {}, held = check?.();
  const payment = paymentHold?.();
  if (payment) return { id: payment, stage: 'payment' };
  if (held) return { id: held, stage: 'anchor' };
  const { entries, useIntents = {}, settlementIntents = [] } = snapshot;
  const ids = [...new Set([...Object.keys(entries), ...Object.keys(useIntents)])].filter(id => id !== except).sort();
  const settled = (id, stage) => (stage === 'anchor' && entries[id]?.agreementAnchor === 'done')
    || settlementIntents.some(row => row.purchaseId === id && row.stage === stage && row.state === 'done' && row.release === true);
  for (const [stage, name] of Object.entries(SLOTS)) {
    const id = ids.find(each => {
      const slot = useIntents[each]?.[name];
      // A closed unsent order needs a check of this same request on the wallet's lane.
      const isFree = slot?.writeState === 'approved' || (slot?.writeState === 'unsent' && slot.closed && check?.(each, slot))
        || (stage === 'anchor' && (retiredOrder(snapshot, each) || withheldOrder(snapshot, each, slot)?.contested === false));
      return entries[each]?.[MARKS[stage]] === 'issued' || (slot && !isFree && !settled(each, stage));
    });
    if (id) return { id, stage };
  }
  return null;
}
/** Read the journal and check the sealed proof of each withheld order that has left it. */
export async function readForWrite(journal, paying) {
  const snapshot = await journal.read();
  if (journal.claimMark) await journal.claimMark.check(snapshot);
  const id = snapshot.withheldOrders?.length ? journal.archivedBlock(snapshot)?.id : null;
  if (id) refuse('purchase_wallet_blocked', walletBlockedText(id, 'anchor', paying), { blockingPurchaseId: id, stage: 'anchor', paying });
  return snapshot;
}
function requireFreeWallet(snapshot, paying, lane, except) {
  const blocking = blockingWrite(snapshot, except, lane);
  if (!blocking) return;
  const { id, stage } = blocking, final = stage === 'anchor' && closureChecks.get(lane)?.isFinal?.(id) === true;
  refuse('purchase_wallet_blocked', walletBlockedText(id, stage, paying, final), { blockingPurchaseId: id, stage, paying, ...(final && { final }) });
}

/** A valid purchase ID that is neither in `snapshot` nor `moved` to the archive, so the journal measures room for a new purchase. */
function unusedPurchaseId({ active, entries = {}, approvals = {}, useIntents = {}, reservations = [], settlementIntents = [] }, moved) {
  const used = new Set([active, ...moved, ...Object.keys(entries), ...Object.keys(approvals), ...Object.keys(useIntents),
    ...reservations.map(row => row.purchaseId), ...settlementIntents.map(row => row.purchaseId)]);
  for (let n = 0; ; n++) {
    const id = 'pur_' + String(n).padStart(16, '0');
    if (!used.has(id)) return id;
  }
}

/** Whether each purchase asked about has ended with nothing held. One ledger read serves them all, and no clear answer means no. The answer
 * is 'paid' or 'ended' when its rows and the ledger agree too, so that they can leave with the approvals. The move and the room check share it. */
export function overChecker({ lane, readOperation }) {
  let releasedStages;
  return (purchaseId, claimed, isUnsent) => {
    try {
      releasedStages ??= lane.releasedStages();
      const released = releasedStages(purchaseId, isUnsent);
      if (released === null || !claimed.every(stage => released.includes(stage))) return false;
      const operation = readOperation(purchaseId), isPaid = operation?.status === 'settled_verified';
      if (!operationIsOver(operation)) return false;
      if (operation.id !== purchaseId || (isPaid && !operation.state?.protocol) || !releasedStages(purchaseId, isUnsent, isPaid, true)) return true;
      return isPaid ? 'paid' : 'ended';
    } catch { return false; }
  };
}

/**
 * Whether a validated journal has room for the records of one more purchase, in its approval section and as a whole.
 * Closed approvals that may move to the archive are left out, while their purchase IDs stay in the `used` set. The first approval checks them
 * against the ledger and the purchase store after the Start page is answered, before anything is signed. The accounting of a purchase is left
 * out only when `isOver`, the check of the move itself, answers that it can leave too. A paid purchase whose delivery is open keeps it.
 * Only for a purchase that sent nothing `isDayOver(purchaseId)` answers whether the day of its reservation is over.
 */
export function approvalRecordHasRoom(snapshot, isDayOver = () => false, isOver = () => false) { return roomAfterMove(snapshot, isDayOver, isOver).room; }
function roomAfterMove(snapshot, isDayOver, isOver) {
  // With room as it is, nothing has to move, and neither the ledger nor the archive is read.
  if (purchaseRoom(snapshot, unusedPurchaseId(snapshot, [])).room) return { room: true, isFull: false };
  const { document, used, isFull } = afterMove(snapshot, isDayOver, isOver);
  return { room: purchaseRoom(document, unusedPurchaseId(snapshot, used)).room, isFull };
}

/**
 * The checks over one purchase service and one open journal, frozen. `assertPayeeAllowed(payee)` applies the user's address list: it
 * returns nothing or throws. Throws buyer_operation_refused when a function is missing. Refusals of the journal, the client and the
 * list pass through unchanged. `readOperation(purchaseId)` reads the saved purchase. Without it no accounting counts as movable.
 */
export function createPurchaseGates({ service, journal, assertPayeeAllowed, lane, readOperation } = {}) {
  if (![service?.prepare, journal?.withLock, journal?.read, assertPayeeAllowed].every(member => typeof member === 'function')) refuse('buyer_operation_refused');
  /** Throws agreement_mode_required unless the saved purchase has the Agreement mode. */
  function agreement(operation) {
    if (isOfflineWalletAgreement(operation) !== true) throw markRefusalProof(new OperationError('agreement_mode_required', 'agreement_mode_required'), 'before-signing');
  }
  return Object.freeze({
    /** Before a new purchase: the wallet has no unsettled paid write and the journal has room. Takes the wallet lock for one read. */
    beforeNew: () => journal.withLock(async () => {
      const snapshot = await readForWrite(journal, false);
      requireFreeWallet(snapshot, false, lane);
      let released;
      const isDayOver = id => { try { return (released ??= lane.releasedStages())(id, true) !== null; } catch { return false; } };
      const { room, isFull } = roomAfterMove(snapshot, isDayOver, overChecker({ lane, readOperation })), code = isFull ? 'approval_archive_full' : 'approval_record_full';
      if (!room) throw markRefusalProof(new OperationError(code, code), 'before-approval');
    }),
    /** The same wallet check in a step of `purchaseId`, which alone is left out. The caller holds the lock. `paying` picks the text. */
    async freeFor(purchaseId, { paying } = {}) { requireFreeWallet(await readForWrite(journal, paying === true), paying === true, lane, purchaseId); },
    /** Throws purchase_charge_cap when the storage reserve and both network fees together pass the ceiling for one purchase. */
    async cost() {
      const total = BigInt(CREATE_STORAGE_RESERVE_OS) + 2n * await readPaymentNetworkFeeOs(service);
      if (total > BigInt(PAID_WRITE_FEE_CEILING_OS)) refuse('purchase_charge_cap');
    },
    /** Prepares a purchase, always with an Agreement, and returns the client's result. A caller that names a mode is refused. */
    async prepare(request) {
      if ('protocol' in request) refuse('buyer_operation_refused');
      const { accountId, listingId, version, seller, idempotencyKey } = request;
      const result = await service.prepare({ accountId, listingId, version, seller, idempotencyKey, protocol: OFFLINE_AGREEMENT_MODE });
      agreement(result?.operation);
      return result;
    },
    agreement,
    /** Asks the user's address list about the payee in the saved terms. An answer other than nothing is a refusal. */
    payee(operation) {
      if (assertPayeeAllowed(operation.terms.seller.payee) !== undefined) refuse('purchase_payee_not_allowed');
    },
  });
}
