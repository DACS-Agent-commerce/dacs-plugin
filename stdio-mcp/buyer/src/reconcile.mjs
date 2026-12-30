// Read back both paid writes and settle only what the saved records prove. An executed order needs a matching receipt and chain answer.
// An executed payment needs its own chain proof. A resolved supersession keeps the fee against the limit and requires matching records of
// both purchases. A revocation needs a cancellation and proof that no request for signed bytes started. For an order, empty wallet history
// counts only while neither the client nor the journal shows a handoff. Unknown amounts stay held. No transaction is signed or sent here.
// A seller may receive a delivery request again. Time decides when to ask, never whether a payment succeeded.
import {DELIVERY_ANSWER_MS, deliveryDue, lastUpdateOf} from './delivery-readback.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
import {isDeepStrictEqual} from 'node:util';
import {canonicalize, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName, sha256Hex} from '@kynesyslabs/dacs';
import {agreementRequestHash, PAID_WRITE_FEE_CEILING_OS, readAnchorReservedWriteId} from '@kynesyslabs/dacs-client';
import {classifyDispatchHistory} from '@kynesyslabs/dacs-client/wallet/effect-history';
import {deriveStorageAddress} from '../dist/storage_tx.js';
import {closeOpenApprovals, closeSlots, endClaim, operationIsOver, purchaseRecords, readKeptRequest} from './approval-records.mjs';
import {isArchivedEntry, withheldOrder} from './journal.mjs';
import {recheckReason} from './outcomes.mjs';
import {registerClosureCheck, retiredOrder} from './purchase-gates.mjs';
import {isPurchaseId} from './purchase-id.mjs';
import {canReadIssuance, recordedEnd, recordedGuard, recordedWithdrawal, HOST_STOPS, PAYMENT_OUT, paymentIssued} from './purchase-store.mjs';
import {needsWalletProof, unsignedOrder, walletEndShown} from './wallet-ending.mjs';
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
const PORTS = {readers: ['operation', 'history', 'withEffectHistory', 'passiveVerification'], journal: ['isLive', 'liveView', 'approvalView', 'archivedApproval',
    'updateApprovals', 'updateUnderOwner', 'archiveApprovals', 'releaseIssuedAnchor', 'releaseIssuedPayment'],
  ledger: ['keyedAll', 'release'], lane: ['settleStage', 'reconcileAtOpen', 'coverage', 'releasedStages'], clock: ['now']};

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
// The client can save confirm-started and confirm-unknown when the current step refused before transport.
// Only the process that saw the refusal can use that decision with these rows.
const consistentWithRefusal = rows => rows.every(({state}) =>
  ['signed', 'signed-held', 'confirm-withheld', 'confirm-unknown', 'confirm-started'].includes(state));
function matchesWithheld(rows, artifactHash) {
  const signed = rows.find(row => row.state === 'signed');
  return rows.length === 3 && signed?.kind === 'create' && isText(signed.passId)
    && rows.every(row => row.passId === signed.passId && row.artifactHash === artifactHash)
    && rows.some(row => row.state === 'confirm-started') && rows.some(row => row.state === 'confirm-withheld')
    && sha256Hex(Buffer.from(signed.bytes, 'base64')) === artifactHash;
}
/** The address and nonce of each signed order in `rows`, or null for unreadable bytes or a mismatched hash. */
const ordersIn = rows => rows.filter(({state}) => state === 'signed').map(({bytes, artifactHash}) => {
  try {
    const saved = Buffer.from(bytes, 'base64');
    if (sha256Hex(saved) !== artifactHash) return null;
    const {content} = JSON.parse(saved.toString('utf8'));
    const address = content.data[1].metadata.logicalAddress;
    return isText(address) && Number.isSafeInteger(content.nonce) && content.nonce > 0 ? {address, nonce: content.nonce, content, artifactHash} : null;
  } catch { return null; }
});
// The wallet files each dispatch under its pass ID. Later states share the signed record's bytes.
// A native pass can name its own operation. Its bytes can keep a purchase on hold, never settle it.
function possiblePayment(operation, rows) {
  const {buyer, seller, price} = operation.terms;
  const anchor = operation.state.protocol.agreement.signedProjection?.content?.nonce;
  return Object.values(Object.groupBy(ofStage(rows, 'payment'), row => row.artifactHash)).some(group => {
    const signed = group.filter(row => row.state === 'signed');
    return !signed.length || signed.some(({bytes, artifactHash}) => {
      try {
        const raw = Buffer.from(bytes, 'base64');
        if (raw.toString('base64') !== bytes || sha256Hex(raw) !== artifactHash) return true;
        const {content} = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw));
        return !Number.isSafeInteger(content.nonce) || !content.from || !content.to || content.amount == null
          || ((!Number.isSafeInteger(anchor) || content.nonce > anchor) && content.from === buyer.wallet
            && content.to === seller.payee && String(content.amount) === price.amountOs);
      } catch { return true; }
    });
  });
}
function clearPaymentNonce(rows, binding) {
  const nonce = /^dem-transfer:[^:]+:([0-9]+)$/.exec(binding?.reservedWriteId)?.[1];
  if (!nonce || !Array.isArray(rows)) return false;
  return Object.values(Object.groupBy(ofStage(rows, 'payment'), row => row.artifactHash)).every(group => {
    const signed = group.filter(row => row.state === 'signed' || row.bytes !== undefined);
    return signed.length > 0 && signed.every(({bytes, artifactHash}) => {
      const raw = Buffer.from(bytes, 'base64');
      if (raw.toString('base64') !== bytes || sha256Hex(raw) !== artifactHash) return false;
      const {content} = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(raw));
      return Number.isSafeInteger(content.nonce) && content.nonce >= 0 && String(content.nonce) !== nonce;
    });
  });
}
/** Whether a signed artifact can be the order record of `address`, or one with its `nonce` when that is given. Bytes that nobody can read can. */
function mayBeOrder(rows, address, nonce) {
  const orders = ordersIn(rows);
  return !orders.length || orders.some(order => !order || order.address === address || (nonce !== undefined && order.nonce === nonce));
}
/**
 * Whether an anchor's CREATE may be out even when this purchase has only a signature on file. The wallet files a write
 * under the ID of the pass that sent it, and an older copy of its journal lacks the later records. So once the client or the journal claimed
 * the CREATE, no record is no proof. A claim stays in the journal or, for a finished purchase, in its archive.
 */
function mayBeUnrecorded(journal, owner, operation, purchaseId, stage, records) {
  if (stage !== 'anchor') return false;
  // A started entry uses its own checked history. Before that entry exists, a signature alone leaves the issued order held.
  if (ofStage(records, stage).length > 0 && journal.liveView().entries[purchaseId]) return false;
  // The client marks its intent as claimed before every handoff and keeps the mark when it drops the intent. An intent alone was never handed over.
  // A missing mark proves that, because no saved purchase is older than it: the purchase store is new here, and the journal refuses earlier versions.
  if (operation.state?.protocol?.walletAnchorClaimed === true) return true;
  const slot = anchorSlot(journal, owner, purchaseId);
  // A slot without a state counts as issued, as it does for the journal.
  return !!slot && slot.writeState !== 'approved';
}
// A cancellation or a failed transfer can follow the handoff. The purchase store keeps the earlier events.
function paymentTraced(operation, history, readers, journal, owner, records) {
  const protocol = operation.state?.protocol;
  if (journal && canReadIssuance && protocol?.agreement?.anchorReceipt) {
    const payment = journal.approvalView(owner).useIntents[operation.id]?.['2:payment'];
    if (payment && payment.writeState !== 'approved') return true;
  }
  if (protocol?.payment?.txHash || protocol?.settlement?.txHash
    || history.some(({type, data}) => ['protocol_native_transfer_observed', 'broadcast_reported', 'reported_hash_replaced', 'payment_uncertain'].includes(type)
      || (['payment_failed', 'cancelled'].includes(type) && data?.txHash))) return true;
  const {id} = operation, handoff = history.findLastIndex(row => row.type === 'payment_handoff');
  const saved = readers.paymentCoordinates?.(id);
  if (['cancelled', 'payment_failed'].includes(operation.status) && (handoff >= 0 || saved)) {
    if (!journal) return true;
    const data = history[handoff]?.data, binding = bindingOf(journal.liveView(), id, 'payment');
    if (operation.status === 'payment_failed' || !Number.isSafeInteger(data?.expectedNonce) || data.expectedNonce < 1
      || data.nonceFence + 1 !== data.expectedNonce || binding?.operationId !== id
      || binding.reservedWriteId !== `dem-transfer:${operation.terms.buyer.wallet}:${data.expectedNonce}`
      || (readers.paymentCoordinates && (saved?.operationId !== id || saved.from !== operation.terms.buyer.wallet
        || saved.expectedNonce !== data.expectedNonce || saved.nonceFence !== data.nonceFence || saved.payloadHash !== data.payloadHash))) return true;
  }
  if (saved?.reportedTxHash || saved?.observation || history.slice(handoff + 1).some(({type, data}) =>
    ['broadcast_reported', 'reported_hash_replaced', 'wallet_hash_unreadable'].includes(type) || data?.txHash || data?.hashNamed === true)) return true;
  const guards = history.filter(row => row.type === 'protocol_native_wallet_guard_issued');
  if (!guards.length && !protocol?.nativePaymentLaneIssued) return false;
  // The client keeps its guard after a proven withdrawal. Only the closed approval and its unclaimed slot can confirm it at cancellation.
  const last = history.at(-1);
  if (!journal || operation.status !== 'cancelled' || protocol?.nativePaymentLaneIssued !== true || guards.length !== 1
    || handoff < 0 || guards[0].seq <= handoff + 1 || !Number.isSafeInteger(last.data?.nonceFence)
    || last.data.nonceFence + 1 !== history[handoff].data?.expectedNonce
    || last.type !== 'cancelled' || !history.every(({seq}, i) => seq === i + 1)
    || history.slice(guards[0].seq, recordedWithdrawal(operation, history) ? -2 : -1)
      .some(({type, data}) => type !== 'seller_suspended' || !HOST_STOPS.includes(data?.cause))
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

// Bind an order read to the client's saved reservation and the transaction it recorded for this CREATE.
function recordedOrder(operation, binding, history, journal, owner) {
  const {agreement, walletAnchorClaimed, walletAnchorReceipt} = operation.state?.protocol ?? {};
  const receipt = agreement?.anchorReceipt ?? walletAnchorReceipt, txHash = receipt?.transactionRef?.value;
  if (walletAnchorClaimed !== true || binding.operationId !== operation.id) return null;
  const slot = anchorSlot(journal, owner, operation.id);
  // A passive transaction match cannot finish an interrupted save of the order. The first approval stays open until its copies agree.
  if (agreement && slot?.writeState === 'issued' && !slot.closed) return null;
  if (!receipt && !agreement) {
    // Before the receipt, the client authenticates the signed CREATE of the one retained plan.
    const claims = history.filter(row => row.type === 'protocol_wallet_anchor_claimed'), claim = claims[0]?.data;
    const intent = operation.state.protocol.walletAnchor;
    if (slot?.writeState !== 'issued' || claims.length !== 1 || !claim || !intent || !history.every(({seq}, i) => seq === i + 1)) return null;
    if (!isText(claim.planId) || !isText(claim.nativeAddress) || !/^[a-f0-9]{64}$/.test(claim.requestHash)
      || claim.logicalAddress !== intent.logicalAddress || claim.agreementHash !== intent.receiptContentHash) return null;
    // A close keeps only hashes. The client matches the claim to its retained plan in either case.
    if (!slot.closed) try {
      const create = JSON.parse(slot.originalRequest).params[0];
      if (claim.requestHash !== agreementRequestHash(create) || claim.nonce !== create.transaction.content.nonce
        || claim.logicalAddress !== create.logicalAddress) return null;
    } catch { return null; }
  } else if (!isText(txHash) || !/^[a-f0-9]{64}$/.test(txHash)) return null;
  try { if (readAnchorReservedWriteId(operation) !== binding.reservedWriteId) return null; } catch { return null; }
  const claimed = history.findLast(row => row.type === 'protocol_wallet_anchor_claimed')?.data?.nonce;
  const nonce = agreement?.signedProjection?.content?.nonce ?? claimed ?? Number(receipt?.nonce);
  if ((claimed !== undefined && claimed !== nonce) || (receipt?.nonce !== undefined && receipt.nonce !== nonce && receipt.nonce !== String(nonce))) return null;
  const chainIdentity = operation.terms.domain?.chainIdentity;
  return Number.isSafeInteger(nonce) && nonce > 0 && isText(chainIdentity) ? {txHash, nonce, chainIdentity} : null;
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
  // The client records the competing settlement and then the resolution of this wallet's own transfer. Both must still agree.
  function supersededPayment(binding) {
    const {purchaseId} = requireScope(), operation = readers.operation(purchaseId);
    if (operation?.status !== 'superseded' || !readers.paymentCoordinates || binding.stage !== 'payment'
      || operation.id !== binding.operationId || writeState(journal.liveView(), purchaseId, 'payment') !== 'issued') return null;
    const history = readers.history(purchaseId), last = history.at(-1), saved = readers.paymentCoordinates(purchaseId);
    const {txHash, supersededBy, nativeLaneResolved, slotConsumed, txNonce, txStatus} = saved?.observation ?? {};
    if (last?.type !== 'native_supersession_resolved' || last.data?.txHash !== txHash || last.data?.supersededBy !== supersededBy
      || !isPurchaseId(supersededBy) || supersededBy === purchaseId || nativeLaneResolved !== true || slotConsumed !== true
      || txStatus !== 'confirmed' || !Number.isSafeInteger(txNonce) || txNonce < 1 || txNonce !== saved.expectedNonce
      || saved.operationId !== purchaseId || saved.from !== operation.terms.buyer.wallet || saved.network !== operation.terms.network
      || binding.reservedWriteId !== `dem-transfer:${saved.from}:${txNonce}` || !/^[a-f0-9]{64}$/.test(txHash)
      || !/^[a-f0-9]{64}$/.test(saved.reportedTxHash) || saved.reportedTxHash === txHash
      || history.findLast(row => row.type === 'payment_handoff')?.data?.expectedNonce !== txNonce
      || history.findLast(row => ['broadcast_reported', 'reported_hash_replaced'].includes(row.type))?.data?.txHash !== saved.reportedTxHash) return null;
    const other = readers.operation(supersededBy), winner = readers.paymentCoordinates(supersededBy), record = retained(binding);
    if (!record || other?.status !== 'settled_verified' || other.accountId !== operation.accountId || !winner?.verifiedAt
      || other.terms.domain.chainIdentity !== operation.terms.domain.chainIdentity || winner.operationId !== supersededBy
      || winner.reportedTxHash !== txHash || winner.from !== saved.from || winner.network !== saved.network || winner.expectedNonce !== txNonce
      || winner.observation?.txHash !== txHash || winner.observation.slotConsumed !== true || winner.observation.txNonce !== txNonce) return null;
    return register({kind: 'failed-unused', feeOs: record.parts.networkFeeOs, evidence: {txHash, supersededBy}}, binding);
  }
  const evidence = Object.freeze({
    currentHistorySeq: () => readers.history(requireScope().purchaseId).reduce((highest, {seq}) => Math.max(highest, seq), 0),
    async withPurchase(owner, purchaseId, work) {
      if (!journal.isLive(owner)) throw refusal(OWNER_REQUIRED);
      if (scope) throw refusal(OUT_OF_SCOPE);
      scope = {owner, purchaseId, accepted: new Map(), checks: new Map(), effect: null};
      try { return await work(); } finally { scope = null; }
    },
    /** True only for the object registered in the open scope, with the four values it was registered for. */
    isVerifiedEvidence(outcome, binding) {
      const kept = scope && journal.isLive(scope.owner) ? scope.accepted.get(outcome) : undefined;
      return !!kept && isDeepStrictEqual({...binding}, kept) && (!scope.checks.has(outcome) || scope.checks.get(outcome)());
    },
    acceptPassiveResult(result, binding) {
      requireScope();
      if (binding?.stage === 'anchor') {
        const record = retained(binding), id = binding.purchaseId;
        const evidence = record && recordedOrder(readers.operation(id), binding, readers.history(id), journal, scope.owner);
        const txHash = evidence?.txHash ?? result?.evidence?.txHash;
        if (!evidence || !isText(txHash) || !/^[a-f0-9]{64}$/.test(txHash)
          || !isDeepStrictEqual(result, {operationId: id, stage: 'anchor', status: 'verified', evidence: {...evidence, txHash}})) throw refusal(REJECTED);
        return register({kind: 'executed', feeOs: record.parts.networkFeeOs}, binding);
      }
      const record = binding?.stage === 'payment' ? retained(binding) : null, nonce = /^dem-transfer:[^:]+:([0-9]+)$/.exec(binding?.reservedWriteId)?.[1];
      // A nonce that another transaction used is no proof about this payment, so `unused` is refused like a missing answer.
      if (!record || !readers.history(binding.purchaseId).length || !hasExactly(result, ['evidence', 'operationId', 'stage', 'status']) || result.status !== 'verified' || result.stage !== 'payment'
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
        && (stage !== 'payment' || (!paymentTraced(operation, history, readers, journal, owner, records)
          && (!needsWalletProof(operation, history) || effect.read.current?.())
          && (operation.state?.protocol?.nativePaymentLaneIssued !== true || effect.read.clearWrite === binding.reservedWriteId)))
        && (!canReadIssuance || !operation.state?.protocol?.agreement?.anchorReceipt
          // An issued guard also needs paymentTraced's closed, withdrawn slot and the independent clearWrite check above.
          || (stage === 'payment' && (recordedEnd(operation, history) || recordedGuard(operation, history))))
        // A dropped intent and a proven unissued anchor with a held lane may follow cancellation.
        && history.every(({seq}, index) => seq === index + 1)
        && history.findLast(event => event.type !== INTENT_DROPPED && !keptAnchorPlan(event, stage, records, operation, history))?.type === 'cancelled'
        // A write the journal calls issued or done was sent, also when the wallet's history does not show it.
        && !['issued', 'done'].includes(writeState(view, purchaseId, stage))
        && onlySigned(records, stage)
        && !mayBeUnrecorded(journal, owner, operation, purchaseId, stage, records);
      if (!proven) throw refusal(UNPROVEN);
      const outcome = register({kind: 'revoked', bindingClosedRevision: view.revision, clientOperation: 'cancelled'}, binding);
      if (effect.read.current) scope.checks.set(outcome, effect.read.current);
      return outcome;
    },
  });
  async function withEffectHistory(purchaseId, stage, work) {
    const open = requireScope(), effect = open.effect = {stage, read: null};
    return readers.withEffectHistory(purchaseId, stage, history => work(Object.freeze({...history, async readChecked() {
      // An array is the latest one from here on only once it is awaited, and no longer when the next read starts.
      const read = effect.read = {}, records = await history.readChecked();
      const operation = stage === 'payment' && readers.operation(purchaseId);
      if (operation?.status === 'cancelled' && operation.state?.protocol?.nativePaymentLaneIssued === true) {
        const binding = bindingOf(journal.liveView(), purchaseId, stage);
        try {
          if (clearPaymentNonce(await parts.walletRecords(), binding)) read.clearWrite = binding.reservedWriteId;
        } catch { /* Without readable wallet history the withdrawal remains unproven. */ }
      }
      const history = operation?.status === 'cancelled' && readers.history(purchaseId);
      if (history && recordedWithdrawal(operation, history)) {
        // The pre-guard verifier excludes issued guards. Keep checking the same
        // operation, history and clear nonce across the settlement intent write.
        read.current = () => !!read.clearWrite && read.clearWrite === effect.read.clearWrite
          && isDeepStrictEqual(records, effect.read.records) && isDeepStrictEqual(operation, readers.operation(purchaseId))
          && isDeepStrictEqual(history, readers.history(purchaseId));
      } else if (history && needsWalletProof(operation, history)) {
        const unproven = () => refusal('wallet_close_unproven');
        try {
          const current = await readers.walletEnding.verify({owner: open.owner, journal, ledger, id: purchaseId}, records);
          read.current = () => {
            try { if (current()) return true; } catch { /* Missing proof keeps the debit held. */ }
            throw unproven();
          };
        } catch { throw unproven(); }
      }
      read.records = records;
      return records;
    }})));
  }
  const parts = {withEffectHistory, supersededPayment, journal, ledger};
  evidenceParts.set(evidence, parts);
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
 * - release(owner, purchaseId) saves a proven unsent claim as `unsent`. An issued order needs a withheld confirmation or retirement by its own wallet.
 *   It ends the purchase and asks the client to retire its plan. A refusal rejects with the client's code. Saved steps, including a cancel,
 *   stand for the next attempt. It closes Approval 1 last, saving the withheld proof with it for an issued order. Both amounts stay on
 *   their original day. It resolves true on closure, false on insufficient proof. An already closed slot returns true for `unsent` or a saved retirement.
 *   It needs `service`, `accountId` and `walletRecords`, the reader of all dispatch records of the wallet. Before the first save it
 *   requires `stopped()` to return false. With `keyCalls`, the process that refused the key saves that proof with the closure, and only an
 *   order without any sign of a signature gets one. After a restart a closed `unsent` slot with a proof counts only when it still fits.
 * - completeOrder(owner, purchaseId) saves the journal entry of an order that the client has read back, when a process ended before it saved its
 *   own. The client's saved receipt, its claim, the issued slot and the wallet's signed bytes must name the same order, and nothing of a payment
 *   may be there. It reads no node, frees no amount, and needs `walletRecords` and `savedPurchases`. It saves nothing unless `stopped()` returns
 *   false. It resolves true once the entry is saved, and false on insufficient proof. The full run tries it for each purchase. An entry that is
 *   already there is never changed: when it equals the proven one and only its row in the purchase store is missing, that row is saved.
 * - readAgreementDelivery(request) is what that client asks before it gives up a plan. It names a request only while `release` ends it.
 * - recheckPayments(owner, purchaseId?) asks the client about open payments first, including an issued supersession awaiting its final
 *   record. A paid purchase may then ask the seller again about an outstanding delivery, including a request held back by a local stop.
 *   An ID selects one purchase. Passing null starts a payment-only round for a blocking entry, with no seller calls or order reads. A stop prevents further requests. Only run decides what the saved answers prove.
 * - paymentReads.startRound(owner) starts the shared limit for these reads and those of run. read(work, owner, answerMs) starts a delivery
 *   only with time for its whole answer. Without paymentReads there is no limit.
 */
export function createReconciliation({journal, ledger, lane, readers, settlementEvidence, service, accountId, tokenOf, walletRecords, keyCalls, savedPurchases, stopped, clock, paymentReads = {startRound() {}, read: work => work()}} = {}) {
  requirePorts({journal, ledger, lane, readers, clock});
  const parts = evidenceParts.get(settlementEvidence);
  if (parts?.journal !== journal || parts.ledger !== ledger) throw invalidPorts();
  parts.walletRecords ??= walletRecords;
  /** purchaseId → {blocked, payment, anchor}, each a step or nothing. A later run may clear one of them and must keep the others. */
  let holds = new Map(), completed = false, orphan = false, served = false, queue = Promise.resolve();
  const running = new Map();
  const heldStep = purchaseId => { const {blocked, payment, anchor} = holds.get(purchaseId) ?? {}; return blocked ?? payment ?? anchor ?? null; };

  // Opening and repeats may check payments first. All reads under one wallet lock share its original deadline.
  let roundOwner, paymentOnlyOwner;
  function startRound(owner, opening = false) {
    if (roundOwner === owner) return;
    paymentReads.startRound(owner, opening);
    roundOwner = owner;
  }

  function begin(owner) {
    if (!journal.isLive(owner)) throw refusal(OWNER_REQUIRED);
    startRound(owner);
    // No reservation has this ID, so nothing changes. A lock left on the ledger refuses here, before the journal is written.
    ledger.release('');
    return ledger.keyedAll();
  }
  /** Whether the ledger holds a debit of a purchase the client does not know, or a settlement that no binding of the purchase explains. */
  function isOrphan(purchaseId, debits) {
    const view = journal.liveView(), records = debits.filter(own(purchaseId)), operation = readers.operation(purchaseId);
    // An older purchase store cannot reopen a delivery whose accounting has already been filed.
    if (isArchivedEntry(view, purchaseId) && (operation?.status !== 'settled_verified'
      || !operationIsOver(operation) || operation.state?.protocol?.stage !== 'completed')) return true;
    if (isReleasedStart(records, view.settlementIntents.filter(own(purchaseId)), operation, view, purchaseId)) return false;
    return records.some(({stage, settlements}) => !operation || (settlements.length > 0 && bindingOf(view, purchaseId, stage)?.operationId !== operation.id));
  }
  /** Whether the journal and the ledger agree about a purchase. Another refusal of the lane is its own later check. */
  const agrees = purchaseId => !journal.liveView().settlementIntents.some(row => own(purchaseId)(row) && row.state === 'open') && STAGES.every(stage => {
    try { lane.coverage({purchaseId, stage}); } catch (error) { return error.code !== WITHHELD; }
    return true;
  });

  function issuedSlot(view, purchaseId, slot, approvals) {
    return view.walletJournalId && view.store?.identity && walletRecords && !Object.hasOwn(view.entries, purchaseId) && slot?.writeState === 'issued'
      && !approvals[purchaseId]?.[2] && !bindingOf(view, purchaseId, 'payment') && !view.settlementIntents.some(own(purchaseId));
  }
  // Both delivery proofs refer to the same reserved write and the client's single claim of the saved request.
  function orderClaim(view, purchaseId, operation, create) {
    const protocol = operation?.state?.protocol, binding = bindingOf(view, purchaseId, 'anchor');
    const history = readers.history(purchaseId), claims = history.filter(row => row.type === 'protocol_wallet_anchor_claimed');
    if (operation?.id !== purchaseId || protocol?.walletAnchorClaimed !== true || protocol.agreement || protocol.walletAnchorReceipt
      || binding?.operationId !== purchaseId || readAnchorReservedWriteId(operation) !== binding.reservedWriteId
      || !history.every(({seq}, i) => seq === i + 1) || paymentTraced(operation, history, readers) || claims.length !== 1
      || claims[0].data?.requestHash !== agreementRequestHash(create) || claims[0].data.nonce !== create.transaction.content.nonce
      || create.logicalAddress !== fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId)) return null;
    return claims[0].data;
  }
  // Scope the client's questions to one call. Only the journal and the client's current claim supply the answer.
  const ending = new AsyncLocalStorage();
  function issuedRequest(owner, purchaseId, revision) {
    try {
      if (!isText(accountId) || !journal.isLive(owner) || stopped?.() !== false) return null;
      const view = journal.liveView(), {approvals, useIntents} = journal.approvalView(owner);
      if (view.revision !== revision || !issuedSlot(view, purchaseId, useIntents[purchaseId]?.[ANCHOR_SLOT], approvals)
        || !agrees(purchaseId) || !STAGES.every(stage => view.reservations.some(row => own(purchaseId)(row) && row.stage === stage && row.state === 'linked'))) return null;
      const {originalRequest, request} = readKeptRequest({approvals, useIntents}, {purchaseId, approval: 1, kind: 'anchor-create'});
      const create = originalRequest.params[0], {nonce, from} = create.transaction.content;
      const operation = readers.operation(purchaseId), protocol = operation?.state?.protocol;
      const claim = orderClaim(view, purchaseId, operation, create);
      if (!claim || operation.accountId !== accountId || request.operationId !== purchaseId
        || !['expired', 'cancelled', 'agreement_rejected'].includes(operation.status)
        || create.jobId !== operation.terms.protocol.jobId
        || from !== operation.terms.buyer.wallet || create.network !== operation.terms.network || !Number.isSafeInteger(nonce) || nonce <= 0
        || claim.logicalAddress !== create.logicalAddress
        || claim.agreementHash !== create.contentHash || protocol.planned?.anchorAddress !== create.logicalAddress
        || protocol.planned.plan?.agreementHash !== create.contentHash
        || (protocol.walletAnchor && (protocol.walletAnchor.logicalAddress !== create.logicalAddress
          || protocol.walletAnchor.receiptContentHash !== create.contentHash))) return null;
      return claim.requestHash;
    } catch { return null; }
  }
  function readAgreementDelivery(question) {
    const scope = ending.getStore();
    try {
      if (!scope?.active || question?.accountId !== accountId || question?.operationId !== scope.purchaseId) return {complete: false};
      const {owner, purchaseId: operationId, revision, state, ownWallet} = scope;
      const requestHash = ownWallet ? issuedRequest(owner, operationId, revision)
        : agreementRequestHash(JSON.parse(anchorSlot(journal, owner, operationId).originalRequest).params[0]);
      if (requestHash) return {complete: true, operationId, delivery: {requestHash, state}};
    } catch { /* No readable request. */ }
    return {complete: false};
  }
  // Only a refusal witnessed in this process can finish on the current step's own decision.
  const claimedEarlier = new Set(), refusedHere = new Set(), unprovenClosures = new Set();

  // A later journal read can also contain a closure this process has not checked yet.
  const checkedClosures = new Map(), untracedPayments = new Set();
  // Closed orders that no saved record can clear any more. This changes only what the refusal says.
  const finalHolds = new Set();
  // Dispatch can be known while the client still holds the plan. This check is for the answer only.
  const unsentRequests = new Map();
  const unsentRequest = id => heldStep(id) === ANCHOR_OPEN ? unsentRequests.get(id) : undefined;
  registerClosureCheck(lane, (id, slot) => id === undefined ? unprovenClosures.values().next().value
    : checkedClosures.has(id) && checkedClosures.get(id) === slot.originalRequestHash, () => untracedPayments.values().next().value, id => finalHolds.has(id));

  // The journal can claim before the client. A closed slot retains the hash of the approved storage program.
  function savedClaim(operation, slot) {
    const history = readers.history(operation.id), claims = history.filter(row => row.type === 'protocol_wallet_anchor_claimed');
    const protocol = operation.state.protocol, address = fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId);
    if (!slot || protocol.agreement || protocol.walletAnchorReceipt || !history.length || !history.every(({seq}, i) => seq === i + 1)
      || paymentTraced(operation, history, readers)) return null;
    const create = slot.closed ? null : JSON.parse(slot.originalRequest).params[0], claim = claims[0]?.data;
    const nonce = create ? create.transaction.content.nonce : claim?.nonce ?? protocol.anchorWrite?.expectedNonce;
    if (!Number.isSafeInteger(nonce) || nonce < 1 || (create && create.logicalAddress !== address)) return null;
    if (claims.length || protocol.walletAnchorClaimed || slot.writeState === 'issued') {
      if (claims.length !== 1 || protocol.walletAnchorClaimed !== true || claim?.logicalAddress !== address || claim.nonce !== nonce
        || claim.nativeAddress !== deriveStorageAddress(operation.terms.buyer.wallet, logicalToStorageProgramName(address), nonce)
        || !isText(claim.requestHash) || (create ? agreementRequestHash(create) : slot.clientRequestHash) !== claim.requestHash) return null;
    }
    return {address, nonce};
  }
  function matchesClaim(rows, operation, slot, claim) {
    const signed = rows.find(row => row.state === 'signed');
    if (!claim || signed?.kind !== 'create' || !isText(signed.passId) || !rows.every(row => row.passId === signed.passId)) return false;
    try {
      const held = rows.length === 2 && rows.some(row => row.state === 'signed-held');
      if (!held && !matchesWithheld(rows, signed.artifactHash)) return false;
      const bytes = Buffer.from(signed.bytes, 'base64');
      if (bytes.toString('base64') !== signed.bytes || sha256Hex(bytes) !== signed.artifactHash) return false;
      const {content} = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)), program = content.data[1];
      return content.from === operation.terms.buyer.wallet && content.nonce === claim.nonce && program.metadata.logicalAddress === claim.address
        && content.to === program.storageAddress && content.to === deriveStorageAddress(content.from, program.programName, content.nonce)
        && sha256Hex(canonicalize(program)) === slot.materialHashes.createPreimage;
    } catch { return false; }
  }
  /** Whether a signed artifact is the order record of a purchase that the journal has as closed and never sent, and no answer says otherwise. */
  function isClosedUnsent(owner, rows, except) {
    const orders = ordersIn(rows), isOf = (id, address) => {
      if (id === except) return false;
      const operation = readers.operation(id), slot = anchorSlot(journal, owner, id);
      return slot?.closed === true && slot.writeState === 'unsent' && !!operation && fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId) === address
        && (refusedHere.has(id) || matchesClaim(rows, operation, slot, savedClaim(operation, slot)));
    };
    return orders.length > 0 && consistentWithRefusal(rows) && orders.every(order => order && journal.liveView().reservations.some(({purchaseId}) => isOf(purchaseId, order.address)));
  }
  function otherWithheld(owner, view, rows, except) {
    return view.withheldOrders?.some(proof => proof.purchaseId !== except && proof.contested === false
      && proof.artifactHash === rows[0].artifactHash && matchesWithheld(rows, proof.artifactHash)
      && withheldOrder({...view, ...journal.approvalView(owner)}, proof.purchaseId, anchorSlot(journal, owner, proof.purchaseId)) === proof);
  }
  async function checkKey(operation, slot, restart) {
    const history = readers.history(operation.id);
    const order = unsignedOrder(operation, history, slot, keyCalls?.wallet);
    if (!order || paymentTraced(operation, history, readers)) return null;
    const called = await keyCalls.called(order.claim ?? {nativeAddress: order.proof.storageAddress}, restart);
    return called === null ? null : {...order, called};
  }
  /** Whether the whole wallet history has neither a signed or started order record of this purchase nor a call of the key for it. */
  const isUnsigned = (order, own, laneRows) => order?.called === false && own.length === 0
    && Object.values(Object.groupBy(laneRows, row => row.artifactHash)).every(rows => !mayBeOrder(rows, order.address));
  /** Read every wallet row under the lane lock. Only storage CREATEs have a durable key-call row before signing. */
  const readUnsigned = (owner, operation, slot, create, restart) => withSettlementHistory(settlementEvidence, owner, operation.id, 'anchor', async ({laneOwner, readChecked}) => {
    const records = ofStage(await readChecked(), 'anchor'), laneRows = ofStage(await walletRecords(), 'anchor');
    const order = await checkKey(operation, slot, restart);
    if (!order) throw incomplete(ANCHOR_OPEN);
    if (restart) {
      const claim = savedClaim(operation, slot), {from, type, to} = create.transaction.content, {proof} = order;
      if (!laneOwner || !claim || type !== 'storageProgram' || from !== proof.wallet || operation.accountId !== accountId
        || proof.walletJournalId !== journal.liveView().walletJournalId || proof.chainIdentity !== operation.terms.domain.chainIdentity
        || to !== proof.storageAddress || to !== deriveStorageAddress(from, logicalToStorageProgramName(claim.address), claim.nonce)
        || agreementRequestHash(create) !== order.clientRequestHash) return;
    }
    return isUnsigned(order, records, laneRows) ? order.proof : undefined;
  });
  /**
   * Whether the history shows no started request for a purchase's order record. The client files one under the pass that sends it, so next to
   * `records`, those of the purchase, all on the lane that name its address or `nonce` count, except the one of another purchase that
   * `isClosedUnsent` proves. Without that reader there is no proof.
   */
  async function isUnrequested(owner, operation, records, isDecided, nonce, artifactHash) {
    if (!walletRecords) return false;
    const own = ofStage(records, 'anchor'), named = new Set(own.map(({artifactHash}) => artifactHash));
    const laneRows = ofStage(await walletRecords(), 'anchor');
    const slot = anchorSlot(journal, owner, operation.id), view = journal.liveView();
    if (slot?.unsigned) return slot.closed && isUnsigned(await checkKey(operation, slot), own, laneRows);
    if (isDecided) {
      if (!slot.closed && keyCalls) {
        const order = await checkKey(operation, slot);
        if (!order) return false;
        if (!order.claim) return isUnsigned(order, own, laneRows) && order.proof;
      }
      const address = fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId);
      return Object.entries(Object.groupBy([...own, ...laneRows], row => row.artifactHash)).every(([hash, rows]) =>
        consistentWithRefusal(rows) || (!named.has(hash) && !mayBeOrder(rows, address, nonce)));
    }
    if (keyCalls && operation.state.protocol.walletAnchorClaimed !== true) return false;
    // An issued order's sealed proof already binds the checked request to the exact signed bytes.
    const claim = artifactHash ? ordersIn(laneRows.filter(row => row.artifactHash === artifactHash))[0] : savedClaim(operation, slot);
    if (!claim || claim.address !== fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId)) return false;
    // The operation reader may describe a subset of the lane. Count its rows only once.
    const groups = Object.values(Object.groupBy(laneRows, row => row.artifactHash))
      .filter(rows => named.has(rows[0].artifactHash) || mayBeOrder(rows, claim.address, claim.nonce))
      .filter(rows => named.has(rows[0].artifactHash) || (!isClosedUnsent(owner, rows, operation.id) && !otherWithheld(owner, view, rows, operation.id)));
    if (groups.length !== 1 || !own.every(row => groups[0].some(saved => isDeepStrictEqual(row, saved)))) return false;
    return artifactHash ? matchesWithheld(groups[0], artifactHash) : matchesClaim(groups[0], operation, slot, claim);
  }
  // The client saves confirm-withheld only when its final check refused before transport. Require the exact signed
  // order and the matching pass. A started request on its own or an unknown answer is inconclusive.
  async function withheld(owner, purchaseId, create, finish = false) {
    const view = journal.liveView(), slot = anchorSlot(journal, owner, purchaseId);
    if (!issuedSlot(view, purchaseId, slot, journal.approvalView(owner).approvals)) return false;
    return withSettlementHistory(settlementEvidence, owner, purchaseId, 'anchor', async ({laneOwner, readChecked}) => {
      if (!laneOwner) return false;
      const records = await readChecked(), all = await walletRecords(), operation = readers.operation(purchaseId);
      if (!orderClaim(view, purchaseId, operation, create)) return false;
      const {nonce, from} = create.transaction.content;
      const groups = Object.values(Object.groupBy(ofStage(all, 'anchor'), row => row.artifactHash))
        .filter(rows => mayBeOrder(rows, create.logicalAddress, nonce))
        .filter(rows => !isClosedUnsent(owner, rows))
        .filter(rows => !otherWithheld(owner, view, rows, purchaseId));
      if (groups.length !== 1) return false;
      const rows = groups[0], signed = rows.find(row => row.state === 'signed');
      if (signed?.kind !== 'create' || !matchesWithheld(rows, signed.artifactHash)
        || records.some(row => row.artifactHash !== signed.artifactHash)) return false;
      const {content} = JSON.parse(Buffer.from(signed.bytes, 'base64').toString('utf8'));
      if (content.from !== from || content.nonce !== nonce || content.data[1].metadata.logicalAddress !== create.logicalAddress
        || content.to !== create.transaction.content.to || !isDeepStrictEqual(content.data[1].data, create.transaction.content.data[1].data)) return false;
      if (finish) {
        if (!operationIsOver(operation) || stopped?.() !== false || !isDeepStrictEqual(records, await readChecked())) return false;
        await closeIssued(owner, purchaseId, view, slot, signed.artifactHash);
      }
      return true;
    });
  }
  // The approval, its slot and the outcome of both writes change together. Neither path settles a debit.
  function closeIssued(owner, purchaseId, view, slot, artifactHash) {
    return journal.updateUnderOwner(owner, doc => {
      if (doc.revision !== view.revision) throw refusal(STALE);
      const closedRevision = doc.revision + 1;
      if (artifactHash) {
        (doc.withheldOrders ??= []).push({purchaseId, originalRequestHash: slot.originalRequestHash, artifactHash, closedRevision, contested: false});
      } else {
        if (!isDeepStrictEqual(doc.useIntents[purchaseId]?.[ANCHOR_SLOT], slot) || doc.walletJournalId !== view.walletJournalId
          || doc.store?.identity !== view.store.identity || !isDeepStrictEqual(doc.reservations, view.reservations)
          || doc.entries[purchaseId] || !issuedRequest(owner, purchaseId, view.revision)) throw refusal(STALE);
        doc.entries[purchaseId] = {agreementAnchor: 'failed', payment: 'failed'};
      }
      Object.assign(doc, closeSlots({approvals: doc.approvals, useIntents: doc.useIntents}, {purchaseId, approval: 1, closedRevision}));
    });
  }
  const retired = (owner, purchaseId) => retiredOrder({...journal.liveView(), ...journal.approvalView(owner)}, purchaseId);
  // A retired order's number can be used again. Check every signed copy of a closed order that used it.
  async function reusedOrdersFit(owner, view, id) {
    const current = readers.operation(id), nonce = current.state.protocol.anchorWrite?.expectedNonce;
    if (!Number.isSafeInteger(nonce) || nonce < 1) return false;
    let orders;
    for (const {purchaseId, stage} of view.reservations) {
      if (stage !== 'anchor' || purchaseId === id || view.entries[purchaseId]?.agreementAnchor !== 'done') continue;
      const operation = readers.operation(purchaseId), protocol = operation?.state?.protocol;
      if (protocol?.anchorWrite?.expectedNonce !== nonce) continue;
      const slot = anchorSlot(journal, owner, purchaseId);
      if (!slot?.closed || slot.writeState !== 'issued') return false;
      const address = fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId);
      if (operation.id !== purchaseId || operation.accountId !== accountId || protocol.planned?.anchorAddress !== address
        || address === current.state.protocol.planned?.anchorAddress || !walletRecords) return false;
      orders ??= ordersIn(ofStage(await walletRecords(), 'anchor'));
      // The slot's CREATE hash covers the program, but not the signed transaction's destination.
      if (orders.some(order => !order)) return false;
      const copies = orders.filter(order => order.address === address);
      if (!copies.length || !copies.every(({content, artifactHash}) => artifactHash === copies[0].artifactHash
        && content.nonce === nonce && content.from === operation.terms.buyer.wallet && content.from === current.terms.buyer.wallet
        && isText(content.to) && content.to === content.data[1].storageAddress
        && sha256Hex(canonicalize(content.data[1])) === slot.materialHashes.createPreimage)) return false;
    }
    return true;
  }
  const refusalNote = (mark, revision, proof) => sha256Hex(canonicalize([mark, revision, proof]));
  async function noteRefusal(owner, purchaseId) {
    if (stopped?.() !== true || !completed || claimedEarlier.has(purchaseId) || !journal.isInOwnerCallback(owner) || journal.isLockLost()) return;
    const slot = anchorSlot(journal, owner, purchaseId), operation = readers.operation(purchaseId);
    if (slot?.writeState !== 'claimed' || slot.settledRefusal || operation?.id !== purchaseId || !agrees(purchaseId)) return;
    const mark = await journal.claimMark.check(), last = mark && JSON.parse(mark), {revision} = journal.liveView();
    if (last?.stage !== 'anchor' || last.purchaseId !== purchaseId || last.revision !== revision) return;
    const proof = await readUnsigned(owner, operation, slot, JSON.parse(slot.originalRequest).params[0], 'untaken');
    if (!proof || await journal.claimMark.check() !== mark) return;
    await journal.update(doc => {
      const current = doc.useIntents[purchaseId][ANCHOR_SLOT];
      if (journal.isLockLost() || !isDeepStrictEqual(current, slot)) throw incomplete(ANCHOR_OPEN);
      current.settledRefusal = refusalNote(mark, revision + 1, proof);
    }, {owner, expectedRevision: revision});
  }
  async function release(owner, purchaseId) {
    unsentRequests.delete(purchaseId);
    const mark = journal.claimMark && await journal.claimMark.check();
    const saved = () => purchaseRecords(journal.approvalView(owner), purchaseId).slots['1:anchor-create'], operation = readers.operation(purchaseId), request = {accountId, operationId: operation?.id};
    const save = change => journal.updateApprovals(owner, change, undefined, purchaseId);
    const issued = saved()?.writeState === 'issued';
    if (!issued && !['claimed', 'unsent'].includes(saved()?.writeState)) return false;
    if (saved().closed) {
      if (issued) return retired(owner, purchaseId);
      if (saved().writeState !== 'unsent' || operation?.id !== purchaseId) return false;
      return withSettlementHistory(settlementEvidence, owner, purchaseId, 'anchor', async ({readChecked}) =>
        isUnrequested(owner, operation, await readChecked(), refusedHere.has(purchaseId)));
    }
    if (!service || operation?.id !== purchaseId || operation.state?.protocol?.agreement || operation.state?.protocol?.walletAnchorReceipt
      || !agrees(purchaseId)) return false;
    const isClaimed = saved().writeState === 'claimed';
    const isDecided = refusedHere.has(purchaseId) || (!issued && completed && !claimedEarlier.has(purchaseId));
    const create = JSON.parse(saved().originalRequest).params[0], {nonce} = create.transaction.content;
    const proven = issued ? await withheld(owner, purchaseId, create).catch(error => {
      if (['anchor_write_invalid', 'anchor_write_unsaved'].includes(error?.code)) return false;
      throw error;
    })
      : await withSettlementHistory(settlementEvidence, owner, purchaseId, 'anchor', async ({readChecked}) =>
        isUnrequested(owner, operation, await readChecked(), isDecided, nonce));
    // A settled refusal substitutes only for an exited holder. Check the note against this revision and fresh proof.
    const last = mark && JSON.parse(mark), note = isClaimed && saved().settledRefusal;
    const restart = !proven && !issued && !isDecided && claimedEarlier.has(purchaseId) && last?.stage === 'anchor'
      && last.purchaseId === purchaseId && journal.isInOwnerCallback(owner) && !journal.isLockLost() && (keyCalls?.exited(purchaseId) || note)
      && await readUnsigned(owner, operation, saved(), create, note ? 'untaken' : true);
    const ownWallet = issued && !proven, revision = journal.liveView().revision;
    if (stopped?.() !== false || (ownWallet ? issuedRequest(owner, purchaseId, revision) !== agreementRequestHash(create) : !proven && !restart)) return false;
    if (restart && (await journal.claimMark.check() !== mark || journal.isLockLost()
      || !(keyCalls.exited(purchaseId) || note === refusalNote(mark, revision, restart)))) return false;
    // The save reads the journal again. From here on no signed bytes of this order record can be sent, whatever stops next.
    if (isClaimed) await save(section => endClaim(section, {purchaseId, slot: ANCHOR_SLOT, writeState: 'unsent'}));
    if (!issued) unsentRequests.set(purchaseId, saved().originalRequestHash);
    if (isDecided) refusedHere.add(purchaseId);
    // When the time is over, the client saves the expiry and then refuses the cancel. Its own refusal below decides.
    if (!operationIsOver(readers.operation(purchaseId))) await service.cancel(request).catch(error => { if (error?.code !== 'invalid_state') throw error; });
    // Only this wallet gets the request. Once it took it, the client proves the end from the wallet's own records and asks for that answer.
    // A request that the client has saved as never fetched keeps the answer it was saved with.
    const isTaken = ownWallet || (await keyCalls?.taken(create.transaction.content.to) === true
      && readers.history(purchaseId).findLast(({type}) => type === 'protocol_wallet_anchor_not_issued')?.data?.reason !== 'request-not-fetched');
    const scope = {owner, purchaseId, revision, ownWallet, state: isTaken ? 'own-wallet' : 'issued', active: true};
    let result;
    try {
      result = await ending.run(scope, () => service.retireUnsentAgreementPlan(request));
    } finally { scope.active = false; }
    if (!isDeepStrictEqual(result, {retired: true})) return false;
    if (ownWallet) {
      if (issuedRequest(owner, purchaseId, revision) !== agreementRequestHash(create)) return false;
      await closeIssued(owner, purchaseId, journal.liveView(), saved());
      return true;
    }
    const current = readers.operation(purchaseId);
    if (!['expired', 'cancelled', 'agreement_rejected'].includes(current?.status) || current.id !== purchaseId
      || current.state?.protocol?.agreement || current.state?.protocol?.walletAnchorReceipt || stopped?.() !== false) return false;
    if (issued) return withheld(owner, purchaseId, create, true);
    // Check the whole wallet again after the client retires the plan. Save the proof with the closure.
    const unsigned = (isDecided && keyCalls) || restart ? await readUnsigned(owner, current, saved(), create, restart) : undefined;
    if (!restart && (proven?.neverClaimed || unsigned?.neverClaimed) && !isDeepStrictEqual(proven, unsigned)) return false;
    if (restart && (!isDeepStrictEqual(restart, unsigned) || journal.isLockLost() || stopped?.() !== false)) return false;
    await closeApproval(owner, {purchaseId, approval: 1, unsigned});
    unsentRequests.delete(purchaseId);
    checkedClosures.set(purchaseId, saved().originalRequestHash);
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
    if (typeof claim?.agreementHash !== 'string' || !Array.isArray(signed.data) || !signed.data[1]?.metadata) return false;
    const {from, nonce, data: [, program]} = signed, address = fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId);
    // Two receipts of one order can differ in when and how each was read, but not in what they name.
    const named = ({transactionRef, contentHash, logicalAddress, nativeAddress, nonce}) => [transactionRef, contentHash, logicalAddress, nativeAddress, nonce];
    return isDeepStrictEqual(named(walletAnchorReceipt ?? receipt), named(receipt)) && receipt.observationDisposition === 'established' && from === operation.terms.buyer.wallet
      && /^[0-9a-f]{64}$/.test(claim.agreementHash) && Number.isSafeInteger(claim.nonce) && claim.nonce > 0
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
      return !own.some(({kind}) => kind === 'native') && !paymentTraced(operation, history, readers, journal, owner, own) && isSameOrder(operation, receipt, slot, history, await walletRecords());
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

  // Cover in-flight calls and checks that finish without updating the purchase.
  const deliveryAfter = new Map(), deliveryTriedAt = new Map();
  let deliveryTurn = 0;
  async function recheckPayments(owner, purchaseId) {
    startRound(owner, purchaseId === undefined);
    paymentOnlyOwner = purchaseId === null ? owner : undefined;
    if (purchaseId === null) return;
    try { await checkPayments(owner, purchaseId); }
    finally { if (purchaseId === undefined) paymentReads.finishOpening?.(owner); }
  }
  async function checkPayments(owner, purchaseId) {
    const {useIntents} = journal.approvalView(owner);
    const entries = journal.liveView()?.entries ?? {};
    const payments = purchaseId === undefined ? Object.keys(entries).filter(id => ['issued', 'done'].includes(entries[id].payment)) : [];
    const deliveries = [];
    for (const [id, after] of deliveryAfter) if (after <= clock.now()) deliveryAfter.delete(id);
    if (purchaseId === undefined) for (const id of deliveryTriedAt.keys()) if (!Object.hasOwn(entries, id)) deliveryTriedAt.delete(id);
    const ask = (id, operation, answerMs) => {
      // A delivery check continues the current seller or local suspension by its saved number.
      const {id: suspension, cause} = operation.state?.protocol?.sellerSuspension ?? {};
      const resume = HOST_STOPS.includes(cause) || (answerMs && cause === 'explicit_resume_required');
      return paymentReads.read(async () => {
        if (answerMs) {
          deliveryAfter.set(id, Infinity);
          if (purchaseId === undefined) deliveryTriedAt.set(id, ++deliveryTurn);
        }
        try {
          return await service.protocolRecheck({operationId: id, get token() { return tokenOf(id); }, ...(resume && {resumeSuspensionId: suspension})});
        } finally {
          if (answerMs) {
            deliveryAfter.set(id, clock.now() + DELIVERY_ANSWER_MS);
            const saved = readers.operation(id)?.state?.protocol?.sellerSuspension;
            if (saved?.id && HOST_STOPS.includes(saved.cause)) deliveryAfter.delete(id);
          }
        }
      }, owner, answerMs);
    };
    for (const id of purchaseId === undefined ? new Set([...Object.keys(useIntents), ...payments]) : [purchaseId]) {
      if (paymentReads.canRead && !paymentReads.canRead(owner)) return;
      if (stopped && stopped() !== false) return;
      try {
        const operation = readers.operation(id);
        if (operation?.status === 'settled_verified') deliveries.push(id);
        else if (operation?.status === 'superseded' && entries[id]?.payment === 'issued'
          && readers.history(id).at(-1)?.type !== 'native_supersession_resolved') await ask(id, operation);
        else if (useIntents[id]?.['2:payment']?.writeState === 'issued' && PAYMENT_OUT.includes(operation?.status)) await ask(id, operation);
      } catch { /* The next opening or repeat reads the saved payment again. */ }
    }
    // Check the purchase that waited longest first, using saved update time and then this instance's turn order.
    const checkedAt = id => {
      try { return lastUpdateOf(readers.operation(id)); } catch { return Infinity; }
    };
    if (deliveries.length > 1) {
      const order = new Map(deliveries.map(id => [id, [checkedAt(id), deliveryTriedAt.get(id) ?? 0]]));
      const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
      deliveries.sort((a, b) => cmp(order.get(a)[0], order.get(b)[0]) || cmp(order.get(a)[1], order.get(b)[1]));
    }
    for (const id of deliveries) {
      if (paymentReads.canRead && !paymentReads.canRead(owner)) return;
      if (stopped && stopped() !== false) return;
      try {
        const operation = readers.operation(id);
        if (!deliveryAfter.has(id) && deliveryDue(operation, () => readers.history(id), clock.now()) && !readers.linkEnded?.(id)) await ask(id, operation, DELIVERY_ANSWER_MS);
      } catch { /* The payment stays verified while the delivery is outstanding. */ }
    }
  }

  /** Decides about one stage with its wallet history open. Answers the step that keeps it open, or null. Unless `matched` it only looks. */
  async function decide(owner, purchaseId, stage, matched, readChecked, {pending, remaining}) {
    const records = await readChecked(), view = journal.liveView(), historySeq = settlementEvidence.currentHistorySeq();
    if (stage === 'anchor' && retired(owner, purchaseId)) {
      if (matched && await reusedOrdersFit(owner, view, purchaseId)) return null;
      unprovenClosures.add(purchaseId);
      return ANCHOR_OPEN;
    }
    if (stage === 'anchor' && view.withheldOrders) {
      const proof = withheldOrder({...view, ...journal.approvalView(owner)}, purchaseId, anchorSlot(journal, owner, purchaseId));
      if (proof) {
        if (!matched || proof.contested !== false) return ANCHOR_OPEN;
        const rows = (await walletRecords()).filter(row => row.artifactHash === proof.artifactHash), current = readers.operation(purchaseId);
        if (operationIsOver(current) && !current.state?.protocol?.agreement && !current.state?.protocol?.walletAnchorReceipt
          && matchesWithheld(rows, proof.artifactHash)
          && await isUnrequested(owner, current, records, false, undefined, proof.artifactHash)) return null;
        await journal.updateUnderOwner(owner, doc => {
          if (doc.revision !== view.revision) throw refusal(STALE);
          doc.withheldOrders.find(row => isDeepStrictEqual(row, proof)).contested = true;
        });
        return ANCHOR_OPEN;
      }
    }
    const claim = stage === 'anchor' && unsentClaim(journal, owner, purchaseId), operation = readers.operation(purchaseId);
    // Closing a claim frees the wallet and keeps both amounts on their original day.
    if (claim) {
      if (!matched || !claim.closed || claim.writeState !== 'unsent') return ANCHOR_OPEN;
      if (await isUnrequested(owner, operation, records, refusedHere.has(purchaseId))) return null;
      // The wallet history was read whole. A closed slot gains no proof later, so only an order that it shows as withheld can still be freed.
      const saved = !claim.unsigned && walletRecords ? Object.values(Object.groupBy(ofStage(await walletRecords(), 'anchor'), row => row.artifactHash)) : [];
      if (!refusedHere.has(purchaseId) && !saved.some(rows => matchesClaim(rows, operation, claim, savedClaim(operation, claim)))) finalHolds.add(purchaseId);
      return ANCHOR_OPEN;
    }
    const binding = bindingOf(view, purchaseId, stage), record = ledger.keyedAll().find(row => own(purchaseId)(row) && row.stage === stage);
    const issued = writeState(view, purchaseId, stage) === 'issued';
    // The recorded order's own check must be resolved before a passive answer can settle its reservation.
    if (stage === 'anchor' && recheckReason(operation, readers.history(purchaseId))) return ANCHOR_OPEN;
    const history = stage === 'payment' && readers.history(purchaseId);
    if (stage === 'payment' && !binding && writeState(view, purchaseId, stage) === 'approved'
      && operation.state?.protocol?.agreement?.anchorReceipt && !history.some(row => row.type === 'payment_handoff')
      && (ofStage(records, stage).length || (walletRecords && possiblePayment(operation, await walletRecords())))) {
      untracedPayments.add(purchaseId);
      return PAYMENT_OPEN;
    }
    if (stage === 'payment' && !history.length && (issued || binding)) return PAYMENT_OPEN;
    const traced = history && paymentTraced(operation, history, readers, journal, owner, records);
    if (traced && (operation.status === 'cancelled' || (!issued && writeState(view, purchaseId, stage) !== 'done'))) return PAYMENT_OPEN;
    const sent = issued || traced || mayBeSent(records, stage) || (history && paymentIssued(operation, history))
      || mayBeUnrecorded(journal, owner, operation, purchaseId, stage, records);
    const step = !sent ? null : stage === 'payment' ? PAYMENT_OPEN : ANCHOR_OPEN;
    // Only its own repeat finishes the release of an unsent Start, whether or not the ledger released the stage. Its open rows are left alone here.
    const unsent = view.settlementIntents.some(row => own(purchaseId)(row) && row.stage === stage && row.state === 'open' && row.settlementId.startsWith(UNSENT));
    // Cancellation cleanup can finish a bounded order lookup. A stop still rules out settlement for this read.
    const stoppedBeforeRead = stopped && stopped() !== false;
    if (stoppedBeforeRead && (stage !== 'anchor' || operation.status !== 'cancelled')) return step;
    if (!matched || unsent || !record || binding?.operationId !== operation.id || (!sent && operation.status !== 'cancelled')) return step;
    if (step === ANCHOR_OPEN && !recordedOrder(operation, binding, readers.history(purchaseId), journal, owner)) return step;
    let answer = null, outcome, failed = false;
    const passive = sent && (stage === 'anchor' || operation.status !== 'superseded');
    if (passive) {
      if (pending) {
        pending.push({purchaseId, stage, turn: fullTurns.get(purchaseId)?.[stage] ?? 0, updated: lastUpdateOf(operation)});
        return step;
      }
      try {
        answer = await paymentReads.read(budget => {
          if (budget?.full) fullTurns.set(purchaseId, {...fullTurns.get(purchaseId), [stage]: ++passiveTurn});
          return readers.passiveVerification(purchaseId, stage, budget);
        }, owner, 0, owner === paymentOnlyOwner, {remaining});
      } catch { failed = true; }
    }
    const latest = await readChecked();
    if (!journal.isLive(owner)) throw refusal(OWNER_REQUIRED);
    if (!isDeepStrictEqual(latest, records)) return EXHAUSTED;
    if (failed || stoppedBeforeRead || (stopped && stopped() !== false)) return step;
    if (passive && paymentReads.current && (!paymentReads.current(owner) || journal.liveView().revision !== view.revision)) return step;
    try {
      outcome = sent ? parts.supersededPayment(binding) ?? settlementEvidence.acceptPassiveResult(answer, binding)
        : settlementEvidence.acceptRevocation(binding, {records: latest});
    } catch (error) {
      if (error.code !== REJECTED && error.code !== UNPROVEN) throw error;
      if (stage === 'payment' && operation.state?.protocol?.nativePaymentLaneIssued === true) return PAYMENT_OPEN;
      return step;
    }
    // The first settlement fixes the ID, also when the client's history has grown since.
    const settlementId = record.settlements.at(-1)?.id ?? view.settlementIntents.findLast(row => row.key === record.key && row.state === 'open')?.settlementId
      ?? `${purchaseId}:${stage}:${historySeq}:${outcome.kind}`;
    let settled;
    try {
      const checkClose = history && needsWalletProof(operation, history) ? readChecked : undefined;
      if (journal.claimMark) await journal.claimMark.check();
      settled = await lane.settleStage(owner, {purchaseId, stage, settlementId, outcome, historySeq, expectedRevision: outcome.bindingClosedRevision ?? view.revision}, checkClose);
    } catch (error) {
      // Leave the journal’s reserved space for a payment that may be out. Other stages keep their charge until a later run.
      if ((sent && stage === 'payment') || error.code !== FULL) throw error;
      return step;
    }
    if (!settled.released) return step;
    if (issued && stage === 'anchor' && outcome.kind === 'executed') await journal.releaseIssuedAnchor(owner, {purchaseId, expectedRevision: journal.liveView().revision,
      isProven: () => settlementEvidence.isVerifiedEvidence(outcome, binding)});
    if (issued && stage === 'payment') await journal.releaseIssuedPayment(owner, {purchaseId, to: outcome.kind === 'failed-unused' ? 'failed' : 'done', expectedRevision: journal.liveView().revision,
      isProven: () => settlementEvidence.isVerifiedEvidence(outcome, binding)});
    return null;
  }
  async function readBack(owner, purchaseId, stage, debits, matched = true, schedule = {}) {
    const view = journal.liveView(), issued = writeState(view, purchaseId, stage) === 'issued';
    // A settlement that the ledger holds and the journal has not marked done yet is finished below.
    const open = view.settlementIntents.some(row => own(purchaseId)(row) && row.stage === stage && row.state === 'open');
    if (!issued && !open && debits.some(row => own(purchaseId)(row) && row.stage === stage && row.released)) return null;
    // Without the client's purchase nobody can say whether its anchor was sent.
    if (!readers.operation(purchaseId)) return stage === 'anchor' ? ANCHOR_OPEN : issued ? PAYMENT_OPEN : null;
    for (let attempt = 0; attempt < SETTLEMENT_RETRY_LIMIT; attempt++) {
      try {
        return await withSettlementHistory(settlementEvidence, owner, purchaseId, stage, ({readChecked}) => decide(owner, purchaseId, stage, matched, readChecked, schedule));
      } catch (error) {
        if (error.code === STALE) continue;
        if (error.code !== WITHHELD && error.code !== 'wallet_close_unproven') throw error;
        // The ledger's own verdict has the same code as the lane's about one purchase, and throws again here.
        ledger.keyedAll();
        return UNMATCHED;
      }
    }
    return EXHAUSTED;
  }
  const closeApproval = (owner, {purchaseId, approval, unsigned}) => journal.updateApprovals(owner, section => closeSlots(section, {purchaseId, approval, unsigned, closedRevision: journal.liveView().revision + 1}), undefined, purchaseId);
  /** The client's status for a settled payment. Then no approval of the purchase is needed any more. */
  const settledStatus = purchaseId => {
    const {entries, settlementIntents} = journal.liveView(), status = readers.operation(purchaseId)?.status;
    if (entries[purchaseId]?.payment === 'done' && status === 'settled_verified') return status;
    if (entries[purchaseId]?.payment === 'failed' && status === 'superseded' && settlementIntents.some(row => own(purchaseId)(row)
      && row.stage === 'payment' && row.state === 'done' && row.release && row.settlementId.endsWith(':failed-unused'))) return status;
  };
  function completedWalletEnd(owner, operation, history, debits) {
    const {id} = operation, view = journal.liveView();
    const debit = debits.find(row => own(id)(row) && row.stage === 'payment');
    if (!debit?.released || debit.settlements.length !== 1 || bindingOf(view, id, 'payment')?.operationId !== id) return false;
    const [event] = debit.settlements;
    const intents = view.settlementIntents.filter(row => own(id)(row) && row.stage === 'payment' && row.state !== 'closed-refused');
    const [intent] = intents;
    return intents.length === 1 && intent.key === debit.key && intent.historySeq === history.length
      && event.released && event.id === intent.settlementId && Object.values(event.retained).every(value => value === 0n)
      && walletEndShown(operation, history, {...view, ...journal.approvalView(owner)}, key => journal.archivedApproval(owner, key));
  }
  async function readPayment(owner, purchaseId, debits, matched, pending) {
    const current = readers.operation(purchaseId);
    const history = current?.status === 'cancelled' && readers.history(purchaseId);
    if (history && needsWalletProof(current, history) && !recordedWithdrawal(current, history)) {
      try {
        if (!matched) return UNMATCHED;
        if (!completedWalletEnd(owner, current, history, debits) || !agrees(purchaseId)) {
          await readers.walletEnding.verify({owner, journal, ledger, id: purchaseId});
          if (writeState(journal.liveView(), purchaseId, 'payment') === 'approved') {
            await journal.updateUnderOwner(owner, doc => { doc.entries[purchaseId].payment = 'failed'; });
          }
          await closeOpenApprovals({guard: {closeBinding: closeApproval}, journal}, owner, {purchaseId, reason: 'cancelled'});
        }
      } catch { return UNMATCHED; }
    }
    return readBack(owner, purchaseId, 'payment', debits, matched, {pending});
  }
  // Only a matched read enters the queue. Keep its hold unless a fresh check under its own
  // wallet history proves the settlement. Neither the queue nor a timeout carries evidence.
  const fullTurns = new Map();
  let passiveTurn = 0;
  async function readPending(owner, debits, pending, payments, withheld) {
    if (!pending) return;
    const anchors = new Map();
    for (const [id, payment] of payments) if (payment !== UNMATCHED) {
      anchors.set(id, await readBack(owner, id, 'anchor', debits, !withheld?.has(id), {pending}));
    }
    // Run the least recently served match last, so a stall cannot prevent the shorter reads.
    pending.sort((a, b) => a.turn - b.turn || (a.updated === b.updated ? 0 : a.updated - b.updated));
    if (pending.length > 1) {
      let selected = 0;
      // On a fresh opening no full turns are remembered. Rotate competing orders by minute
      // so restarting after a stalled minute need not give the same order every full turn.
      if (!fullTurns.size && pending[0].stage === 'anchor') {
        const orders = pending.filter(item => item.stage === 'anchor');
        const minute = Math.floor(clock.now() / 60_000);
        selected = pending.indexOf(orders[minute % orders.length]);
      }
      pending.push(...pending.splice(selected, 1));
    }
    for (const [index, {purchaseId, stage}] of pending.entries()) {
      if (!paymentReads.canRead(owner)) break;
      if (payments.get(purchaseId) === UNMATCHED) continue;
      const results = stage === 'payment' ? payments : anchors;
      results.set(purchaseId, await readBack(owner, purchaseId, stage, debits, true, {remaining: pending.length - index}));
    }
    return anchors;
  }
  /** `missing` is the step of a payment or a settlement that has no decisive answer yet. */
  async function readPurchase(owner, purchaseId, debits, matched, payment, paymentOnly = false, anchors) {
    if (payment === UNMATCHED) return {unmatched: true};
    let anchor = paymentOnly ? holds.get(purchaseId)?.anchor
      : anchors ? anchors.get(purchaseId) : await readBack(owner, purchaseId, 'anchor', debits, matched);
    // The first run is before the approval guard of the wallet is made. A close that fails changes no outcome, and the next run repeats it.
    const reason = matched !== false && settledStatus(purchaseId);
    const order = !paymentOnly && reason === 'settled_verified' && anchor === ANCHOR_OPEN
      && readers.operation(purchaseId)?.state?.protocol?.agreement && anchorSlot(journal, owner, purchaseId);
    const closed = reason && await closeOpenApprovals({guard: {closeBinding: closeApproval}, journal}, owner, {purchaseId, reason});
    // recordedOrder deferred the passive read while the first approval was open. The order still needs its own proof.
    if (closed && order?.writeState === 'issued' && !order.closed) anchor = await readBack(owner, purchaseId, 'anchor', debits, matched);
    const steps = [payment, anchor];
    if (!paymentOnly && closed && reason === 'settled_verified' && steps.every(step => !step) && !isArchivedEntry(journal.liveView(), purchaseId)) {
      try {
        // An older run may have filed only the approvals while delivery was pending.
        const operation = readers.operation(purchaseId);
        if (!journal.approvalView(owner).approvals[purchaseId] && !operationIsOver(operation)) return {};
        await journal.archiveApprovals(owner, id => {
          const released = lane.releasedStages()(id, false, true);
          return STAGES.every(stage => released?.includes(stage));
        }, undefined, purchaseId, operation);
      } catch (error) {
        // An unavailable archive leaves the closed approvals in place for the next run.
        if (!error.code?.startsWith('approval_archive_')) throw error;
      }
    }
    return {missing: steps.find(step => step === PAYMENT_OPEN || step === EXHAUSTED), anchor: steps.find(step => step === ANCHOR_OPEN), unmatched: steps.includes(UNMATCHED)};
  }

  async function fullRun(owner) {
    if (served) throw refusal(SCOPE_REQUIRED);
    completed = false;
    begin(owner);
    const checkClose = async (id, interruptedSeq) => {
      try {
        const operation = readers.operation(id), history = readers.history(id);
        if (!operation || operation.status !== 'cancelled' || !history.length) return false;
        const wallet = needsWalletProof(operation, history);
        if (interruptedSeq !== undefined && (!wallet || history.length !== interruptedSeq)) return false;
        if (wallet) await readers.walletEnding.verify({owner, journal, ledger, id});
        return true;
      } catch { return false; }
    };
    const {unmatched} = await lane.reconcileAtOpen(owner, checkClose), debits = ledger.keyedAll(), {entries, reservations, settlementIntents} = journal.liveView();
    const withheld = new Set(unmatched.map(({purchaseId}) => purchaseId)), next = new Map();
    for (const id of Object.keys(journal.approvalView(owner).useIntents)) if (unsentClaim(journal, owner, id)) claimedEarlier.add(id);
    unprovenClosures.clear();
    checkedClosures.clear();
    finalHolds.clear();
    unsentRequests.clear();
    untracedPayments.clear();
    const issued = Object.keys(entries).filter(id => STAGES.some(stage => writeState({entries}, id, stage) === 'issued'));
    const purchases = new Set([...[...debits, ...reservations, ...settlementIntents].map(({purchaseId}) => purchaseId), ...issued]);
    for (const purchaseId of purchases) if (!withheld.has(purchaseId) && isOrphan(purchaseId, debits)) {
      orphan = true;
      throw refusal(WITHHELD);
    }
    const payments = new Map(), pending = paymentReads.canRead && [];
    for (const purchaseId of purchases) {
      // The lane matched both event IDs and the store still proves completion. No release or readback remains.
      if (!withheld.has(purchaseId) && isArchivedEntry({entries}, purchaseId)) continue;
      // What a release cannot prove or finish is held below.
      if (!withheld.has(purchaseId)) await release(owner, purchaseId).catch(() => {});
      if (!withheld.has(purchaseId)) await completeOrder(owner, purchaseId).catch(() => {});
      // A withheld purchase is looked at too: after its repair, what may have been sent before this start must still hold it.
      payments.set(purchaseId, await readPayment(owner, purchaseId, debits, !withheld.has(purchaseId), pending));
    }
    for (const key of fullTurns.keys()) if (!purchases.has(key)) fullTurns.delete(key);
    const anchors = await readPending(owner, debits, pending, payments, withheld);
    for (const [purchaseId, payment] of payments) {
      const found = await readPurchase(owner, purchaseId, debits, !withheld.has(purchaseId), payment, false, anchors), blocked = withheld.has(purchaseId) || found.unmatched ? UNMATCHED : undefined;
      const slot = unsentClaim(journal, owner, purchaseId);
      if (slot?.closed) {
        if (blocked || found.anchor || found.missing) unprovenClosures.add(purchaseId);
        else checkedClosures.set(purchaseId, slot.originalRequestHash);
      }
      if (blocked ?? found.missing ?? found.anchor) next.set(purchaseId, {blocked, payment: found.missing, anchor: found.anchor});
    }
    holds = next;
    orphan = false;
    completed = true;
  }
  async function scopedRun(owner, purchaseId) {
    if (!completed) throw incomplete(INCOMPLETE);
    let blocked = INCOMPLETE;
    const hold = more => {
      holds.set(purchaseId, {...holds.get(purchaseId), blocked, ...more});
      if (checkedClosures.has(purchaseId) && heldStep(purchaseId)) unprovenClosures.add(purchaseId);
    };
    try {
      const debits = begin(owner);
      if (isOrphan(purchaseId, debits) && agrees(purchaseId)) {
        blocked = ORPHAN;
        throw refusal(WITHHELD);
      }
      // A repeat asks once, under the same lock as the opening check. An open order stays with its original step.
      const slot = journal.approvalView(owner).useIntents[purchaseId]?.[ANCHOR_SLOT];
      const paymentOnly = paymentOnlyOwner === owner;
      const ending = !paymentOnly && ['issued', 'claimed', 'unsent'].includes(slot?.writeState) && !slot.closed && operationIsOver(readers.operation(purchaseId));
      const closed = ending && heldStep(purchaseId) !== UNMATCHED && await release(owner, purchaseId).catch(() => false);
      const pending = !paymentOnly && paymentReads.canRead && [];
      const payments = new Map([[purchaseId, await readPayment(owner, purchaseId, debits, true, pending)]]);
      const anchors = await readPending(owner, debits, pending, payments);
      const {missing, unmatched, anchor} = await readPurchase(owner, purchaseId, debits, true, payments.get(purchaseId), paymentOnly, anchors);
      blocked = unmatched || !agrees(purchaseId) ? UNMATCHED : undefined;
      // Only a saved close or an executed settlement can lift an earlier order hold.
      const recorded = journal.liveView().settlementIntents.some(row => own(purchaseId)(row) && row.stage === 'anchor'
        && row.state === 'done' && row.release && row.settlementId.endsWith(':executed'));
      const unbound = missing === PAYMENT_OPEN && readers.operation(purchaseId)?.status === 'cancelled'
        && !bindingOf(journal.liveView(), purchaseId, 'payment');
      hold(blocked ? {} : {...((!missing || unbound) && {payment: missing}), ...(((ending || checkedClosures.has(purchaseId)) && anchor) || closed || recorded || retired(owner, purchaseId) ? {anchor} : {})});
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
    if (step || unprovenClosures.size) throw incomplete(step ?? ANCHOR_OPEN);
    if (named) served = true;
  }
  const endWallet = (owner, id, guard) => readers.walletEnding.end({owner, journal, ledger, id}, guard);
  return Object.freeze({run, requireReconciled, heldStep, unsentRequest, endWallet, noteRefusal, release, completeOrder, readAgreementDelivery, recheckPayments});
}
