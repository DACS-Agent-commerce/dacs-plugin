// Reads back what became of a purchase's two paid writes, after a start and after a step, and settles only what is proven. A payment is
// settled as executed only on the chain's answer for that exact transaction, and a write as revoked only when the client cancelled the
// purchase and the wallet's history shows that no request for the signed bytes was ever started. For an order record a history without any
// record shows that only while neither the client nor the journal says that it was handed over. Any other answer keeps the full amount
// charged and the payment `issued`. Nothing here signs, sends, resends or asks a seller, and no lapse of time decides anything. `release`
// ends a purchase whose order record is saved as claimed and not as issued: its first request never started, and from then on none can.
import {isDeepStrictEqual} from 'node:util';
import {canonicalize, fixedPriceAgreementLogicalAddress, sha256Hex} from '@kynesyslabs/dacs';
import {agreementRequestHash, PAID_WRITE_FEE_CEILING_OS, readAnchorReservedWriteId} from '@kynesyslabs/dacs-client';
import {classifyDispatchHistory} from '@kynesyslabs/dacs-client/wallet/effect-history';
import {closeOpenApprovals, closeSlots, endClaim, operationIsOver, purchaseRecords} from './approval-records.mjs';
import {withheldOrder} from './journal.mjs';
import {isPurchaseId} from './purchase-id.mjs';
import {HOST_STOPS, PAYMENT_OUT, paymentIssued, stoppedDelivery} from './purchase-store.mjs';
import {noneGivenOut, UNSENT} from './reservation-lane.mjs';

/** How often one run decides about a stage while newer client events or journal writes keep overtaking it. */
export const SETTLEMENT_RETRY_LIMIT = 3;
const STAGES = ['payment', 'anchor'], OTHER_KIND = {anchor: 'native', payment: 'create'};
const OUT_OF_SCOPE = 'purchase_evidence_out_of_scope', REJECTED = 'purchase_passive_result_rejected', UNPROVEN = 'purchase_revocation_unproven';
const SCOPE_REQUIRED = 'purchase_reconciliation_scope_required', OWNER_REQUIRED = 'purchase_lane_owner_required';
const WITHHELD = 'purchase_budget_reconciliation_required', STALE = 'purchase_settlement_stale_evidence', FULL = 'purchase_history_full';
/** The client's event for an order record's intent that it dropped. It can follow the `cancelled` event. */
const INTENT_DROPPED = 'protocol_wallet_anchor_not_issued';
/** The steps at which the gate holds a purchase. */
const INCOMPLETE = 'run-incomplete', ORPHAN = 'orphan-settlement', UNMATCHED = 'unmatched-reservation', EXHAUSTED = 'retry-exhausted';
const PAYMENT_OPEN = 'payment-readback-unavailable', ANCHOR_OPEN = 'anchor-readback-unavailable';
const PORTS = {readers: ['operation', 'history', 'withEffectHistory', 'passiveVerification'], journal: ['isLive', 'liveView', 'approvalView', 'archivedApproval', 'releaseIssuedPayment'],
  ledger: ['keyedAll', 'release'], lane: ['settleStage', 'reconcileAtOpen', 'coverage']};

/** An error whose message and `code` are the same short code. */
const refusal = (code, details) => Object.assign(new Error(code), {code}, details);
const incomplete = step => refusal('purchase_reconciliation_incomplete', {step});
const invalidPorts = () => new TypeError('reconcile_ports_invalid');
function requirePorts(ports) {
  for (const [name, port] of Object.entries(ports)) if (!PORTS[name].every(member => typeof port?.[member] === 'function')) throw invalidPorts();
}
const isText = value => typeof value === 'string' && value.length > 0;
const hasExactly = (value, keys) => !!value && typeof value === 'object' && isDeepStrictEqual(Object.keys(value).sort(), keys);
const own = purchaseId => row => row.purchaseId === purchaseId;

/** The dispatch records of one stage. A record of an unknown kind counts for both. */
const ofStage = (records, stage) => records.filter(({kind}) => kind !== OTHER_KIND[stage]);
/** The lane check precedes the delivery check. Require the client's separate record of non-issuance for this Agreement. */
function keptAnchorPlan({type, data}, stage, records, operation, history) {
  if (stage !== 'anchor' || type !== 'protocol_wallet_anchor_release_refused' || ofStage(records, stage).length !== 0
    || !hasExactly(data, ['code', 'planId']) || typeof data.planId !== 'string' || !/^[0-9a-f]{64}$/.test(data.planId)
    || data.code !== 'agreement_lane_held') return false;
  const {walletAnchor, planned} = operation.state?.protocol ?? {};
  const dropped = history.findLast(event => event.type === INTENT_DROPPED)?.data;
  return walletAnchor === null && noneGivenOut(history)
    && ['handoff-not-issued', 'paid-write-permit-required', 'paid-write-callback-required'].includes(dropped?.reason)
    && dropped.logicalAddress === planned?.anchorAddress && dropped.agreementHash === planned?.plan?.agreementHash;
}
/** Whether a stage's records may mean that its bytes were sent. Each signed artifact is judged alone: two of them may share a pass ID. */
const mayBeSent = (records, stage) => Object.values(Object.groupBy(ofStage(records, stage), ({artifactHash}) => artifactHash))
  .some(group => classifyDispatchHistory(group).status !== 'never-transmitted');
/** Whether no request for a stage's bytes was ever started. Stricter than the client, which also calls bytes unsent that a node was asked to confirm. */
const onlySigned = (records, stage) => ofStage(records, stage).every(({state}) => state === 'signed');
/**
 * Whether the records of one signed order record show that no request for it was started. The client saves `confirm-started` before the
 * journal saves `issued`, and `confirm-unknown` for a request that never left as for one without an answer. With `isDecided` the journal
 * has the answer to those two. An older copy of it has not, so they count as started then.
 */
const neverRequested = (rows, isDecided) => rows.every(({state, passId}) => ['signed', 'signed-held', 'confirm-withheld'].includes(state)
  || (state === 'confirm-unknown' && isDecided)
  || (state === 'confirm-started' && (isDecided || rows.some(row => row.passId === passId && row.state === 'confirm-withheld'))));
function matchesWithheld(rows, artifactHash) {
  return rows.length === 3 && neverRequested(rows, false) && rows.some(row => row.state === 'confirm-started')
    && rows.some(row => row.state === 'signed' && sha256Hex(Buffer.from(row.bytes, 'base64')) === artifactHash);
}
/** The address and nonce of each signed order in `rows`, or null for unreadable bytes or a mismatched hash. */
const ordersIn = rows => rows.filter(({state}) => state === 'signed').map(({bytes, artifactHash}) => {
  try {
    const saved = Buffer.from(bytes, 'base64');
    if (sha256Hex(saved) !== artifactHash) return null;
    const {content} = JSON.parse(saved.toString('utf8'));
    return {address: content.data[1].metadata.logicalAddress, nonce: content.nonce};
  } catch { return null; }
});
/** Whether a signed artifact can be the order record of `address`, or one with its `nonce` when that is given. Bytes that nobody can read can. */
function mayBeOrder(rows, address, nonce) {
  const orders = ordersIn(rows);
  return !orders.length || orders.some(order => !order || order.address === address || (nonce !== undefined && order.nonce === nonce));
}
/**
 * Whether an anchor's CREATE may be out although `records`, the wallet's history of this purchase, has none of it. The wallet files a write
 * under the ID of the pass that sent it, and an older copy of its journal lacks the later records. So once the client or the journal claimed
 * the CREATE, no record is no proof. A claim stays in the journal or, for a finished purchase, in its archive.
 */
function mayBeUnrecorded(journal, owner, operation, purchaseId, stage, records) {
  if (stage !== 'anchor' || ofStage(records, stage).length > 0) return false;
  // The client marks its intent as claimed before every handoff and keeps the mark when it drops the intent. An intent alone was never handed over.
  // A missing mark proves that, because no saved purchase is older than it: the purchase store is new here, and the journal refuses earlier versions.
  if (operation.state?.protocol?.walletAnchorClaimed === true) return true;
  const slot = anchorSlot(journal, owner, purchaseId);
  // A slot without a state counts as issued, as it does for the journal.
  return !!slot && slot.writeState !== 'approved';
}
// A cancellation or a failed transfer can follow the handoff. The purchase store keeps the earlier events.
function paymentTraced(operation, history, journal, owner, records) {
  const protocol = operation.state?.protocol;
  if (protocol?.payment?.txHash || protocol?.settlement?.txHash
    || history.some(({type, data}) => ['protocol_native_transfer_observed', 'broadcast_reported', 'reported_hash_replaced', 'payment_uncertain'].includes(type)
      || (type === 'payment_handoff' && operation.status === 'payment_failed') || (['payment_failed', 'cancelled'].includes(type) && data?.txHash))) return true;
  const guards = history.filter(row => row.type === 'protocol_native_wallet_guard_issued');
  if (!guards.length && protocol?.nativePaymentLaneIssued !== true) return false;
  // The client keeps its guard after a proven withdrawal. Only the closed approval and its unclaimed slot can confirm it at cancellation.
  if (!journal || operation.status !== 'cancelled' || protocol?.nativePaymentLaneIssued !== true || guards.length !== 1
    || history.at(-1)?.type !== 'cancelled' || !history.every(({seq}, i) => seq === i + 1)
    || history.slice(guards[0].seq, -1).some(({type, data}) => type !== 'seller_suspended' || !HOST_STOPS.includes(data?.cause))
    || ofStage(records, 'payment').length) return true;
  const {approvals, useIntents} = journal.approvalView(owner), slot = useIntents[operation.id]?.['2:payment'];
  return approvals[operation.id]?.[2]?.closed !== true || slot?.closed !== true || slot.writeState !== 'approved'
    || !['approved', 'failed'].includes(writeState(journal.liveView(), operation.id, 'payment'));
}
const ANCHOR_SLOT = '1:anchor-create';
/** The saved order record of a purchase, or of a finished one in the archive. A missing or damaged archive may hold any state of it. */
function anchorSlot(journal, owner, purchaseId) {
  const {approvals, useIntents} = journal.approvalView(owner);
  try { return (Object.hasOwn(approvals, purchaseId) ? useIntents[purchaseId] : journal.archivedApproval(owner, purchaseId)?.useIntents)?.[ANCHOR_SLOT]; } catch (error) {
    // That says nothing about any other purchase.
    if (error.code?.startsWith('approval_archive_')) return {};
    throw error;
  }
}
/** The saved order record of a purchase while the journal says that no request of it has started, or null. Only `release` ends such a one. */
function unsentClaim(journal, owner, purchaseId) {
  const slot = anchorSlot(journal, owner, purchaseId);
  return ['claimed', 'unsent'].includes(slot?.writeState) ? slot : null;
}
/** What the journal says about a stage's write: `issued`, `done` or another state. */
const writeState = ({entries}, purchaseId, stage) => entries[purchaseId]?.[stage === 'payment' ? 'payment' : 'agreementAnchor'];
/** The four-field binding of a stage's linked reservation, or null. */
function bindingOf({reservations}, purchaseId, stage) {
  const binding = reservations.find(row => row.purchaseId === purchaseId && row.stage === stage && row.state === 'linked')?.binding;
  return binding ? {purchaseId, operationId: binding.operationId, stage, reservedWriteId: binding.reservedWriteId} : null;
}

/** The wrapped wallet history, journal and ledger of each evidence object this module made. */
const evidenceParts = new WeakMap();

/**
 * Create the evidence of one wallet, for the lane and for createReconciliation. No reader is called here. Evidence exists only inside
 * withPurchase(owner, purchaseId, work), for that purchase, under that live owner; outside it every member but isVerifiedEvidence refuses
 * purchase_evidence_out_of_scope. acceptPassiveResult(result, binding) registers the client's `verified` answer for the retained payment or
 * refuses purchase_passive_result_rejected. acceptRevocation(binding, {records}) registers a cancelled write that was never started, on the
 * array the open history last resolved from readChecked(), or refuses purchase_revocation_unproven. An empty array proves nothing about an
 * anchor that was handed over. Throws TypeError('reconcile_ports_invalid').
 */
export function createSettlementEvidence({readers, journal, ledger} = {}) {
  requirePorts({readers, journal, ledger});
  let scope = null;
  function requireScope() {
    if (!scope || !journal.isLive(scope.owner)) throw refusal(OUT_OF_SCOPE);
    return scope;
  }
  /** The ledger's record of the stage, or null unless this scope's purchase still holds exactly this binding. */
  function retained(binding) {
    const kept = bindingOf(journal.liveView(), scope.purchaseId, binding?.stage);
    return kept && isDeepStrictEqual({...binding}, kept) ? ledger.keyedAll().find(row => own(kept.purchaseId)(row) && row.stage === kept.stage) ?? null : null;
  }
  function register(outcome, binding) {
    scope.accepted.set(Object.freeze(outcome), {...binding});
    return outcome;
  }
  const evidence = Object.freeze({
    currentHistorySeq: () => readers.history(requireScope().purchaseId).reduce((highest, {seq}) => Math.max(highest, seq), 0),
    async withPurchase(owner, purchaseId, work) {
      if (!journal.isLive(owner)) throw refusal(OWNER_REQUIRED);
      if (scope) throw refusal(OUT_OF_SCOPE);
      scope = {owner, purchaseId, accepted: new Map(), effect: null};
      try { return await work(); } finally { scope = null; }
    },
    /** True only for the object registered in the open scope, with the four values it was registered for. */
    isVerifiedEvidence(outcome, binding) {
      const kept = scope && journal.isLive(scope.owner) ? scope.accepted.get(outcome) : undefined;
      return !!kept && isDeepStrictEqual({...binding}, kept);
    },
    acceptPassiveResult(result, binding) {
      requireScope();
      const record = binding?.stage === 'payment' ? retained(binding) : null, nonce = /^dem-transfer:[^:]+:([0-9]+)$/.exec(binding?.reservedWriteId)?.[1];
      // A nonce that another transaction used is no proof about this payment, so `unused` is refused like a missing answer.
      if (!record || !hasExactly(result, ['evidence', 'operationId', 'stage', 'status']) || result.status !== 'verified' || result.stage !== 'payment'
        || result.operationId !== binding.operationId || !hasExactly(result.evidence, ['chainIdentity', 'nonce', 'txHash'])
        || !isText(result.evidence.txHash) || !isText(result.evidence.chainIdentity) || typeof result.evidence.nonce !== 'number'
        || String(result.evidence.nonce) !== nonce) throw refusal(REJECTED);
      return register({kind: 'executed', feeOs: record.parts.networkFeeOs}, binding);
    },
    acceptRevocation(binding, {records} = {}) {
      const {owner, purchaseId, effect} = requireScope(), view = journal.liveView();
      const operation = readers.operation(purchaseId), history = readers.history(purchaseId), stage = binding?.stage;
      const proven = effect?.stage === stage && Array.isArray(records) && effect.read?.records === records && retained(binding)
        && operation?.id === binding.operationId && operation.status === 'cancelled'
        && (stage !== 'payment' || !paymentTraced(operation, history, journal, owner, records))
        // A dropped intent and a proven unissued anchor with a held lane may follow cancellation.
        && history.every(({seq}, index) => seq === index + 1)
        && history.findLast(event => event.type !== INTENT_DROPPED && !keptAnchorPlan(event, stage, records, operation, history))?.type === 'cancelled'
        // A write the journal calls issued or done was sent, also when the wallet's history does not show it.
        && !['issued', 'done'].includes(writeState(view, purchaseId, stage))
        && onlySigned(records, stage)
        && !mayBeUnrecorded(journal, owner, operation, purchaseId, stage, records);
      if (!proven) throw refusal(UNPROVEN);
      return register({kind: 'revoked', bindingClosedRevision: view.revision, clientOperation: 'cancelled'}, binding);
    },
  });
  async function withEffectHistory(purchaseId, stage, work) {
    const open = requireScope(), effect = open.effect = {stage, read: null};
    return readers.withEffectHistory(purchaseId, stage, history => work(Object.freeze({...history, async readChecked() {
      // An array is the latest one from here on only once it is awaited, and no longer when the next read starts.
      const read = effect.read = {}, records = await history.readChecked();
      read.records = records;
      return records;
    }})));
  }
  evidenceParts.set(evidence, {withEffectHistory, journal, ledger});
  return evidence;
}

/**
 * Resolves what `work({records, laneOwner, readChecked})` returns, run in the evidence scope of one purchase with the checked wallet history
 * of one stage open. Rejects TypeError('reconcile_ports_invalid') for an evidence object this module did not make, before anything else.
 */
export async function withSettlementHistory(settlementEvidence, owner, purchaseId, stage, work) {
  const parts = evidenceParts.get(settlementEvidence);
  if (!parts) throw invalidPorts();
  return settlementEvidence.withPurchase(owner, purchaseId, () => parts.withEffectHistory(purchaseId, stage, work));
}

/** Whether `id` is a reconciliation revocation settlement ID for this purchase's anchor stage. */
function isRevokedAnchorId(purchaseId, id) {
  const prefix = `${purchaseId}:anchor:`, suffix = ':revoked';
  return typeof id === 'string' && id.startsWith(prefix) && id.endsWith(suffix)
    && /^(0|[1-9][0-9]*)$/.test(id.slice(prefix.length, -suffix.length));
}
/** Whether the lane freed both stages of a Start that sent nothing, including when reconciliation already revoked the bound anchor stage. */
function isReleasedStart(records, allIntents, operation, view, purchaseId) {
  // A refused row never reached the ledger. The lane leaves it out of the pair too.
  const intents = allIntents.filter(row => row.state !== 'closed-refused');
  if (records.length !== 2 || intents.length !== 2 || !operationIsOver(operation)) return false;
  const doneMatch = (record, id) => record.released && record.settlements.length === 1 && record.settlements[0].id === id
    && Object.values(record.remaining).every(part => part === 0n)
    && intents.some(row => row.key === record.key && row.settlementId === id && row.state === 'done'
      && row.release === true && Object.values(row.retained ?? {}).every(v => v === '0'));
  return records.every(record => {
    const id = record.settlements[0]?.id;
    if (typeof id !== 'string' || !doneMatch(record, id)) return false;
    if (id.startsWith(`${UNSENT}${record.stage}:`)) return true;
    return record.stage === 'anchor' && operation.status === 'cancelled'
      && bindingOf(view, purchaseId, 'anchor')?.operationId === operation.id && isRevokedAnchorId(purchaseId, id);
  });
}

/**
 * Create the reconciliation of one wallet over the same journal, ledger and evidence objects as its lane. Throws TypeError('reconcile_ports_invalid').
 * - run(owner) reads every purchase back. It is allowed until this process has served one, then refuses purchase_reconciliation_scope_required.
 *   run(owner, {purchaseId}) reads one purchase back after a completed full run, and changes only that one. Both only reject and never throw.
 *   Resolves once all is saved: 'pending' if the answer about that one payment is missing, else undefined. Resolved means checked, not clear.
 * - requireReconciled(purchaseId?) must pass before each signature and each send. It throws purchase_reconciliation_incomplete with a `step`.
 *   Passing for a named purchase begins serving.
 * - heldStep(purchaseId) returns the step that holds this purchase, or null. It changes nothing.
 * - release(owner, purchaseId) saves a proven unsent claim as `unsent`. An issued order needs a matching withheld confirmation instead.
 *   It ends the purchase and asks the client to retire its plan. A refusal rejects with the client's code. Saved steps, including a cancel,
 *   stand for the next attempt. It closes Approval 1 last, saving the withheld proof with it for an issued order. Both amounts stay on
 *   their original day. It resolves true on closure, false on insufficient proof. An already closed slot returns true only for `unsent`.
 *   It needs `service`, `accountId` and `walletRecords`, the reader of all dispatch records of the wallet. Before the first save it
 *   requires `stopped()` to return false.
 * - completeOrder(owner, purchaseId) saves the journal entry of an order that the client has read back, when a process ended before it saved its
 *   own. The client's saved receipt, its claim, the issued slot and the wallet's signed bytes must name the same order, and nothing of a payment
 *   may be there. It reads no node, frees no amount, and needs `walletRecords` and `savedPurchases`. It saves nothing unless `stopped()` returns
 *   false. It resolves true once the entry is saved, and false on insufficient proof. The full run tries it for each purchase. An entry that is
 *   already there is never changed: when it equals the proven one and only its row in the purchase store is missing, that row is saved.
 * - readAgreementDelivery(request) is what that client asks before it gives up a plan. It names a request only while `release` ends it.
 * - recheckPayments(owner, purchaseId?) lets the client read the chain again for each payment, or that one, that was claimed and has no result.
 *   The client looks only for the hash that it or the wallet's own journal saved, and signs and sends no transaction. A read that fails
 *   changes nothing here. While effects are stopped no payment is read, and the next opening or repeat after the stop reads it. It resolves nothing: `run` then decides from what the client saved. It needs `service` and `tokenOf(purchaseId)`.
 *   It starts one time limit for all payment reads under this owner, those of `run` too. A payment that is not reached stays as it is saved.
 *   A paid purchase whose delivery a stop held back is asked about again in the same way, each time until the seller's answer is saved.
 * - `paymentReads` runs each of these reads, `read(work, owner)`, and starts that time limit, `startRound(owner)`. Without it there is none.
 */
export function createReconciliation({journal, ledger, lane, readers, settlementEvidence, service, accountId, tokenOf, walletRecords, savedPurchases, stopped, paymentReads = {startRound() {}, read: work => work()}} = {}) {
  requirePorts({journal, ledger, lane, readers});
  const parts = evidenceParts.get(settlementEvidence);
  if (parts?.journal !== journal || parts.ledger !== ledger) throw invalidPorts();
  /** purchaseId → {blocked, payment, anchor}, each a step or nothing. A later run may clear one of them and must keep the others. */
  let holds = new Map(), completed = false, orphan = false, served = false, queue = Promise.resolve();
  const running = new Map();
  const heldStep = purchaseId => { const {blocked, payment, anchor} = holds.get(purchaseId) ?? {}; return blocked ?? payment ?? anchor ?? null; };

  function begin(owner) {
    if (!journal.isLive(owner)) throw refusal(OWNER_REQUIRED);
    // No reservation has this ID, so nothing changes. A lock left on the ledger refuses here, before the journal is written.
    ledger.release('');
    return ledger.keyedAll();
  }
  /** Whether the ledger holds a debit of a purchase the client does not know, or a settlement that no binding of the purchase explains. */
  function isOrphan(purchaseId, debits) {
    const view = journal.liveView(), records = debits.filter(own(purchaseId)), operation = readers.operation(purchaseId);
    if (isReleasedStart(records, view.settlementIntents.filter(own(purchaseId)), operation, view, purchaseId)) return false;
    return records.some(({stage, settlements}) => !operation || (settlements.length > 0 && bindingOf(view, purchaseId, stage)?.operationId !== operation.id));
  }
  /** Whether the journal and the ledger agree about a purchase. Another refusal of the lane is its own later check. */
  const agrees = purchaseId => !journal.liveView().settlementIntents.some(row => own(purchaseId)(row) && row.state === 'open') && STAGES.every(stage => {
    try { lane.coverage({purchaseId, stage}); } catch (error) { return error.code !== WITHHELD; }
    return true;
  });

  /** The request that `release` is ending, as the client names it. */
  let ending = null;
  function readAgreementDelivery({operationId} = {}) {
    if (!ending || ending.operationId !== operationId) return {complete: false};
    return {complete: true, operationId, delivery: {requestHash: ending.requestHash, state: 'issued'}};
  }
  /** Purchases whose order record was claimed before this process began. Their journal may be an older copy than the wallet's history. */
  const claimedEarlier = new Set();
  /** Whether a signed artifact is the order record of a purchase that the journal has as closed and never sent, and no answer says otherwise. */
  function isClosedUnsent(owner, rows) {
    const orders = ordersIn(rows), isOf = (id, address) => {
      const operation = readers.operation(id), slot = anchorSlot(journal, owner, id);
      return slot?.closed === true && slot.writeState === 'unsent' && !!operation && fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId) === address;
    };
    return orders.length > 0 && neverRequested(rows, true) && orders.every(order => order && journal.liveView().reservations.some(({purchaseId}) => isOf(purchaseId, order.address)));
  }
  /**
   * Whether the history shows no started request for a purchase's order record. The client files one under the pass that sends it, so next to
   * `records`, those of the purchase, all on the lane that name its address or `nonce` count, except the one of another purchase that
   * `isClosedUnsent` proves. Without that reader there is no proof.
   */
  async function isUnrequested(owner, {terms}, records, isDecided, nonce) {
    if (!walletRecords) return false;
    const own = ofStage(records, 'anchor'), named = new Set(own.map(({artifactHash}) => artifactHash)), address = fixedPriceAgreementLogicalAddress(terms.protocol.jobId);
    const artifacts = Object.groupBy([...own, ...ofStage(await walletRecords(), 'anchor')], ({artifactHash}) => artifactHash);
    return Object.entries(artifacts).every(([hash, rows]) => neverRequested(rows, isDecided)
      || (!named.has(hash) && (!mayBeOrder(rows, address, nonce) || isClosedUnsent(owner, rows))));
  }
  // The client saves confirm-withheld only when its final check refused before transport. Require the exact signed
  // order and the matching pass. A started request on its own or an unknown answer is inconclusive.
  async function withheld(owner, purchaseId, create, finish = false) {
    const view = journal.liveView(), slot = anchorSlot(journal, owner, purchaseId);
    if (!view.walletJournalId || !view.store?.identity || !walletRecords || Object.hasOwn(view.entries, purchaseId) || slot?.writeState !== 'issued'
      || journal.approvalView(owner).approvals[purchaseId]?.[2] || bindingOf(view, purchaseId, 'payment')) return false;
    return withSettlementHistory(settlementEvidence, owner, purchaseId, 'anchor', async ({laneOwner, readChecked}) => {
      if (!laneOwner) return false;
      const records = await readChecked(), all = await walletRecords(), operation = readers.operation(purchaseId);
      const history = readers.history(purchaseId), claims = history.filter(row => row.type === 'protocol_wallet_anchor_claimed');
      const protocol = operation?.state?.protocol, binding = bindingOf(view, purchaseId, 'anchor'), {nonce, from} = create.transaction.content;
      if (operation?.id !== purchaseId || protocol?.walletAnchorClaimed !== true || protocol.agreement || protocol.walletAnchorReceipt
        || binding?.operationId !== purchaseId || readAnchorReservedWriteId(operation) !== binding.reservedWriteId
        || !history.every(({seq}, i) => seq === i + 1) || paymentTraced(operation, history) || claims.length !== 1
        || claims[0].data?.requestHash !== agreementRequestHash(create) || claims[0].data.nonce !== nonce
        || create.logicalAddress !== fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId)) return false;
      const groups = Object.values(Object.groupBy(ofStage(all, 'anchor'), row => row.artifactHash))
        .filter(rows => mayBeOrder(rows, create.logicalAddress, nonce))
        .filter(rows => !isClosedUnsent(owner, rows))
        .filter(rows => !view.withheldOrders?.some(proof => proof.contested === false
          && proof.artifactHash === rows[0].artifactHash && matchesWithheld(rows, proof.artifactHash)
          && withheldOrder({...view, ...journal.approvalView(owner)}, proof.purchaseId, anchorSlot(journal, owner, proof.purchaseId)) === proof));
      if (groups.length !== 1) return false;
      const rows = groups[0], signed = rows.find(row => row.state === 'signed');
      if (signed?.kind !== 'create' || !matchesWithheld(rows, signed.artifactHash)
        || records.some(row => row.artifactHash !== signed.artifactHash)) return false;
      const {content} = JSON.parse(Buffer.from(signed.bytes, 'base64').toString('utf8'));
      if (content.from !== from || content.nonce !== nonce || content.data[1].metadata.logicalAddress !== create.logicalAddress
        || content.to !== create.transaction.content.to || !isDeepStrictEqual(content.data[1].data, create.transaction.content.data[1].data)) return false;
      if (finish) {
        if (!operationIsOver(operation) || stopped?.() !== false || !isDeepStrictEqual(records, await readChecked())) return false;
        await journal.updateUnderOwner(owner, doc => {
          if (doc.revision !== view.revision) throw refusal(STALE);
          const closedRevision = doc.revision + 1;
          (doc.withheldOrders ??= []).push({purchaseId, originalRequestHash: slot.originalRequestHash, artifactHash: signed.artifactHash, closedRevision, contested: false});
          Object.assign(doc, closeSlots({approvals: doc.approvals, useIntents: doc.useIntents}, {purchaseId, approval: 1, closedRevision}));
        });
      }
      return true;
    });
  }
  async function release(owner, purchaseId) {
    const saved = () => purchaseRecords(journal.approvalView(owner), purchaseId).slots['1:anchor-create'], operation = readers.operation(purchaseId), request = {accountId, operationId: operation?.id};
    const save = change => journal.updateApprovals(owner, change, undefined, purchaseId);
    const issued = saved()?.writeState === 'issued';
    if (!issued && !['claimed', 'unsent'].includes(saved()?.writeState)) return false;
    if (saved().closed) return saved().writeState === 'unsent';
    if (!service || operation?.id !== purchaseId || operation.state?.protocol?.agreement || operation.state?.protocol?.walletAnchorReceipt
      || !agrees(purchaseId)) return false;
    // `unsent` was saved on this proof, and no request can start after it. A claim proves the same only in the process that made it.
    const isClaimed = saved().writeState === 'claimed', isDecided = !isClaimed || (completed && !claimedEarlier.has(purchaseId));
    const create = JSON.parse(saved().originalRequest).params[0], {nonce} = create.transaction.content;
    const proven = issued ? await withheld(owner, purchaseId, create)
      : await withSettlementHistory(settlementEvidence, owner, purchaseId, 'anchor', async ({readChecked}) =>
        isUnrequested(owner, operation, await readChecked(), isDecided, nonce));
    if (!proven || stopped?.() !== false) return false;
    // The save reads the journal again. From here on no signed bytes of this order record can be sent, whatever stops next.
    if (isClaimed) await save(section => endClaim(section, {purchaseId, slot: ANCHOR_SLOT, writeState: 'unsent'}));
    // When the time is over, the client saves the expiry and then refuses the cancel. Its own refusal below decides.
    if (!operationIsOver(readers.operation(purchaseId))) await service.cancel(request).catch(error => { if (error?.code !== 'invalid_state') throw error; });
    ending = {...request, requestHash: agreementRequestHash(create)};
    try { await service.retireUnsentAgreementPlan(request); } finally { ending = null; }
    const current = readers.operation(purchaseId);
    if (!['expired', 'cancelled', 'agreement_rejected'].includes(current?.status) || current.id !== purchaseId
      || current.state?.protocol?.agreement || current.state?.protocol?.walletAnchorReceipt || stopped?.() !== false) return false;
    if (issued) return withheld(owner, purchaseId, create, true);
    await closeApproval(owner, {purchaseId, approval: 1});
    return true;
  }

  /** Whether the client's receipt, its one claim, the slot of this journal and the wallet's signed bytes all name the same order. */
  function isSameOrder(operation, receipt, slot, history, rows) {
    const {planned, walletAnchorClaimed, walletAnchorReceipt} = operation.state.protocol, claims = history.filter(({type}) => type === 'protocol_wallet_anchor_claimed'), claim = claims[0]?.data;
    // The wallet files the same signed bytes once for each pass. The hash in the receipt names their whole content.
    const signed = rows.filter(({kind, state}) => kind === 'create' && state === 'signed').map(({bytes, artifactHash}) => {
      try {
        const saved = Buffer.from(bytes, 'base64'), {hash, content} = JSON.parse(saved.toString('utf8'));
        return sha256Hex(saved) === artifactHash && sha256Hex(JSON.stringify(content)) === hash && hash === receipt.transactionRef.value ? content : null;
      } catch { return null; }
    }).find(Boolean);
    if (walletAnchorClaimed !== true || claims.length !== 1 || !signed || !history.every(({seq}, i) => seq === i + 1)) return false;
    const {from, nonce, data: [, program]} = signed, address = fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId);
    // Two receipts of one order can differ in when and how each was read, but not in what they name.
    const named = ({transactionRef, contentHash, logicalAddress, nativeAddress, nonce}) => [transactionRef, contentHash, logicalAddress, nativeAddress, nonce];
    return isDeepStrictEqual(named(walletAnchorReceipt ?? receipt), named(receipt)) && receipt.observationDisposition === 'established' && from === operation.terms.buyer.wallet
      && /^[0-9a-f]{64}$/.test(claim.agreementHash) && Number.isSafeInteger(claim.nonce)
      && receipt.state === 'finalized' && [receipt, claim, program.metadata].every(({logicalAddress}) => logicalAddress === address)
      && [receipt.contentHash, program.metadata.contentHash, planned?.plan?.agreementHash].every(hash => hash === claim.agreementHash)
      && receipt.nativeAddress === claim.nativeAddress && receipt.nativeAddress === program.storageAddress
      && receipt.nonce === String(claim.nonce) && nonce === claim.nonce && sha256Hex(canonicalize(program)) === slot.materialHashes?.createPreimage;
  }
  async function completeOrder(owner, purchaseId) {
    const view = journal.liveView(), {records, slots} = purchaseRecords(journal.approvalView(owner), purchaseId), slot = slots['1:anchor-create'], hasEntry = Object.hasOwn(view.entries, purchaseId);
    if (!savedPurchases || !walletRecords || slot?.writeState !== 'issued' || records[2] || slots['2:payment']
      || view.withheldOrders?.some(own(purchaseId))) return false;
    // Only an entry without its row needs a proof. Most purchases have both, so the row is looked for first.
    if (hasEntry && await savedPurchases.getPurchase(purchaseId, {owner})) return false;
    const operation = readers.operation(purchaseId), {agreement, walletAnchorReceipt, sellerReceipt} = operation?.state?.protocol ?? {}, receipt = agreement?.anchorReceipt ?? walletAnchorReceipt;
    if (operation?.id !== purchaseId || !receipt || !agrees(purchaseId)) return false;
    const {termsHash, terms: {price: {amountOs}, seller: {payee}}} = operation, binding = bindingOf(view, purchaseId, 'anchor');
    const [reserved, ...more] = view.reservations.filter(row => own(purchaseId)(row) && row.stage === 'payment'), {priceOs, networkFeeOs} = reserved?.parts ?? {};
    if (more.length || reserved?.state !== 'linked' || reserved.binding || priceOs !== amountOs || networkFeeOs !== PAID_WRITE_FEE_CEILING_OS
      || binding?.operationId !== purchaseId || binding.reservedWriteId !== readAnchorReservedWriteId(operation)) return false;
    const proven = await withSettlementHistory(settlementEvidence, owner, purchaseId, 'anchor', async ({laneOwner, readChecked}) => {
      if (!laneOwner) return false;
      const own = await readChecked(), history = readers.history(purchaseId);
      return !own.some(({kind}) => kind === 'native') && !paymentTraced(operation, history) && isSameOrder(operation, receipt, slot, history, await walletRecords());
    });
    // The same record as the one that the Start saves, in the same order.
    const record = Object.freeze({state: 'started', agreementAnchor: 'done', payment: 'approved', termsHash, amountOs, feeCeilingOs: networkFeeOs, payee, reservation: purchaseId});
    const row = proven ? await savedPurchases.getPurchase(purchaseId, {owner}) : null;
    if (!proven || (row && canonicalize(row) !== canonicalize(record)) || stopped?.() !== false) return false;
    if (hasEntry) {
      // The entry stays as it is, and Approval 1 is left to a later step of this purchase.
      if (!Object.entries(journal.liveView().entries).some(([id, entry]) => id === purchaseId && canonicalize(entry) === canonicalize(record))) return false;
      await savedPurchases.savePurchase(purchaseId, record, {owner});
      return true;
    }
    await journal.updateUnderOwner(owner, doc => {
      if (doc.revision !== view.revision) throw refusal(STALE);
      doc.entries[purchaseId] = {...record};
    });
    if (!row) await savedPurchases.savePurchase(purchaseId, record, {owner});
    // A close that fails changes no outcome. A later end of this purchase repeats it.
    if (sellerReceipt || operationIsOver(operation)) await closeApproval(owner, {purchaseId, approval: 1}).catch(() => {});
    return true;
  }

  async function recheckPayments(owner, purchaseId) {
    const {useIntents} = journal.approvalView(owner);
    paymentReads.startRound(owner);
    for (const id of purchaseId === undefined ? Object.keys(useIntents) : [purchaseId]) {
      if (stopped && stopped() !== false) return;
      try {
        const operation = readers.operation(id), isOut = useIntents[id]?.['2:payment']?.writeState === 'issued' && PAYMENT_OUT.includes(operation?.status);
        if (!isOut && !stoppedDelivery(operation, () => readers.history(id))) continue;
        // The client goes on after a stop of this computer only when it is given the number of that suspension.
        const {id: suspension, cause} = operation.state?.protocol?.sellerSuspension ?? {};
        await paymentReads.read(() => service.protocolRecheck({operationId: id, token: tokenOf(id), ...(HOST_STOPS.includes(cause) && {resumeSuspensionId: suspension})}), owner);
      } catch { /* The payment stays as it was saved. The next start or repeat asks again. */ }
    }
  }

  /** Decides about one stage with its wallet history open. Answers the step that keeps it open, or null. Unless `matched` it only looks. */
  async function decide(owner, purchaseId, stage, matched, readChecked) {
    const records = await readChecked(), view = journal.liveView(), historySeq = settlementEvidence.currentHistorySeq();
    if (stage === 'anchor' && view.withheldOrders) {
      const proof = withheldOrder({...view, ...journal.approvalView(owner)}, purchaseId, anchorSlot(journal, owner, purchaseId));
      if (proof) {
        if (!matched || proof.contested !== false) return ANCHOR_OPEN;
        const rows = (await walletRecords()).filter(row => row.artifactHash === proof.artifactHash), current = readers.operation(purchaseId);
        if (operationIsOver(current) && !current.state?.protocol?.agreement && !current.state?.protocol?.walletAnchorReceipt
          && matchesWithheld(rows, proof.artifactHash)
          && await isUnrequested(owner, current, records, false)) return null;
        await journal.updateUnderOwner(owner, doc => {
          if (doc.revision !== view.revision) throw refusal(STALE);
          doc.withheldOrders.find(row => isDeepStrictEqual(row, proof)).contested = true;
        });
        return ANCHOR_OPEN;
      }
    }
    const claim = stage === 'anchor' && unsentClaim(journal, owner, purchaseId), operation = readers.operation(purchaseId);
    // Closing a claim frees the wallet and keeps both amounts on their original day.
    if (claim) return claim.closed && claim.writeState === 'unsent' && await isUnrequested(owner, operation, records, true) ? null : ANCHOR_OPEN;
    const binding = bindingOf(view, purchaseId, stage), record = ledger.keyedAll().find(row => own(purchaseId)(row) && row.stage === stage);
    const issued = writeState(view, purchaseId, stage) === 'issued';
    const history = stage === 'payment' && readers.history(purchaseId);
    const sent = issued || mayBeSent(records, stage) || (history && (paymentIssued(operation, history) || paymentTraced(operation, history, journal, owner, records)))
      || mayBeUnrecorded(journal, owner, operation, purchaseId, stage, records);
    const step = !sent ? null : stage === 'payment' ? PAYMENT_OPEN : ANCHOR_OPEN;
    // Only its own repeat finishes the release of an unsent Start, whether or not the ledger released the stage. Its open rows are left alone here.
    const unsent = view.settlementIntents.some(row => own(purchaseId)(row) && row.stage === stage && row.state === 'open' && row.settlementId.startsWith(UNSENT));
    if (!matched || unsent || !record || binding?.operationId !== operation.id || step === ANCHOR_OPEN || (!sent && operation.status !== 'cancelled')) return step;
    let answer = null, outcome;
    if (sent && stage === 'payment') try { answer = await paymentReads.read(() => readers.passiveVerification(purchaseId, stage), owner); } catch { /* A read that failed is a missing answer. */ }
    const latest = await readChecked();
    if (!journal.isLive(owner)) throw refusal(OWNER_REQUIRED);
    if (!isDeepStrictEqual(latest, records)) return EXHAUSTED;
    try { outcome = sent ? settlementEvidence.acceptPassiveResult(answer, binding) : settlementEvidence.acceptRevocation(binding, {records: latest}); } catch (error) {
      if (error.code !== REJECTED && error.code !== UNPROVEN) throw error;
      return step;
    }
    // The first settlement fixes the ID, also when the client's history has grown since.
    const settlementId = record.settlements.at(-1)?.id ?? view.settlementIntents.findLast(row => row.key === record.key && row.state === 'open')?.settlementId
      ?? `${purchaseId}:${stage}:${historySeq}:${outcome.kind}`;
    let settled;
    try {
      settled = await lane.settleStage(owner, {purchaseId, stage, settlementId, outcome, historySeq, expectedRevision: outcome.bindingClosedRevision ?? view.revision});
    } catch (error) {
      // The journal keeps its last room for a payment that may be out. This write was never sent, so it keeps its charge until a later run.
      if (sent || error.code !== FULL) throw error;
      return step;
    }
    if (!settled.released) return step;
    if (issued) await journal.releaseIssuedPayment(owner, {purchaseId, to: 'done', expectedRevision: journal.liveView().revision,
      isProven: () => settlementEvidence.isVerifiedEvidence(outcome, binding)});
    return null;
  }
  async function readBack(owner, purchaseId, stage, debits, matched = true) {
    const view = journal.liveView(), issued = stage === 'payment' && writeState(view, purchaseId, stage) === 'issued';
    // A settlement that the ledger holds and the journal has not marked done yet is finished below.
    const open = view.settlementIntents.some(row => own(purchaseId)(row) && row.stage === stage && row.state === 'open');
    if (!issued && !open && debits.some(row => own(purchaseId)(row) && row.stage === stage && row.released)) return null;
    // Without the client's purchase nobody can say whether its anchor was sent.
    if (!readers.operation(purchaseId)) return stage === 'anchor' ? ANCHOR_OPEN : issued ? PAYMENT_OPEN : null;
    for (let attempt = 0; attempt < SETTLEMENT_RETRY_LIMIT; attempt++) {
      try {
        return await withSettlementHistory(settlementEvidence, owner, purchaseId, stage, ({readChecked}) => decide(owner, purchaseId, stage, matched, readChecked));
      } catch (error) {
        if (error.code === STALE) continue;
        if (error.code !== WITHHELD) throw error;
        // The ledger's own verdict has the same code as the lane's about one purchase, and throws again here.
        ledger.keyedAll();
        return UNMATCHED;
      }
    }
    return EXHAUSTED;
  }
  const closeApproval = (owner, {purchaseId, approval}) => journal.updateApprovals(owner, section => closeSlots(section, {purchaseId, approval, closedRevision: journal.liveView().revision + 1}), undefined, purchaseId);
  /** Whether the payment is settled here and the client saved it as verified too. Then no approval of the purchase is needed any more. */
  const isPaid = purchaseId => journal.liveView().entries[purchaseId]?.payment === 'done' && readers.operation(purchaseId)?.status === 'settled_verified';
  /** Reads both stages back. `missing` is the step of a payment or a settlement that has no decisive answer yet. */
  async function readPurchase(owner, purchaseId, debits, matched) {
    const steps = [];
    for (const stage of STAGES) steps.push(await readBack(owner, purchaseId, stage, debits, matched));
    // The first run is before the approval guard of the wallet is made. A close that fails changes no outcome, and the next run repeats it.
    if (matched !== false && isPaid(purchaseId)) await closeOpenApprovals({guard: {closeBinding: closeApproval}, journal}, owner, {purchaseId, reason: 'settled_verified'});
    return {missing: steps.find(step => step === PAYMENT_OPEN || step === EXHAUSTED), anchor: steps.find(step => step === ANCHOR_OPEN), unmatched: steps.includes(UNMATCHED)};
  }

  async function fullRun(owner) {
    if (served) throw refusal(SCOPE_REQUIRED);
    completed = false;
    begin(owner);
    const {unmatched} = await lane.reconcileAtOpen(owner), debits = ledger.keyedAll(), {entries, reservations, settlementIntents} = journal.liveView();
    const withheld = new Set(unmatched.map(({purchaseId}) => purchaseId)), next = new Map();
    for (const id of Object.keys(journal.approvalView(owner).useIntents)) if (unsentClaim(journal, owner, id)?.writeState === 'claimed') claimedEarlier.add(id);
    const issued = Object.keys(entries).filter(id => STAGES.some(stage => writeState({entries}, id, stage) === 'issued'));
    const purchases = new Set([...[...debits, ...reservations, ...settlementIntents].map(({purchaseId}) => purchaseId), ...issued]);
    for (const purchaseId of purchases) if (!withheld.has(purchaseId) && isOrphan(purchaseId, debits)) {
      orphan = true;
      throw refusal(WITHHELD);
    }
    for (const purchaseId of purchases) {
      // What a release cannot prove or finish is held below.
      if (!withheld.has(purchaseId)) await release(owner, purchaseId).catch(() => {});
      if (!withheld.has(purchaseId)) await completeOrder(owner, purchaseId).catch(() => {});
      // A withheld purchase is looked at too: after its repair, what may have been sent before this start must still hold it.
      const found = await readPurchase(owner, purchaseId, debits, !withheld.has(purchaseId)), blocked = withheld.has(purchaseId) || found.unmatched ? UNMATCHED : undefined;
      if (blocked ?? found.missing ?? found.anchor) next.set(purchaseId, {blocked, payment: found.missing, anchor: found.anchor});
    }
    holds = next;
    orphan = false;
    completed = true;
  }
  async function scopedRun(owner, purchaseId) {
    if (!completed) throw incomplete(INCOMPLETE);
    let blocked = INCOMPLETE;
    const hold = more => { holds.set(purchaseId, {...holds.get(purchaseId), blocked, ...more}); };
    try {
      const debits = begin(owner);
      if (isOrphan(purchaseId, debits) && agrees(purchaseId)) {
        blocked = ORPHAN;
        throw refusal(WITHHELD);
      }
      const {missing, unmatched} = await readPurchase(owner, purchaseId, debits);
      blocked = unmatched || !agrees(purchaseId) ? UNMATCHED : undefined;
      // A missing answer adds no hold and lifts none. An anchor this process sent is not held, and an older hold on one stays.
      hold(missing || blocked ? {} : {payment: undefined});
      return missing && 'pending';
    } catch (error) {
      hold();
      throw error;
    }
  }
  async function run(owner, ...given) {
    const [scope] = given, purchaseId = scope?.purchaseId, shared = running.get(purchaseId);
    if (given.length && !(hasExactly(scope, ['purchaseId']) && isPurchaseId(purchaseId))) throw refusal(SCOPE_REQUIRED);
    if (shared && shared.owner === owner) return shared.result;
    const mine = {owner, result: queue.then(() => given.length ? scopedRun(owner, purchaseId) : fullRun(owner))};
    running.set(purchaseId, mine);
    queue = mine.result.catch(() => {}).then(() => { if (running.get(purchaseId) === mine) running.delete(purchaseId); });
    return mine.result;
  }
  function requireReconciled(...given) {
    const [purchaseId] = given, named = given.length > 0;
    const step = orphan ? ORPHAN : !completed ? INCOMPLETE : named && !isPurchaseId(purchaseId) ? 'purchase-id-invalid'
      : named ? heldStep(purchaseId) : [...holds.keys()].map(heldStep).find(Boolean);
    if (step) throw incomplete(step);
    if (named) served = true;
  }
  return Object.freeze({run, requireReconciled, heldStep, release, completeOrder, readAgreementDelivery, recheckPayments});
}
