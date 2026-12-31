// The payment step of an approved purchase: receipt and budget checks, Approval 2, one-time payment handoff and binding,
// exact-content payment preview and decision, single-claim wallet send and SDK report/readback. A yes covers the shown payment at any later
// block height: only the height may differ when a fresh permit is taken for it. Anything else that changed opens a new page or refuses.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, OFFLINE_AGREEMENT_MODE, OperationError, PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs, purchaseApprovalChallengeText } from '@kynesyslabs/dacs-client';
import { osToDem } from '../dist/amount.js';
import { isClaimRefusal } from './claim-mark.mjs';
import { STDIO_PURCHASE_ACTIVATION } from './activation.mjs';
import { approvalBinding, closeOpenApprovals, operationIsOver, paidContentMatches, previewBehind, repeatsPreview } from './approval-records.mjs';
import { isArchivedEntry, withMoved } from './journal.mjs';
import { CLOCK_HELD_TEXT, endingOf, expiredPaymentText, FEE_CHANGED_OPEN_TEXT, FEE_CHANGED_TEXT, hasPaymentBinding, HEIGHT_REFUSED_OPEN_TEXT, HEIGHT_REFUSED_TEXT, HELD_HANDOFF_TEXT, isRecheckStage, KEPT, KEPT_AMOUNT_TEXT, orderOnHold, plainRefusal, recheckReason, recordedOrderHeldView, recordedOrderView, sayOrderHold, sayPaymentRetry, SHORT_WINDOW, UNCONFIRMED, UNSIGNED_PAYMENT_TEXT } from './outcomes.mjs';
import { assertShownText, feeCeilingLine, PAYMENT_FEES_ROSE_TEXT, paymentWriteCard, purchaseLabels, renewedApprovalCard, wholeTextRows } from './page.mjs';
import { isPurchaseId } from './purchase-id.mjs';
import { deliveryDue, deliveryPending } from './delivery-readback.mjs';
import { canReadIssuance, mayCancelRecorded, recordedEnd, recordedGuard, recordedTermsChange, readPaymentNetworkFeeOs } from './purchase-store.mjs';
import { checkedUnissued, needsWalletProof, walletEndShown } from './wallet-ending.mjs';
import { isSellerAnswer, markPaymentHold } from './seller-output.mjs';

/** How many pages may show a changed payment, and how many tries one yes has: the first and the four fresh previews the journal has room for. */
const PAY_WRITE = Object.freeze({ approval: 2, kind: 'payment' }), PAY_SLOT = '2:payment', PROOF_SLOT = '2:approval-proof', MAX_PAYMENT_PAGES = 3, MAX_PERMIT_TRIES = 5;
/** Refusals that say something about this program or another purchase, so they are no view of the continued one. */
const PASSED_ON = ['journal_locked', 'purchase_wallet_blocked', 'purchase_journal_active_holder_invalid'];
/** With this refusal the client says that the approved payment can never be handed out, although it leaves the purchase approved. */
const NEVER_AGAIN = ['payment_terms_cancelled'];
const shortWindow = answer => answer?.code === SHORT_WINDOW || answer?.refused === SHORT_WINDOW;
const unknownWindow = { code: 'buyer_operation_refused' };
/** The client's own refusals when it reads the recorded order or the seller's commitment again and cannot confirm it. */
const isUnconfirmed = error => !isSellerAnswer(error) && UNCONFIRMED.includes(error?.code);
const PROVEN_ENDINGS = ['cancelled', 'expired', 'terms_changed', 'agreement_rejected'], STILL_CAN_LAND = ['superseded', 'payment_failed'];
const MAY_BE_OUT = [...STILL_CAN_LAND, 'payment_uncertain', 'broadcast_reported'], FIVE_MINUTES = 300_000, SIGN_MARGIN_MS = 60_000;
/** PAYMENT_START_MIN_LEFT_MS in @kynesyslabs/dacs-client 0.1.0-alpha.4, protocol-purchases.mjs:206, is internal. */
const PAYMENT_START_MIN_LEFT_MS = 7 * 60_000;

const refuse = (code, message = code, details) => { throw new OperationError(code, message, details && Object.freeze(details)); };
const demand = (condition, code, message, details) => { if (!condition) refuse(code, message, details); };
const isAmount = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const isHex128 = value => typeof value === 'string' && /^[0-9a-fA-F]{128}$/.test(value);
const isTxHash = value => typeof value === 'string' && /^(?:0x)?[0-9a-fA-F]{64}$/.test(value.trim());
export const PAY_REASON_CODES = Object.freeze([
  'approval_binding_invalid', 'approval_binding_missing', 'approval_card_invalid', 'approval_declined', 'approval_expired',
  'approval_intent_invalid', 'approval_material_invalid', 'approval_prompt_mismatch', 'approval_step_active',
  'approval_write_issued', 'approval_write_spent', 'approval_write_unclaimed', 'bad_signature', 'funded_purchase_unavailable',
  'paid_approval_height', 'paid_approval_mismatch', 'paid_approval_stale', 'payment_terms_cancelled', 'purchase_authority_refused',
  'purchase_budget_cap_exceeded', 'purchase_charge_cap', 'purchase_composition_invalid', 'purchase_journal_commit_uncertain',
  'purchase_journal_conflict', 'purchase_journal_write_refused', 'purchase_lane_owner_required', 'purchase_payee_not_allowed',
  'purchase_reconciliation_incomplete', 'purchase_reservation_day_changed', 'purchase_reservation_invalid',
  'purchase_reservation_unbound', 'rpc_unavailable', 'seller_delegation_expired', 'seller_delegation_expiring', 'seller_receipt_reservation_insufficient', 'terms_changed', 'unavailable',
  'wallet_fenced', 'wallet_lane_mismatch', 'wallet_unavailable', 'writes_stopped',
]);
const PAY_REASONS = new Set(PAY_REASON_CODES);
const codeOf = error => {
  if (isSellerAnswer(error)) return 'buyer_operation_refused';
  const code = error?.code;
  return PAY_REASONS.has(code) ? code : 'buyer_operation_refused';
};
const historyLength = (readers, id) => { try { const h = readers.history(id); return Array.isArray(h) ? h.length : null; } catch { return null; } };
const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const m of Object.values(value)) deepFreeze(m); }
  return value;
};
const withCause = (view, cause, message) => Object.freeze({ ...view, outcome: Object.freeze({ ...view.outcome, cause }), ...(message !== undefined ? { message } : {}) });
class ShortCircuit { constructor(view) { this.view = view; } }

function agreementDeadlineMs(operation) {
  const p = operation?.state?.protocol;
  const d = p?.agreement ? p.agreement.artifact?.terms?.deadline : p?.planned?.draft?.terms?.deadline;
  return Number.isSafeInteger(d) && d > 0 ? d : NaN;
}

function payPreflight({ operation, deadlineAt, now }, repairingMove = false) {
  const expiresAt = operation?.state?.protocol?.sessionDelegation?.payload?.expiresAt;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || (!repairingMove && now >= expiresAt)) refuse('seller_delegation_expired');
  const termsDeadline = agreementDeadlineMs(operation);
  if (!Number.isSafeInteger(termsDeadline) || (!repairingMove && now >= termsDeadline)) refuse('approval_expired');
  if (repairingMove) return;
  return { deadlineAt: Math.min(deadlineAt, expiresAt, termsDeadline) };
}

function readPaymentLimit(operation) {
  const limitOs = paymentFeeCeilingOs(operation, PAID_WRITE_FEE_CEILING_OS);
  demand(isAmount(limitOs) && BigInt(limitOs) <= BigInt(PAID_WRITE_FEE_CEILING_OS),
    'purchase_composition_invalid', 'paymentFeeCeilingOs is missing, malformed or above the installed ceiling', { field: 'paymentFeeCeilingOs' });
  return limitOs;
}

function payQuestionCard(operation, limitOs, signBy) {
  try {
    const { id, terms: { seller: { claim: seller, payee }, listing: { listingId, version }, price: { amount } }, termsHash } = operation;
    const createHash = operation.state?.protocol?.agreement?.anchorReceipt?.transactionRef?.value;
    const facts = [
      ['Approval', 'Pay'], ['Purchase', id], ['Seller', seller], ['Listing', `${listingId} v${version}`], ['Payee', payee],
      ['Price', `${amount} DEM`], ['Order record tx', createHash], ['Network', purchaseLabels(operation).network],
      ['Signing deadline', `Sign before ${new Date(signBy).toISOString()}. Later approvals cannot be used.`],
      ['Limit for the whole purchase', feeCeilingLine(PAID_WRITE_FEE_CEILING_OS)], ['Fee limit for this write', `Fee limit for this write: ${osToDem(BigInt(limitOs))} DEM`],
    ];
    wholeTextRows('Terms hash', termsHash);
    return Object.freeze({ headline: `PAY ${amount} DEM → ${payee}`, rows: facts.flatMap(([label, value]) => wholeTextRows(label, value).slice(0, -1)), digest: termsHash });
  } catch (error) {
    throw error instanceof OperationError && error.code === 'approval_card_invalid' ? error : new OperationError('approval_card_invalid', 'approval_card_invalid');
  }
}

function parseChallenge(raw) {
  demand(typeof raw?.challengeId === 'string' && raw.challengeId.length > 0, 'purchase_composition_invalid', 'challengeId is missing or empty', { field: 'challengeId' });
  const origin = typeof raw.message === 'string' ? /^origin:\s*(.+)$/m.exec(raw.message)?.[1] : undefined;
  const challenge = { challengeId: raw.challengeId, origin, purpose: 'approve-purchase', address: raw.address, binding: raw.binding, nonce: raw.nonce, issuedAt: raw.issuedAt, expiresAt: raw.expiresAt };
  let rebuilt;
  try { rebuilt = purchaseApprovalChallengeText(challenge); } catch { refuse('approval_prompt_mismatch'); }
  demand(rebuilt === raw.message, 'approval_prompt_mismatch');
  return { challenge, message: raw.message, challengeId: raw.challengeId };
}

// Cleanup requires an empty read. Pay can also see its own finalized order still listed by the wallet.
export async function noUnreadCreate({ protocol, operation, payingFor }) {
  if (protocol?.supportsMode?.(OFFLINE_AGREEMENT_MODE) !== true) return false;
  const issued = await protocol.readIssued(operation);
  if (issued === null) return true;
  if (!payingFor || operation.id !== payingFor || issued?.status !== 'readback-only' || issued.noResend !== true
    || !Array.isArray(issued.records) || issued.records.length !== 1) return false;
  const [record] = issued.records, { agreement, sellerReceipt } = operation.state.protocol;
  const receipt = agreement?.anchorReceipt, hash = receipt?.transactionRef?.value, signed = agreement?.signedProjection;
  const wallet = operation.terms?.buyer?.wallet, jobId = operation.terms?.protocol?.jobId, orderHash = agreement?.hash;
  return receipt?.state === 'finalized' && receipt.observationDisposition === 'established' && isTxHash(hash)
    && [wallet, jobId, orderHash].every(value => typeof value === 'string' && value.trim().length > 0)
    && signed?.hash === hash && signed.content?.from === wallet
    && signed.content.data?.[1]?.data?.jobId === jobId
    && receipt.contentHash === orderHash && sellerReceipt?.agreementHash === orderHash
    && record?.hash === hash && (record.operationId === undefined || record.operationId === payingFor)
    && (record.purchaseId === undefined || record.purchaseId === payingFor);
}

/** What a person reads when a given approval cannot be used any more, because nothing proves its age after a restart. */
export const APPROVAL_TIME_HELD_TEXT = "This purchase is held because the program was restarted and can't prove that your approval is still inside its five minutes. This call paid nothing. "
  + (canReadIssuance ? 'This call could not end the purchase. Try again with its purchase ID after the saved approval or purchase expires.' : 'This version cannot end the purchase yet.');
/** What a person reads when this process has asked for the payment, the answer can't be used any more, and the purchase could not be ended. */
export const APPROVAL_ASKED_HELD_TEXT = 'This purchase is held. You were already asked to approve its payment, and that question is never asked again. This call paid nothing. '
  + 'This call could not confirm that the purchase ended. Try again later.';

/** When an approval begins and ends by its saved times, as `[from, until]`. Both are NaN when one of them is missing, in another form or out of order. */
function approvalSpan(record, operation) {
  const { challenge, expiresAt } = JSON.parse(record.binding), sessionEnd = operation.state.protocol.sessionDelegation?.payload?.expiresAt;
  const [issued, end] = [challenge?.issuedAt, challenge?.expiresAt].map(text => { const ms = Date.parse(text); return Number.isSafeInteger(ms) && new Date(ms).toISOString() === text ? ms : NaN; });
  const isWhole = [issued, end, expiresAt, sessionEnd].every(Number.isSafeInteger) && issued < end;
  return isWhole ? [issued, Math.min(end, issued + FIVE_MINUTES, expiresAt, sessionEnd)] : [NaN, NaN];
}
/** Until when a payment may still be signed: a minute before the first of the approval, the seller's session, the seller's code and the begin ends. NaN without one of them. */
const signingDeadline = (operation, until) => {
  const { sessionCommandCapability: code, sessionBegin: begin } = operation.state.protocol;
  return Math.min(until, code?.expiresAt, begin?.scope?.expiresAt) - SIGN_MARGIN_MS;
};
const signUntil = (record, operation) => signingDeadline(operation, approvalSpan(record, operation)[1]);
/** Whether an approval is over by the clock. False also when its saved times say nothing or it begins after the clock. */
const isApprovalOver = (record, operation, now) => { const [from, until] = approvalSpan(record, operation); return from <= now && now >= until; };
const timeToEnd = ({ operation, records }, now) => now >= Date.parse(operation.expiresAt)
  || (records[2] && isApprovalOver(records[2], operation, now));
/**
 * Whether the saved Approval 2 of a purchase that was asked for in this process can still pay: it is open, inside the time to sign, and what it
 * opens next was not used yet. That is the signature of its proof, after the client took that one the handoff of the payment, and after the
 * handoff the claim of the payment that was saved.
 */
function isApprovalKept({ operation, records, slots }, now, guard) {
  const record = records[2], paid = slots['2:payment'];
  const isNextOpen = operation.status === 'payment_handoff' ? paid?.writeState === 'approved'
    : !paid && (operation.status === 'approved' || (operation.status === 'awaiting_approval' && !slots[PROOF_SLOT]));
  if (!record || record.closed || !isNextOpen) return false;
  const until = signUntil(record, operation);
  return approvalSpan(record, operation)[0] <= now && now < until && guard.paymentTimeOpen(operation.id, until);
}

/** The purchase ID of an input that is exactly `{purchaseId}`. */
function resumedId(input) {
  demand(input !== null && typeof input === 'object' && Reflect.ownKeys(input).length === 1 && Object.hasOwn(input, 'purchaseId'), 'purchase_id_invalid');
  const { purchaseId } = input;
  demand(isPurchaseId(purchaseId), 'purchase_id_invalid');
  return purchaseId;
}

/** Create the Pay driver over the adapter's injected ports. `resuming` holds what only `resume` needs. */
export function createPayDriver({
  runStepFrame, resumeStartStage, mapPurchaseView, service, readback = service, protocol, readers, savedPurchases,
  lane, guard, gates, journal, page, clock, outcomeOf, countsToday, resuming,
}) {
  void outcomeOf;
  const { reconciliation, isCreator, isPaying, requireRunning, isStopped, whilePaying } = resuming;
  // A changed-list decision ends use of the earlier yes even while cancellation evidence is pending.
  const asked = new Map(), renewed = new Map();
  async function withOrders(id, until, request) {
    if (typeof service.acknowledgePaidOrders !== 'function') return request(false);
    try { return await page.withOrders(id, until, request); } catch (error) {
      if (['approval_declined', 'approval_expired'].includes(error?.code) && !isSellerAnswer(error)) asked.set(id, error.code);
      throw error;
    }
  }
  const requireOwner = owner => { demand(journal.isLive(owner), 'purchase_lane_owner_required'); };
  const paySlot = (owner, purchaseId) => journal.approvalView(owner).useIntents[purchaseId]?.['2:payment'];
  function heldClaim(view, checkOnly = false) {
    if (view.status !== 'payment_handoff' || view.outcome.class !== 'unknown') return view;
    const advice = checkOnly
      ? 'The payment outcome is unknown. Call dacs_buy with this purchaseId alone to check the saved result. Do not pay again.'
      : 'It is unknown whether the payment was claimed. Do not pay again. ' + (canReadIssuance
        ? 'After the approval or purchase expires, call dacs_buy with this purchaseId alone to check whether the purchase can end.'
        : 'Use dacs_purchase_status with this purchaseId to check the saved result. This client cannot confirm cancellation.');
    const message = countsToday(view.purchaseId) ? `${advice} ${KEPT_AMOUNT_TEXT}` : advice;
    markPaymentHold(view.outcome, message, `${advice} ${KEPT}`);
    return Object.freeze({ ...view, message });
  }
  /** Whether the guard took this claim back on its proof that nothing was signed. Without the proof, or if anything fails here, the claim stays. */
  const claimWithdrawn = (owner, claim) => guard.withdrawPreparedWrite(owner, claim).then(saved => saved ?? {}, () => null);
  const requireLive = (owner, purchaseId, deadlineAt, isStopped) => {
    requireOwner(owner);
    if (isStopped?.()) refuse('writes_stopped');
    if (!(clock.now() < deadlineAt)) refuse('approval_expired');
    const op = readers.operation(purchaseId);
    demand(op?.id === purchaseId, 'buyer_operation_refused');
    payPreflight({ operation: op, deadlineAt, now: clock.now() });
    return op;
  };

  async function checkPayBudget(owner, purchaseId, operation) {
    const { reservations = [] } = journal.liveView();
    const active = stage => reservations.filter(r => r.key === JSON.stringify([purchaseId, stage]) && ['open', 'linked'].includes(r.state));
    const payRows = active('payment'), anchorRows = active('anchor');
    demand(payRows.length === 1 && anchorRows.length === 1, 'purchase_reservation_invalid');
    const feeCeiling = payRows[0].parts?.networkFeeOs, storageOs = anchorRows[0].parts?.storageFeeOs;
    demand(isAmount(feeCeiling) && isAmount(storageOs), 'purchase_reservation_invalid');
    await lane.checkBudget(operation.terms, feeCeiling, BigInt(storageOs), purchaseId, { owner, termsHash: operation.termsHash });
  }

  async function markPaymentFailed(owner, purchaseId) {
    requireOwner(owner);
    await journal.updateUnderOwner(owner, doc => { if (doc.entries[purchaseId]?.payment === 'approved') doc.entries[purchaseId].payment = 'failed'; });
  }

  async function cancelAndReread(purchaseId, operationId, markHistory) {
    const before = readers.operation(purchaseId), mark = markHistory();
    let cancelRes, cancelErr;
    if (!PROVEN_ENDINGS.includes(before.status)) {
      try { cancelRes = await service.cancel({ accountId: before.accountId, operationId }); } catch (error) { cancelErr = error; }
    }
    if (shortWindow(cancelErr) || shortWindow(cancelRes)) cancelErr = unknownWindow;
    return { after: readers.operation(purchaseId), mark, cancelRes, cancelErr };
  }

  async function endBeforeHandoff(owner, purchaseId, operationId, reason, markHistory, { closeOnProof = false } = {}) {
    if (canReadIssuance) return (await endRecorded(owner, purchaseId, reason)).view;
    requireOwner(owner);
    if (!closeOnProof && journal.approvalView(owner).approvals[purchaseId]?.[2]) await guard.closeBinding(owner, { purchaseId, approval: 2, reason });
    requireOwner(owner);
    const { after, mark, cancelRes, cancelErr } = await cancelAndReread(purchaseId, operationId, markHistory);
    if (closeOnProof && isStopped()) return mapPurchaseView(after, { isHeldBack: true });
    if (STILL_CAN_LAND.includes(after.status)) return mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr });
    if (PROVEN_ENDINGS.includes(after.status)) {
      await markPaymentFailed(owner, purchaseId);
      await closeOpenApprovals({ guard, journal }, owner, { purchaseId, reason });
      renewed.delete(purchaseId);
      const view = mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr ? undefined : cancelRes }), ending = endingOf(after, readers.history(purchaseId));
      return ending ? withCause(view, reason, countsToday(purchaseId) ? `${ending.text} ${KEPT_AMOUNT_TEXT}` : ending.text) : view;
    }
    return mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr ?? new OperationError(reason, reason) });
  }

  // The guard is issued after the plugin saves its claim. Only a proven withdrawal can
  // put that slot back in approved. A guard never permits another handoff.
  function withdrawnGuard({ operation, entry, slots, records, history }) {
    const slot = slots?.[PAY_SLOT];
    return operation.status === 'payment_handoff' && entry?.payment === 'approved' && slot?.writeState === 'approved'
      && typeof records?.[2]?.closed === 'boolean' && records[2].closed === slot.closed
      && history.at(-1)?.type === 'protocol_native_wallet_guard_issued' && recordedGuard(operation, history)
      && hasPaymentBinding(journal.liveView(), operation.id);
  }

  // The passive guard reader checks this handoff and the retained CREATE. Only the
  // client's cancellation under the payer lock can prove that the payment cannot run.
  async function endWithdrawn(owner, saved, reason, markHistory, justWithdrawn, message) {
    const { operation, history } = saved, { id, terms, state } = operation;
    const held = () => {
      const view = mapPurchaseView(readers.operation(id), { isHeldBack: isStopped() });
      return { view: justWithdrawn ? withCause(view, reason, UNSIGNED_PAYMENT_TEXT) : view };
    };
    const step = reconciliation.heldStep(id), paymentHeld = step === 'payment-readback-unavailable';
    const current = () => !isStopped() && (paymentHeld || [null, 'anchor-readback-unavailable'].includes(step))
      && reconciliation.heldStep(id) === step && isDeepStrictEqual(saved, savedState(owner, id));
    if (!current()) return held();
    const key = JSON.stringify([terms.network, terms.domain.chainIdentity, terms.buyer.wallet]);
    let record;
    try { ({ record } = await service.nativePaymentLaneRead({ operationId: id, token: readers.token(id), key })); }
    catch { return held(); }
    // An opening read may have held this issued guard. Only the client's locked
    // proof that this exact request was closed before signing can resolve that hold.
    const refusal = record?.refusal;
    if (paymentHeld && (refusal?.code !== 'payment_refused_before_signature' || refusal.operationId !== id
      || refusal.requestHash !== state.protocol.nativePaymentRequestHash)) return held();
    const receipt = state.protocol.agreement.anchorReceipt;
    if (record?.readback !== true || record.retained?.stage !== 'broadcast-accepted' || record.retained.hash !== receipt.transactionRef.value
      || record.retained.nonce !== Number(receipt.nonce) || !current()) return held();
    // Save the withdrawn slot closed first. A restart can then distinguish this
    // cancellation from an older copy of the journal that still had an open approval.
    if (!saved.records[2].closed) await guard.closeBinding(owner, { purchaseId: id, approval: 2, reason });
    const closed = savedState(owner, id);
    if (isStopped() || !withdrawnGuard(closed) || !closed.records[2].closed || !isDeepStrictEqual(operation, closed.operation)
      || !isDeepStrictEqual(history, closed.history) || reconciliation.heldStep(id) !== step) return held();
    const { after, mark, cancelErr } = await cancelAndReread(id, id, markHistory);
    // The local binding is closed. Only describe a failed cancellation as still open if the same withdrawn guard remains.
    if (cancelErr && ['paid_approval_stale', 'paid_approval_height'].includes(reason) && !isStopped()
      && step === reconciliation.heldStep(id) && isDeepStrictEqual(closed, savedState(owner, id))) {
      return { view: withCause(mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr }), reason, message(false)) };
    }
    const events = readers.history(id), end = events.at(-1), handoff = history.findLast(row => row.type === 'payment_handoff');
    if (isStopped() || after.status !== 'cancelled' || after.termsHash !== operation.termsHash || after.accountId !== operation.accountId
      || after.state.protocol.nativePaymentRequestHash !== state.protocol.nativePaymentRequestHash
      || events.length !== history.length + (checkedUnissued(events) ? 2 : 1) || !isDeepStrictEqual(events.slice(0, history.length), history)
      || end.type !== 'cancelled' || end.data.txHash || end.data.hashNamed || end.data.nonceFence !== handoff?.data.nonceFence
      || !Number.isSafeInteger(end.data.nonceFence) || reconciliation.heldStep(id) === 'unmatched-reservation') return held();
    await markPaymentFailed(owner, id);
    await closeOpenApprovals({ guard, journal }, owner, { purchaseId: id, reason });
    renewed.delete(id);
    return { confirmedCancellation: true, view: withCause(mapPurchaseView(after, { historyMark: mark }), reason, message(true)) };
  }

  async function boundDecisionRefused(owner, purchaseId, operationId, reason, markHistory, { threeHeights = false, threeFees = true, justWithdrawn = false } = {}) {
    requireOwner(owner);
    if (canReadIssuance) {
      // A replacement preview ends the previous decision even while the client is checking cancellation.
      const before = savedState(owner, purchaseId), previous = asked.get(purchaseId);
      const message = confirmed => reason === 'paid_approval_stale' && threeFees ? (confirmed ? FEE_CHANGED_TEXT : FEE_CHANGED_OPEN_TEXT)
        : reason === 'paid_approval_height' && threeHeights ? (confirmed ? HEIGHT_REFUSED_TEXT : HEIGHT_REFUSED_OPEN_TEXT)
        : reason === 'purchase_charge_cap' ? PAYMENT_FEES_ROSE_TEXT : UNSIGNED_PAYMENT_TEXT;
      if (withdrawnGuard(before)) return endWithdrawn(owner, before, reason, markHistory, justWithdrawn, message);
      if (!before.isOut && asked.has(purchaseId)) asked.set(purchaseId, reason);
      const result = await endRecorded(owner, purchaseId, reason);
      const saved = savedState(owner, purchaseId);
      if (saved.isOut && !before.isOut && asked.has(purchaseId)) asked.set(purchaseId, previous);
      if (saved.isOut || result.view.message === HELD_HANDOFF_TEXT || ['writes_stopped', 'purchase_held_unmatched'].includes(result.view.outcome.code)) return result;
      const text = reason === 'approval_expired'
        ? (result.confirmedCancellation ? expiredPaymentText(result.view.message, result.view.outcome.code) : expiredPaymentText(UNSIGNED_PAYMENT_TEXT))
        : message(result.confirmedCancellation);
      return { ...result, view: withCause(result.view, reason, text) };
    }
    if (paySlot(owner, purchaseId)?.writeState === 'issued') return { view: mapPurchaseView(readers.operation(purchaseId)) };
    const [staleMsg, openMsg] = reason === 'paid_approval_stale' ? (threeFees ? [FEE_CHANGED_TEXT, FEE_CHANGED_OPEN_TEXT] : [UNSIGNED_PAYMENT_TEXT, UNSIGNED_PAYMENT_TEXT])
      : reason === 'paid_approval_height' ? (threeHeights ? [HEIGHT_REFUSED_TEXT, HEIGHT_REFUSED_OPEN_TEXT] : [UNSIGNED_PAYMENT_TEXT, UNSIGNED_PAYMENT_TEXT]) : [];
    const capMsg = reason === 'purchase_charge_cap' ? PAYMENT_FEES_ROSE_TEXT : undefined;
    // No claim stands here, so nothing was signed, also when the purchase itself could not be ended.
    // A purchase whose records do not match and a settled one keep their own answer.
    const ended = (view, text, ending) => {
      if (view.outcome.code === 'purchase_held_unmatched' || view.status === 'settled_verified') return view;
      const message = text ?? view.message ?? UNSIGNED_PAYMENT_TEXT;
      return withCause(view, reason, reason === 'approval_expired' ? expiredPaymentText(message, ending) : message);
    };
    try { await guard.closeBinding(owner, { purchaseId, approval: 2, reason }); } catch (closeErr) {
      return { view: ended(mapPurchaseView(readers.operation(purchaseId), { historyMark: markHistory(), clientResult: closeErr }), openMsg ?? capMsg) };
    }
    requireOwner(owner);
    const { after, mark, cancelRes, cancelErr } = await cancelAndReread(purchaseId, operationId, markHistory);
    if (STILL_CAN_LAND.includes(after.status)) return { view: mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr }) };
    if (after.status === 'cancelled' || after.status === 'expired') {
      await markPaymentFailed(owner, purchaseId);
      await closeOpenApprovals({ guard, journal }, owner, { purchaseId, reason });
      renewed.delete(purchaseId);
      const view = mapPurchaseView(after, { historyMark: mark });
      return { confirmedCancellation: true, view: ended(view, view.message === HELD_HANDOFF_TEXT ? undefined : capMsg ?? staleMsg, view.outcome.code) };
    }
    const clientResult = cancelErr ?? (cancelRes?.cancelled === false && after.status === 'payment_uncertain' ? new OperationError('payment_uncertain', 'payment_uncertain') : new OperationError(reason, reason));
    return { view: ended(mapPurchaseView(after, { historyMark: mark, clientResult }), openMsg) };
  }

  async function bindPaymentStage(owner, purchaseId, operationId) {
    const op = readers.operation(purchaseId), history = readers.history(purchaseId), from = op?.terms?.buyer?.wallet;
    const expectedNonce = Array.isArray(history) ? history.findLast(e => e?.type === 'payment_handoff')?.data?.expectedNonce : undefined;
    demand(typeof from === 'string' && from.length > 0 && Number.isSafeInteger(expectedNonce) && expectedNonce > 0, 'purchase_reservation_invalid');
    try { await lane.bindReservedWrite(owner, { purchaseId, operationId, stage: 'payment', reservedWriteId: `dem-transfer:${from}:${expectedNonce}` }); } catch (cause) {
      throw new OperationError('purchase_reservation_unbound', 'purchase_reservation_unbound', undefined, { cause });
    }
  }

  async function reportAndRecheck({ owner, purchaseId, operationId, token, sendAnswer, sendError, deadlineAt, isStopped, markHistory }) {
    const txHash = !sendError && sendAnswer?.success === true && isTxHash(sendAnswer?.data?.hash) ? sendAnswer.data.hash : null;
    const verifiedView = op => {
      if (op?.status !== 'settled_verified') return null;
      const recorded = op.state?.protocol?.payment?.txHash ?? op.state?.protocol?.settlement?.txHash;
      return txHash && recorded && recorded.replace(/^0x/i, '').toLowerCase() !== txHash.replace(/^0x/i, '').toLowerCase() ? null : mapPurchaseView(op);
    };
    const canCallActive = () => {
      if (!journal.isLive(owner) || isStopped?.() || clock.now() >= deadlineAt) return false;
      const op = readers.operation(purchaseId);
      if (!op || op.state?.protocol?.sellerSuspension) return false;
      try { payPreflight({ operation: op, deadlineAt, now: clock.now() }); gates.payee(op); return true; } catch { return false; }
    };
    const callSdk = async call => {
      const mark = markHistory();
      let res, err;
      try { res = await call(); } catch (error) { err = error; }
      const after = readers.operation(purchaseId);
      return verifiedView(after) ?? mapPurchaseView(after, { historyMark: mark, clientResult: shortWindow(err ?? res) ? unknownWindow : err ?? res });
    };
    let lastView = mapPurchaseView(readers.operation(purchaseId));
    if (!canCallActive()) return lastView;
    lastView = await callSdk(() => readback.reportWalletResult(txHash ? { operationId, token, txHash } : {
      operationId, token,
      walletError: sendError?.message ?? sendAnswer?.error?.message ?? 'wallet returned no payment hash',
      walletErrorCode: sendError?.code ?? sendAnswer?.error?.code,
    }));
    // A report that proved the payment has tried to ask the seller for the delivery already.
    if (readers.operation(purchaseId)?.status !== 'settled_verified' && canCallActive()) lastView = await callSdk(() => readback.protocolRecheck({ operationId, token }));
    return lastView;
  }

  async function pay({ purchaseId, operationId, priceOs, deadlineAt }) {
    demand(typeof protocol?.assertSellerReceiptReservation === 'function', 'buyer_operation_refused');
    const holdWindow = () => mapPurchaseView(readers.operation(purchaseId), { isHeldBack: isStopped(), clientResult: unknownWindow });
    // The receipt check is local. For a challenge or handoff, also require the refusal saved by this call.
    async function checkWindow(owner, refusal, mark, event) {
      if (!shortWindow(refusal)) throw refusal;
      const saved = savedState(owner, purchaseId), { operation, history, slots } = saved;
      if (!wholeHistory(history)) throw new ShortCircuit(holdWindow());
      const code = unconfirmedOrder(saved);
      if (code) throw new ShortCircuit(await holdRecheckedOrder(owner, saved, code));
      const handoff = event === 'handoff_refused';
      const local = handoff ? refusal.refused === SHORT_WINDOW && refusal.payload === null && refusal.operation?.id === purchaseId && operation.status === 'approved'
        : refusal instanceof OperationError && refusal.code === SHORT_WINDOW;
      const recorded = !event || (Number.isSafeInteger(mark) && history?.slice(mark).some(row => row.type === event && row.data?.reason === SHORT_WINDOW
        && (handoff || row.data.stage === 'pre-approval')));
      if (!local || !recorded || isSellerAnswer(refusal) || !saved.isAnchored || saved.isOut || slots[PAY_SLOT]
        || !['awaiting_approval', 'approved'].includes(operation.status) || history.some(row => row.type === 'payment_handoff') || isStopped()) {
        throw new ShortCircuit(holdWindow());
      }
      let view;
      try {
        view = await endBeforeHandoff(owner, purchaseId, operationId, 'approval_expired', () => historyLength(readers, purchaseId), { closeOnProof: true });
      } catch { view = holdWindow(); }
      throw new ShortCircuit(view);
    }
    let state = null, unclaimedError;
    try {
      return await runStepFrame({
        purchaseId, operationId, priceOs, stages: ['payment'], deadlineAt, approval: 2, preflight: payPreflight,
        async record({ owner, operation, rollover, verifyPrice, isStopped, whileAsking }) {
          const capped = payPreflight({ operation, deadlineAt, now: clock.now() }).deadlineAt, markLocal = () => historyLength(readers, purchaseId);
          requireLive(owner, purchaseId, capped, isStopped);
          const code = unconfirmedOrder(savedState(owner, purchaseId));
          if (code) throw new ShortCircuit(heldOrderView(operation, code));
          const networkFeeOs = await readPaymentNetworkFeeOs(service);
          let op = requireLive(owner, purchaseId, capped, isStopped);
          try { protocol.assertSellerReceiptReservation(op, networkFeeOs); } catch (error) { await checkWindow(owner, error); }
          const limitOs = readPaymentLimit(op);
          await checkPayBudget(owner, purchaseId, op);
          op = requireLive(owner, purchaseId, capped, isStopped);
          if (verifyPrice) await verifyPrice(op);
          requireLive(owner, purchaseId, capped, isStopped);
          await gates.freeFor(purchaseId, { paying: true });
          op = requireLive(owner, purchaseId, capped, isStopped);
          const payingFor = journal.liveView().entries[purchaseId]?.agreementAnchor === 'done' ? purchaseId : undefined;
          demand(await noUnreadCreate({ protocol, operation: op, payingFor }).catch(() => false), 'purchase_reconciliation_incomplete');
          op = requireLive(owner, purchaseId, capped, isStopped);
          // The question is never asked again. A later call uses the yes that was saved, under every check of this one.
          const isKept = asked.has(purchaseId);
          if (isKept) demand(!asked.get(purchaseId) && isApprovalKept(savedState(owner, purchaseId), clock.now(), guard), 'approval_write_spent');
          else {
            // The client needs seven minutes left for the challenge and handoff. The signing margin applies separately.
            const approvalEnd = Math.min(Date.parse(op.terms.approvalExpiresAt), Date.parse(op.expiresAt),
              op.state.protocol.sessionBegin?.scope?.expiresAt, op.state.protocol.sessionDelegation?.payload?.expiresAt);
            const signBy = Math.min(approvalEnd - PAYMENT_START_MIN_LEFT_MS, signingDeadline(op, Math.min(capped, clock.now() + FIVE_MINUTES)));
            if (!(clock.now() < signBy)) throw new ShortCircuit(await endBeforeHandoff(owner, purchaseId, operationId, 'approval_expired', markLocal));
            const card = payQuestionCard(op, limitOs, signBy);
            try { guard.startPaymentClock(owner, purchaseId); } catch (error) {
              if (error?.code !== 'unavailable') throw error;
              throw new ShortCircuit(mapPurchaseView(op, { historyMark: markLocal(), clientResult: { code: 'unavailable', message: CLOCK_HELD_TEXT } }));
            }
            asked.set(purchaseId, null);
            const runPage = () => page.showDecisionPage({ card, expiresAt: signBy });
            let answer, pageError;
            try { answer = await (whileAsking ? whileAsking(operationId, runPage) : runPage()); } catch (error) { pageError = error; }
            if (pageError || answer !== 'approved') {
              if (shortWindow(pageError)) throw pageError;
              if (isStopped?.() || pageError?.code === 'writes_stopped') refuse('writes_stopped');
              const reason = pageError ? codeOf(pageError) : (answer === 'declined' ? 'approval_declined' : answer === 'expired' ? 'approval_expired' : 'buyer_operation_refused');
              throw new ShortCircuit(await endBeforeHandoff(owner, purchaseId, operationId, reason, markLocal));
            }
            op = requireLive(owner, purchaseId, signBy, isStopped);
            demand(op.termsHash === card.digest, 'approval_prompt_mismatch');
          }
          if (rollover) await rollover({ owner });
          op = requireLive(owner, purchaseId, capped, isStopped);
          await checkPayBudget(owner, purchaseId, op);
          requireLive(owner, purchaseId, capped, isStopped);
          state = { limitOs, capped, isStopped, termsHash: op.termsHash };
          if (isKept) return { operation: readers.operation(purchaseId) };
          const issued = await withOrders(operationId, capped, async retry => {
            if (retry) demand(requireLive(owner, purchaseId, capped, isStopped).status === 'awaiting_approval', 'invalid_state');
            const mark = markLocal();
            try { return await service.issueApprovalChallenge({ operationId, token: readers.token(purchaseId), address: op.terms.buyer.wallet }); }
            catch (error) { await checkWindow(owner, error, mark, 'commitment_recheck_refused'); }
          });
          if (shortWindow(issued)) throw issued;
          const { challenge } = parseChallenge(issued);
          op = requireLive(owner, purchaseId, capped, isStopped);
          const firstRaw = journal.approvalView(owner).approvals[purchaseId]?.[1]?.binding;
          demand(typeof firstRaw === 'string', 'approval_binding_missing');
          const { buyer, seller, listingPin, jobId, address } = JSON.parse(firstRaw);
          if (journal.claimMark) await journal.claimMark.check();
          await guard.recordApproval2(owner, approvalBinding({
            approval: 2,
            binding: { purchaseId, operationId, buyer, seller, listingPin, jobId, address, expiresAt: capped, priceOs: op.terms.price.amountOs, payee: op.terms.seller.payee, feeCeilingOs: limitOs, challenge },
          }));
          return { operation: readers.operation(purchaseId) };
        },
        async work({ owner, wallet, token, markHistory }) {
          const { limitOs, isStopped } = state, record = journal.approvalView(owner).approvals[purchaseId][2], approved = JSON.parse(record.binding);
          // Until the signature this time holds, and after it only the time of the whole step.
          const signBy = signUntil(record, readers.operation(purchaseId));
          guard.limitPaymentTime(owner, purchaseId, signBy);
          const { challenge, address } = approved, challengeMessage = purchaseApprovalChallengeText(challenge), capped = Math.min(state.capped, approved.expiresAt);
          /** Sign the proof and give it to the client, which then hands out the payment. After an earlier step signed it, only the handoff is left. */
          let proof;
          const handOver = async retry => {
            if (retry) await checkPayBudget(owner, purchaseId, readers.operation(purchaseId));
            const current = requireLive(owner, purchaseId, signBy, isStopped);
            demand(current.termsHash === state.termsHash, 'approval_prompt_mismatch');
            if (current.status === 'approved') return service.prepareHandoff({ operationId, token });
            demand(current.status === 'awaiting_approval', 'invalid_state');
            if (retry) {
              demand(proof, 'invalid_state');
              return service.approve(proof);
            }
            await guard.expect(owner, { purchaseId, approval: 2, kind: 'approval-proof', operationId, walletRequest: { method: 'sign', address, message: challengeMessage }, material: { challengeFields: challenge } });
            const approval = requireLive(owner, purchaseId, signBy, isStopped);
            demand(approval.status === 'awaiting_approval' && clock.now() < Date.parse(approval.expiresAt), 'approval_expired');
            const signed = await wallet.request({ method: 'sign', params: [challengeMessage] });
            requireLive(owner, purchaseId, signBy, isStopped);
            demand(signed?.success === true && isHex128(signed?.data?.signature), 'bad_signature');
            requireLive(owner, purchaseId, signBy, isStopped);
            proof = { operationId, token, challengeId: challenge.challengeId, signature: '0x' + signed.data.signature };
            return service.approve(proof);
          };
          // A payment that an earlier step of this process saved and never claimed. The client hands it out only once, so it is read back here.
          const saved = paySlot(owner, purchaseId) ? await guard.retained({ purchaseId, ...PAY_WRITE }) : null;
          const pass1 = saved ? { payload: saved.originalRequest.params[0] } : await withOrders(operationId, signBy, retry => wallet.runStep(async () => {
            const mark = markHistory(), handoff = await handOver(retry);
            if (shortWindow(handoff)) await checkWindow(owner, handoff, mark, 'handoff_refused');
            if (handoff?.refused) return handoff;
            if (!handoff?.payload) refuse('buyer_operation_refused');
            await bindPaymentStage(owner, purchaseId, operationId);
            if (handoff.paymentFeeCeilingOs !== limitOs) return { refuseBound: 'purchase_composition_invalid' };
            return { payload: handoff.payload };
          }));
          if (isStopped?.()) refuse('writes_stopped');
          if (pass1.refused) refuse(pass1.refused);
          if (pass1.refuseBound) return boundDecisionRefused(owner, purchaseId, operationId, pass1.refuseBound, markHistory);

          const request = deepFreeze({ method: 'sendTransaction', params: [pass1.payload] });
          const chargedOs = await savedPurchases.getCharge(purchaseId, { owner });
          // `yes` is what the buyer last approved, `kept` the text of the saved preview.
          const prior = renewed.get(purchaseId);
          let permit, laneRes, yes = null, kept = null, tries = 0, changes = prior?.changes ?? 0, lastCard = prior?.lastCard ?? null, voidedYes = prior?.voided === true, isTaken = false;
          let heightChanges = prior?.heightChanges ?? 0, withdrawn = false, heightRefused = false;
          const cardOf = content => paymentWriteCard({ purchaseId, operationId, content, feeCeilingOs: limitOs, chargedOs });
          if (saved) {
            yes = { card: cardOf(saved.content), content: saved.content, termsHash: readers.operation(purchaseId).termsHash };
            kept = canonicalize(saved.content);
            // A renewed page whose exact card replaced the prior saved write keeps that approval when a post-commit check stopped the step.
            if (voidedYes && saved.writeState === 'approved' && !saved.claimTried && lastCard?.digest === yes.card.digest && prior.savedDigestBefore && prior.savedDigestBefore !== yes.card.digest) voidedYes = false;
          }
          /** Take a permit for the payment the buyer approved, and ask where needed. Resolves nothing, or the view when the payment ends here. */
          const takePermit = async () => { for (permit = null; !permit;) {
            try {
              const live = requireLive(owner, purchaseId, signBy, isStopped);
              if (yes && (operationIsOver(live) || paySlot(owner, purchaseId)?.writeState !== 'approved')) return mapPurchaseView(live);
              const preview = await wallet.preparePaidWrite(request, { feeCeilingOs: limitOs }), current = readers.operation(purchaseId), details = preview?.content?.content;
              demand(details?.amountOs === current.terms.price.amountOs && details?.to === current.terms.seller.payee, 'approval_material_invalid');
              // A node that is behind made this one. It costs a try, and nothing of it is shown or saved.
              const numbered = Object.hasOwn(details, 'referenceBlock');
              if (kept !== null && previewBehind(JSON.parse(kept).content, details)) { demand(tries++ < MAX_PERMIT_TRIES, 'approval_intent_invalid'); continue; }
              const isApproved = yes !== null && !voidedYes && current.termsHash === yes.termsHash && paidContentMatches(yes.content, preview.content);
              // A fresh permit for the approved fee shares the same try limit, including after a withdrawal.
              if (isApproved && (!numbered || withdrawn) && !heightRefused && tries >= MAX_PERMIT_TRIES) refuse('buyer_operation_refused');
              if (!isApproved || heightRefused || tries >= MAX_PERMIT_TRIES) {
                demand(!saved?.claimTried, 'approval_write_spent');
                if (yes && (!isApproved || heightRefused)) {
                  let sameWrite = false;
                  try { sameWrite = repeatsPreview('payment', yes.content, preview.content); } catch { sameWrite = false; }
                  demand(sameWrite, 'approval_write_spent');
                  if (heightRefused && isApproved) heightChanges++;
                  if (++changes >= MAX_PAYMENT_PAGES) {
                    if (isStopped?.()) refuse('writes_stopped');
                    return boundDecisionRefused(owner, purchaseId, operationId, heightRefused ? 'paid_approval_height' : 'paid_approval_stale', markHistory, { threeHeights: heightRefused && heightChanges >= MAX_PAYMENT_PAGES, threeFees: !heightRefused && heightChanges === 0 });
                  }
                }
                // A preview that needs no page differs from this one only in its height.
                const { buyer, network, domain } = current.terms;
                if (details.from !== buyer.wallet || details.network !== network || details.networkBinding?.chainIdentity !== domain.chainIdentity)
                  return boundDecisionRefused(owner, purchaseId, operationId, 'wallet_lane_mismatch', markHistory);
                const freshCard = cardOf(preview.content);
                // The height refusal is about the payment that this step claimed, so its page compares with that one.
                const previousCard = !heightRefused && lastCard && lastCard.digest !== freshCard.digest ? lastCard : yes?.card;
                const card = yes ? renewedApprovalCard(previousCard, freshCard, heightRefused ? { heightRefused: true } : undefined) : freshCard;
                if (yes) renewed.set(purchaseId, { changes, heightChanges, lastCard: card, savedDigestBefore: yes.card.digest, voided: true });
                const answer = await page.showDecisionPage({ card, expiresAt: Math.min(capped, signBy) });
                demand(answer === 'approved', answer === 'declined' ? 'approval_declined' : answer === 'expired' ? 'approval_expired' : 'buyer_operation_refused');
                assertShownText(card, canonicalize(preview.content));
                yes = { card, content: preview.content, termsHash: current.termsHash };
                voidedYes = false;
                tries = 0;
                heightRefused = false;
              }
              requireLive(owner, purchaseId, signBy, isStopped);
              const text = canonicalize(preview.content);
              // This step claims only what it has saved itself, so it saves a payment that it took over also when nothing changed.
              if (text !== kept || (saved && !isTaken) || withdrawn) {
                const material = { transactionSummary: { from: details.from, to: details.to, amountOs: details.amountOs, network: details.network, networkBinding: details.networkBinding }, feeCeilingOs: limitOs };
                const writeInput = { purchaseId, ...PAY_WRITE, operationId, content: preview.content, material, originalRequest: request };
                if (journal.claimMark) await journal.claimMark.check();
                await (kept === null ? guard.recordPreparedWrite(owner, writeInput) : guard.refreshPreparedWrite(owner, writeInput));
                kept = text;
                isTaken = true;
                withdrawn = false;
                if (renewed.has(purchaseId)) renewed.set(purchaseId, { changes, heightChanges, lastCard: yes.card, voided: false });
              }
              requireLive(owner, purchaseId, signBy, isStopped);
              tries++;
              try { permit = await wallet.authorizePaidWrite(preview.prepared, preview.content); } catch (authErr) {
                if (authErr?.code !== 'paid_approval_stale') throw authErr;
              }
            } catch (error) {
              if (shortWindow(error)) throw error;
              if (isStopped?.() || (!isSellerAnswer(error) && error?.code === 'writes_stopped')) refuse('writes_stopped');
              // Let the next step recheck a saved preview after a temporary refusal before the first claim.
              // An interrupted replacement page or save has already voided the previous yes.
              // Only a matching saved replacement can survive the next step's preview check.
              const interrupted = renewed.get(purchaseId)?.voided && (!error?.code || error.code === 'buyer_operation_refused');
              if (!claimDone && !saved?.claimTried && !isSellerAnswer(error) && (interrupted || ['rpc_unavailable', 'wallet_unavailable'].includes(error?.code))
                && paySlot(owner, purchaseId)?.writeState === 'approved') throw error;
              return boundDecisionRefused(owner, purchaseId, operationId, codeOf(error), markHistory, { justWithdrawn: withdrawn });
            }
          } };

          let sendAnswer, sendError, claimDone, preSendView, failure, claimFailed = false, unclaimed = null;
          const claimAndSend = () => wallet.runStep(async () => {
            const live = requireLive(owner, purchaseId, signBy, isStopped);
            if (live.status !== 'payment_handoff') { preSendView = mapPurchaseView(live); return; }
            try { await guard.claimPreparedWrite(owner, { purchaseId, ...PAY_WRITE, operationId }); claimDone = true; } catch (error) {
              if (shortWindow(error) || isClaimRefusal(error)) throw error;
              if (error?.code === 'purchase_journal_active_holder_invalid') { await gates.freeFor(purchaseId, { paying: true }); throw error; }
              if (['approval_write_issued', 'purchase_journal_commit_uncertain'].includes(error?.code) || paySlot(owner, purchaseId)?.writeState === 'issued') {
                claimDone = true; failure = error; claimFailed = true; preSendView = mapPurchaseView(readers.operation(purchaseId), { historyMark: markHistory(), clientResult: error }); return;
              }
              if (error?.code === 'purchase_wallet_blocked') throw error;
              if (isStopped?.() || error?.code === 'writes_stopped') refuse('writes_stopped');
              // Only a new step can use a proven unclaimed payment. An unresolved attempt stays held.
              const claimFailure = guard.paymentClaimFailure(purchaseId);
              if (claimFailure === 'unclaimed') { unclaimedError = error; throw error; }
              if (claimFailure === 'held') { preSendView = heldClaim(holdWindow(), live.state.protocol.nativePaymentLaneIssued === true); return; }
              // No claim stands, and the saved preview cannot be claimed again.
              unclaimed = codeOf(error); return;
            }
            const op = readers.operation(purchaseId), { terms: t } = op;
            const laneMark = markHistory();
            try {
              requireLive(owner, purchaseId, signBy, isStopped);
              // The client answers this once per purchase, so a further claim under the same lock uses the first answer.
              laneRes ??= await service.nativePaymentLane({ operationId, token, key: JSON.stringify([t.network, t.domain.chainIdentity, t.buyer.wallet]) });
              if (shortWindow(laneRes)) throw laneRes;
            } catch (error) { failure = error; preSendView = mapPurchaseView(readers.operation(purchaseId), { historyMark: laneMark, clientResult: error }); return; }
            const anchor = op.state?.protocol?.agreement?.anchorReceipt, rec = laneRes?.record;
            if (!(rec?.stage === 'broadcast-accepted' && rec.hash === anchor?.transactionRef?.value && Number.isSafeInteger(rec.nonce) && rec.nonce > 0 && String(rec.nonce) === String(anchor?.nonce))) {
              failure = new OperationError('wallet_fenced', 'wallet_fenced'); preSendView = mapPurchaseView(readers.operation(purchaseId), { historyMark: laneMark, clientResult: failure }); return;
            }
            const sendMark = markHistory();
            try {
              requireLive(owner, purchaseId, signBy, isStopped);
              if (guard.finalCheck({ phase: 'sign', ahead: true }) !== undefined) refuse('purchase_composition_invalid');
              // The journal owner excludes a concurrent ending through the wallet's own final key check.
              const current = readers.operation(purchaseId);
              if (current?.id !== purchaseId || current.status !== 'payment_handoff' || !(clock.now() < Date.parse(current.expiresAt))) refuse('approval_expired');
              sendAnswer = await wallet.request(request, { paidApproval: permit });
            } catch (error) {
              sendError = error;
              if (isStopped?.() || ['writes_stopped', 'approval_expired', 'seller_delegation_expired'].includes(error?.code)) {
                preSendView = mapPurchaseView(readers.operation(purchaseId), { historyMark: sendMark, clientResult: error }); return;
              }
            }
          });
          let priorRefusal;
          for (let isOpen = true; isOpen;) {
            const ended = await takePermit();
            if (ended) return ended;
            sendAnswer = sendError = preSendView = failure = null;
            claimDone = false;
            priorRefusal = guard.lastRefusal(purchaseId);
            try { await claimAndSend(); } catch (error) {
              // No wallet request was made. Only the guard can prove that the saved claim can be withdrawn.
              if (isClaimRefusal(error) && error.code === 'purchase_claim_mark_failed') {
                await claimWithdrawn(owner, { purchaseId, ...PAY_WRITE, operationId, refusal: error.code });
              }
              throw error;
            }
            if (unclaimed) return boundDecisionRefused(owner, purchaseId, operationId, unclaimed, markHistory);
            // The wallet pass is over here, so nothing of this request can reach the key any more.
            const refused = failure ?? sendError ?? (sendAnswer?.success === true ? null : sendAnswer?.error ?? {});
            const refusal = isSellerAnswer(refused) ? 'buyer_operation_refused' : codeOf(refused);
            if (shortWindow(refused) || shortWindow(sendAnswer)) return { view: holdWindow() };
            const withdrawal = claimDone && refused !== null && await claimWithdrawn(owner, { purchaseId, ...PAY_WRITE, operationId, refusal });
            isOpen = !!withdrawal;
            if (isOpen && (isUnconfirmed(failure) || (failure?.code === 'session_key_expired'
              && recheckReason(readers.operation(purchaseId), readers.history(purchaseId)) === failure.code))) throw failure;
            if (isOpen && (withdrawal.stepRetried || failure || !['paid_approval_mismatch', 'paid_approval_height'].includes(refusal))) {
              // Each noted refusal has its own identity, even when two observations have the same timestamp.
              const current = guard.lastRefusal(purchaseId);
              const fromGuard = (!failure || claimFailed) && current !== priorRefusal && current?.code === 'unavailable';
              const reason = refusal === 'unavailable' && !fromGuard ? 'buyer_operation_refused' : refusal;
              return boundDecisionRefused(owner, purchaseId, operationId, reason, markHistory, { justWithdrawn: true });
            }
            if (isOpen) {
              withdrawn = true;
              heightRefused = refusal === 'paid_approval_height';
            }
          }
          if (preSendView) return { paymentClaimed: claimDone, view: claimFailed ? heldClaim(preSendView, true) : preSendView };
          const view = await reportAndRecheck({ owner, purchaseId, operationId, token, sendAnswer, sendError, deadlineAt: capped, isStopped, markHistory });
          if (readers.operation(purchaseId)?.status === 'settled_verified') renewed.delete(purchaseId);
          const current = guard.lastRefusal(purchaseId);
          const clockRefused = sendAnswer?.error?.code === 'unavailable' && current !== priorRefusal && current?.code === 'unavailable';
          return { paymentClaimed: true, view: clockRefused && view.outcome.class === 'unknown' ? withCause(view, current.code) : view };
        },
      });
    } catch (error) {
      if (isClaimRefusal(error)) throw error;
      if (error instanceof ShortCircuit) return error.view;
      if (shortWindow(error)) return holdWindow();
      if (!asked.has(purchaseId) || (!isSellerAnswer(error) && PASSED_ON.includes(error?.code))) throw error;
      return refusedAfterYes(purchaseId, error, error === unclaimedError);
    }
  }
  /**
   * What follows a refusal once the payment was asked for, decided under the lock and only from what is saved. While the saved approval still
   * holds, the purchase stays open and the next call goes on with it. Otherwise it ends here. A stop, a payment that may be out, records
   * that do not match and a recorded order that the client cannot confirm change nothing.
   */
  async function refusedAfterYes(purchaseId, error, unclaimed) {
    const historyMark = historyLength(readers, purchaseId), show = extra => mapPurchaseView(readers.operation(purchaseId), { historyMark, clientResult: error, ...extra });
    let paymentBound;
    const limitView = (view, held = false) => error instanceof OperationError && error.code === 'open_paid_order' && !isSellerAnswer(error)
      && !held && !isStopped() && !['purchase_held_unmatched', 'writes_stopped', 'purchase_release_unproven'].includes(view.outcome.code)
      && !['settled_verified', 'cancelled', 'expired', 'terms_changed', 'agreement_rejected'].includes(view.status)
      ? Object.freeze({ ...view, message: plainRefusal(error.code) }) : view;
    try {
      return await journal.withLock(async owner => {
        try { paymentBound = hasPaymentBinding(journal.liveView(), purchaseId); } catch { /* unknown binding; fall back to unreadable in the lock or read after a lock error */ }
        const saved = savedState(owner, purchaseId), code = unconfirmedOrder(saved);
        if (code) return holdRecheckedOrder(owner, saved, code);
        const isHeld = isUnconfirmed(error) || isStopped() || (!isSellerAnswer(error) && error?.code === 'writes_stopped') || saved.isOut || saved.isFinished || reconciliation.heldStep(purchaseId) === 'unmatched-reservation';
        const bound = { paymentBound: paymentBound ?? null };
        // Cleanup can report an error after the client has saved the end. Reconciliation owns any remaining release.
        if (['cancelled', 'expired'].includes(saved.operation.status)) return show(bound);
        if (!unclaimed && !isStopped() && canReadIssuance && withdrawnGuard(saved)) return endAsked(owner, saved.operation, codeOf(error));
        if (isHeld) {
          const view = show(bound), { outcome } = view;
          if (saved.isOut && (saved.entry?.payment === 'issued' || (unclaimed && saved.operation.state.protocol.nativePaymentLaneIssued === true))) return heldClaim(view, true);
          return outcome.class === 'held' && outcome.code === 'writes_stopped' && !outcome.cause ? withCause(view, outcome.code) : view;
        }
        if (!asked.get(purchaseId) && (isSellerAnswer(error) || !NEVER_AGAIN.includes(error?.code)) && isApprovalKept(saved, clock.now(), guard)) {
          const view = limitView(show(bound));
          return view.outcome.class === 'unknown' && !isSellerAnswer(error) && (unclaimed || ['rpc_unavailable', 'wallet_unavailable'].includes(error?.code)) ? sayPaymentRetry(view) : view;
        }
        const view = await endAsked(owner, saved.operation, saved.operation.status === 'terms_changed' ? 'terms_changed' : codeOf(error));
        return limitView(view, savedState(owner, purchaseId).isOut);
      });
    } catch {
      if (paymentBound === undefined) {
        try { paymentBound = hasPaymentBinding(withMoved(await journal.read()), purchaseId) ?? null; } catch { paymentBound = null; }
      }
      return show({ paymentBound });
    }
  }
  /** End a purchase whose payment was asked for and never claimed. The client cancels it only on its own proof, also after the handoff. */
  async function endAsked(owner, { id, status }, reason) {
    const markHistory = () => historyLength(readers, id);
    if (status !== 'payment_handoff') return endBeforeHandoff(owner, id, id, reason, markHistory);
    const { view, confirmedCancellation } = await boundDecisionRefused(owner, id, id, reason, markHistory);
    // What this read cannot free stays reserved.
    if (confirmedCancellation) await reconciliation.run(owner, { purchaseId: id }).catch(() => {});
    return view;
  }
  function unconfirmedOrder({ operation, history, isAnchored, isOut, isFinished }) {
    return isAnchored && !isOut && !isFinished ? recheckReason(operation, history) : null;
  }

  async function holdRecheckedOrder(owner, { operation, records }, code) {
    if (!isStopped() && records[2]?.closed === false) {
      try { await guard.closeBinding(owner, { purchaseId: operation.id, approval: 2 }); } catch { /* The saved recheck itself holds the payment. */ }
    }
    return heldOrderView(operation, code);
  }

  const wholeHistory = history => history?.length && history.every((row, i) => row.seq === i + 1);

  async function finishWalletEnd(owner, id) {
    requireRunning();
    if (!needsWalletProof(readers.operation(id), readers.history(id))) throw orderOnHold(id);
    await reconciliation.run(owner, { purchaseId: id });
    const snapshot = withMoved(await journal.read());
    requireOwner(owner);
    if (reconciliation.heldStep(id) === 'unmatched-reservation' || !walletEndShown(readers.operation(id), readers.history(id), snapshot)) throw orderOnHold(id);
    renewed.delete(id);
    return true;
  }

  /** Under the payment lock, the client's saved transition decides the ending.
   * Approval of the challenge is distinct from a claim of the transfer. */
  async function endHeldOrder(owner, id, expected) {
    requireRunning();
    const saved = savedState(owner, id), { operation, history, slots, records, entry } = saved;
    if (!wholeHistory(history)) throw orderOnHold(id);
    if (expected && (operation.status !== expected.status || operation.expiresAt !== expected.expiresAt
      || recheckReason(operation, history) !== expected.reason)) throw orderOnHold(id);
    if (!recheckReason(operation, history)) return false;
    const { status, expiresAt, accountId } = operation, end = Date.parse(expiresAt);
    const { payment, settlement } = operation.state.protocol;
    const approval = records[2], proof = slots[PROOF_SLOT];
    if (status === 'payment_handoff') {
      if (!unconfirmedOrder(saved) || !readers.walletEnding || reconciliation.heldStep(id) === 'unmatched-reservation'
        || !Number.isSafeInteger(end) || new Date(end).toISOString() !== expiresAt || !(clock.now() >= end)) throw orderOnHold(id);
      await reconciliation.endWallet(owner, id, guard);
      return finishWalletEnd(owner, id);
    }
    const beforeHandoff = status === 'awaiting_approval' ? !approval && !proof
      : status === 'approved' && typeof approval?.closed === 'boolean' && proof?.closed === approval.closed;
    if (!beforeHandoff || payment?.txHash || settlement?.txHash || !unconfirmedOrder(saved) || entry?.agreementAnchor !== 'done' || entry.payment !== 'approved'
      || slots[PAY_SLOT] || history.some(row => row.type === 'payment_handoff') || reconciliation.heldStep(id) === 'unmatched-reservation'
      || !Number.isSafeInteger(end) || new Date(end).toISOString() !== expiresAt || !(clock.now() >= end)) throw orderOnHold(id);
    requireRunning();
    if (approval?.closed === false) {
      const { revision } = await guard.closeBinding(owner, { purchaseId: id, approval: 2 });
      const { approvals, useIntents } = journal.approvalView(owner);
      const closed = approvals[id]?.[2], kept = useIntents[id]?.[PROOF_SLOT];
      if (closed?.closed !== true || closed.closedRevision !== revision || closed.bindingHash !== approval.bindingHash
        || kept?.closed !== true || kept.requestHash !== proof.requestHash || useIntents[id][PAY_SLOT]) throw orderOnHold(id);
      requireRunning();
    }
    // For an elapsed approval the client saves expiry and then refuses the cancel. Only the saved result counts.
    try { await service.cancel({ accountId, operationId: id }); } catch { /* Read back the transition. */ }
    const after = readers.operation(id), events = readers.history(id);
    if (after?.id !== id || after.status !== (status === 'approved' ? 'cancelled' : 'expired')
      || !wholeHistory(events) || !events.slice(history.length).some(row => row.type === after.status)
      || endingOf(after, events)?.code !== 'order_recorded_never_paid') throw orderOnHold(id);
    requireRunning();
    await closeOpenApprovals({ guard, journal }, owner, { purchaseId: id, reason: after.status });
    renewed.delete(id);
    return true;
  }

  /** The client omits elapsed approvals from its open count. Find those orders across Listings before preparing a new one. */
  async function checkHeldOrders() {
    let snapshot, unavailable, archiveError;
    try { snapshot = await journal.read(); } catch (error) {
      // A locked snapshot can still name the order. This call cannot end it.
      unavailable = error;
      snapshot = await journal.withLock(async owner => ({ ...journal.liveView(), ...journal.approvalView(owner) }));
    }
    // An order that moved to the archive is checked like the others. Without the archive those still in the journal are checked first.
    try { snapshot = withMoved(snapshot); } catch (error) { archiveError = error; }
    for (const [id, entry] of Object.entries(snapshot.entries)) {
      if (entry.agreementAnchor !== 'done' || !['approved', 'failed'].includes(entry.payment)) continue;
      // The locked snapshot has no approvals of a moved order. This call refuses below in any case.
      if (unavailable && isArchivedEntry(snapshot, id)) continue;
      try {
        const operation = readers.operation(id);
        if (operation.status === 'cancelled') {
          const history = readers.history(id);
          if (needsWalletProof(operation, history) && !walletEndShown(operation, history, snapshot)) {
            if (unavailable) throw orderOnHold(id);
            await journal.withLock(owner => finishWalletEnd(owner, id));
          }
          continue;
        }
        if (entry.payment !== 'approved') continue;
        if (!isRecheckStage(operation.status)) continue;
        const history = readers.history(id);
        if (!wholeHistory(history)) throw orderOnHold(id);
        const reason = recheckReason(operation, history);
        if (!reason) continue;
        const { status, expiresAt } = operation;
        if (unavailable || !(clock.now() >= Date.parse(expiresAt))) throw orderOnHold(id);
        await journal.withLock(owner => endHeldOrder(owner, id, { status, expiresAt, reason }));
      } catch (error) {
        // A failed claim mark is a local storage refusal, even during a check of an older order.
        if (isClaimRefusal(error)) throw error;
        requireRunning();
        throw orderOnHold(id);
      }
    }
    if (unavailable ?? archiveError) throw unavailable ?? archiveError;
  }

  /** Before a new purchase, check recorded orders. For a particular unresolved handoff, ask the client under the caller's lock. */
  function endUnclaimed(owner, purchaseId) {
    if (owner === undefined && purchaseId === undefined) return checkHeldOrders();
    const saved = savedState(owner, purchaseId);
    if (canReadIssuance && ['agreement_pending', 'awaiting_approval'].includes(saved.operation.status)
      && !saved.records?.[2] && !saved.slots?.[PAY_SLOT] && clock.now() >= Date.parse(saved.operation.expiresAt)) return endRecorded(owner, purchaseId);
    if (!saved.history?.some(row => row.type === 'payment_handoff') || !['payment_handoff', 'payment_uncertain'].includes(saved.operation.status)
      || saved.entry?.payment === 'done' || recheckReason(saved.operation, saved.history)) return { view: mapPurchaseView(saved.operation) };
    return boundDecisionRefused(owner, purchaseId, purchaseId, 'unresolved_payment', () => historyLength(readers, purchaseId));
  }

  function heldOrderView(operation, code) {
    if (isStopped()) return mapPurchaseView(operation, { historyMark: historyLength(readers, operation.id), isHeldBack: true });
    return sayOrderHold(mapPurchaseView(operation, { clientResult: { code } }), operation.expiresAt);
  }

  /** What is saved about a purchase, read under the owner. `isOut` says that its payment may have left, also when that cannot be read. */
  function savedState(owner, purchaseId) {
    requireOwner(owner);
    const operation = readers.operation(purchaseId), { status, state } = operation, isAnchored = Boolean(state?.protocol?.agreement?.anchorReceipt);
    try {
      const { approvals, useIntents } = journal.approvalView(owner), history = readers.history(purchaseId), { entries, reservations, settlementIntents } = journal.liveView();
      const entry = entries[purchaseId] ?? null, records = approvals[purchaseId] ?? {}, slots = useIntents[purchaseId] ?? {}, hasHandoff = history.some(({ type }) => type === 'payment_handoff');
      // An amount that its end may still free: both of a Start that sent nothing, and later only that of a payment whose write is bound.
      const settled = settlementIntents.filter(row => row.purchaseId === purchaseId), isReleased = stage => settled.some(row => row.stage === stage && row.state === 'done' && row.release);
      const isReserved = settled.some(row => row.state === 'open') || reservations.some(row => row.purchaseId === purchaseId && ['open', 'linked'].includes(row.state)
        && !isReleased(row.stage) && (!isAnchored || (row.stage === 'payment' && row.binding)));
      const isOut = status === 'settled_verified' || MAY_BE_OUT.includes(status) || state.protocol.nativePaymentLaneIssued === true || (slots[PAY_SLOT] && slots[PAY_SLOT].writeState !== 'approved')
        || ['issued', 'done'].includes(entry?.payment) || (status === 'payment_handoff' && !hasHandoff)
        || (isAnchored ? endingOf({ ...operation, status: 'cancelled' }, history, status === 'payment_handoff') === null : hasHandoff);
      // Only a settled payment with closed approvals can wait solely for the next delivery check.
      const isClosed = Object.values(records).every(({ closed }) => closed);
      const isDeliveryHeld = isClosed && entry?.payment === 'done' && deliveryPending(operation);
      const isFinished = isClosed && !isDeliveryHeld
        && (status === 'settled_verified' ? entry?.payment === 'done' : PROVEN_ENDINGS.includes(status) && !isReserved && !['approved', 'issued'].includes(entry?.payment));
      return { operation, isAnchored, isOut, isFinished, isDeliveryHeld, records, slots, entry, history };
    } catch { return { operation, isAnchored, isOut: true }; }
  }

  /** Check again under the same owner after the passive read. The client's saved end is the first point at which we close anything. */
  async function endRecorded(owner, purchaseId, reason) {
    const saved = savedState(owner, purchaseId), { operation } = saved;
    const held = () => ({ view: mapPurchaseView(readers.operation(purchaseId), { historyMark: historyLength(readers, purchaseId), isHeldBack: isStopped(),
      clientResult: new OperationError('purchase_release_unproven', 'purchase_release_unproven') }) });
    const eligible = current => !isStopped() && !current.isOut && current.isAnchored && !unconfirmedOrder(current) && current.operation.id === purchaseId
      && isDeepStrictEqual(current.operation, operation) && isDeepStrictEqual(current.history, saved.history)
      && [null, 'anchor-readback-unavailable'].includes(reconciliation.heldStep(purchaseId));
    if (operation.status === 'terms_changed' && eligible(saved) && recordedTermsChange(operation, saved.history)) {
      await markPaymentFailed(owner, purchaseId);
      await closeOpenApprovals({ guard, journal }, owner, { purchaseId, reason: operation.status });
      renewed.delete(purchaseId);
      return { view: mapPurchaseView(operation) };
    }
    if (!['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff'].includes(operation.status)
      || !eligible(saved) || !await mayCancelRecorded(protocol, operation, saved.history) || !eligible(savedState(owner, purchaseId))) return held();
    const { cancelErr } = await cancelAndReread(purchaseId, purchaseId, () => saved.history.length);
    if (!await closeRecorded(owner, purchaseId, operation)) {
      // A lost answer may follow a saved cancellation. Only report the refusal on the unchanged open handoff.
      if (cancelErr && operation.status === 'payment_handoff' && eligible(savedState(owner, purchaseId))) {
        return { view: mapPurchaseView(operation, { historyMark: saved.history.length, clientResult: cancelErr }) };
      }
      return held();
    }
    const view = mapPurchaseView(readers.operation(purchaseId));
    return { confirmedCancellation: true, view: reason ? withCause(view, reason) : view };
  }

  async function closeRecorded(owner, purchaseId, before) {
    const { isOut, operation, history, entry } = savedState(owner, purchaseId);
    if (isStopped() || isOut || operation.id !== purchaseId || !recordedEnd(operation, history)
      || reconciliation.heldStep(purchaseId) === 'unmatched-reservation') return false;
    if (before && (operation.accountId !== before.accountId || operation.termsHash !== before.termsHash
      || operation.state.protocol.agreement.signedProjection.hash !== before.state.protocol.agreement.signedProjection.hash)) return false;
    if (entry?.payment === 'approved') await markPaymentFailed(owner, purchaseId);
    return closeOpenApprovals({ guard, journal }, owner, { purchaseId, reason: operation.status });
  }

  /** A Start that did not finish is not continued. Its one cleanup ends it on the saved proof that nothing was sent, or changes nothing. */
  async function endUnfinishedStart(purchaseId) {
    const historyMark = historyLength(readers, purchaseId);
    let isEnded = false, refusal;
    try { isEnded = (await resumeStartStage({ purchaseId, operationId: purchaseId, stage: 'cleanup' }))?.diagnostics?.ended === true; } catch (error) {
      if (error?.code === 'journal_locked') throw error;
      refusal = error;
    }
    if (isEnded) await journal.withLock(async owner => isStopped() || closeOpenApprovals({ guard, journal }, owner, { purchaseId, reason: readers.operation(purchaseId).status })).catch(() => {});
    // A stop that appeared meanwhile held the cleanup back, and then the answer is that stop.
    else if (isStopped()) return mapPurchaseView(readers.operation(purchaseId), { historyMark, isHeldBack: true });
    return mapPurchaseView(readers.operation(purchaseId), refusal && { historyMark, clientResult: refusal });
  }

  /**
   * A payment that may have left is only read back, before any check that could refuse, and by the read that an opening and a repeat use: the
   * client reads the chain again for it, within the one time limit of that read, and asks the seller at most once. Then one run decides from what
   * was saved, and closes the approvals of a payment that is verified and settled. Once effects are stopped nothing more is read, asked or closed.
   * A read without an answer changes nothing. Nothing is prepared, approved, signed, sent or cancelled here.
   */
  async function readPayment(purchaseId) {
    let view;
    await journal.withLock(async owner => {
      try {
        await reconciliation.recheckPayments(owner, purchaseId);
        if (!isStopped()) await reconciliation.run(owner, { purchaseId });
      } catch { /* It stays as it is saved. */ }
      view = mapPurchaseView(readers.operation(purchaseId));
    });
    return view;
  }

  /**
   * A recorded order whose payment did not leave. Only the process that created it may ask for the payment, once and only when nothing of it
   * was asked or saved before; `pay` then applies every limit, time and check of a first call. The process that asked goes on with the approval
   * it saved while that one holds, and otherwise ends the purchase. Everything else stays held: an approval of an earlier process is never used
   * again, and no end is given here without its proof.
   */
  async function goOnUnpaid(purchaseId) {
    gates.payee(readers.operation(purchaseId));
    const show = given => mapPurchaseView(readers.operation(purchaseId), given && { historyMark: historyLength(readers, purchaseId), clientResult: given });
    const next = await journal.withLock(async owner => {
      // The call may have waited for the lock, so a stop is looked for once more, before the run closes or frees anything.
      if (isStopped()) return { view: mapPurchaseView(readers.operation(purchaseId), { historyMark: historyLength(readers, purchaseId), isHeldBack: true }) };
      let anchorHold;
      try {
        demand(await reconciliation.run(owner, { purchaseId }) !== 'pending', 'purchase_release_unproven');
        try { reconciliation.requireReconciled(purchaseId); } catch (error) {
          // A recorded CREATE may be the only pending read after a restart. It never goes on to a payment.
          if (error?.code !== 'purchase_reconciliation_incomplete' || error.step !== 'anchor-readback-unavailable') throw error;
          anchorHold = error;
        }
        if (canReadIssuance) {
          const current = savedState(owner, purchaseId);
          const reason = unconfirmedOrder(current);
          if (reason) return { view: heldOrderView(current.operation, reason) };
          if (!current.isOut && timeToEnd(current, clock.now())) {
            const result = await endRecorded(owner, purchaseId);
            if (result.confirmedCancellation && !isStopped()) await reconciliation.run(owner, { purchaseId });
            if (!result.confirmedCancellation && guard.paymentClaimFailure(purchaseId) === 'held') return { view: heldClaim(result.view) };
            return result;
          }
        }
      } catch (error) { return { view: show(error) }; }
      const saved = savedState(owner, purchaseId), { operation, isOut, isFinished, records, slots, entry } = saved, { status, terms, expiresAt } = operation;
      if (isOut || isFinished) return { view: show() };
      if (guard.paymentClaimFailure(purchaseId) === 'held') return { view: heldClaim(show()) };
      const code = unconfirmedOrder(saved);
      if (code) return { view: heldOrderView(operation, code) };
      // Completing the local copy never lifts the wallet hold or enters the payment step. A process that asked for the payment decides below.
      if (!isCreator(purchaseId) && !asked.has(purchaseId) && status === 'awaiting_approval' && records[1] && !records[2] && !slots[PAY_SLOT] && !slots[PROOF_SLOT]
        && !saved.isDeliveryHeld && operation.state.protocol.sellerReceipt && operation.state.protocol.commitment) {
        const code = anchorHold?.code ?? 'purchase_release_unproven';
        try { await resuming.finishOrder(owner, operation); } catch (error) {
          if (isStopped()) return { view: mapPurchaseView(readers.operation(purchaseId), { historyMark: historyLength(readers, purchaseId), isHeldBack: true }) };
          const isCopyIssue = error?.code === 'purchase_reservation_invalid' && error.step === 'order-copy';
          return { view: recordedOrderHeldView(show(isCopyIssue ? { code } : error), operation.expiresAt, clock.now(), { copyMismatch: isCopyIssue }) };
        }
        return { view: recordedOrderView(show({ code }), operation.expiresAt, clock.now()) };
      }
      if (anchorHold) return { view: show(anchorHold) };
      const isAsked = asked.has(purchaseId), isUnasked = isCreator(purchaseId) && !isAsked && !records[2] && !slots[PAY_SLOT] && status === 'awaiting_approval';
      const decision = asked.get(purchaseId);
      if (decision) return { view: await endAsked(owner, operation, decision) };
      const isKept = isAsked && isApprovalKept(saved, clock.now(), guard);
      if (isAsked && !isKept) {
        const view = await endAsked(owner, operation, 'approval_write_spent');
        return { view: PROVEN_ENDINGS.includes(readers.operation(purchaseId).status) ? view : show({ code: 'approval_write_spent', message: APPROVAL_ASKED_HELD_TEXT }) };
      }
      if ((isUnasked || isKept) && await isReadyToPay(owner, operation, entry)) return { pay: { purchaseId, operationId: purchaseId, priceOs: BigInt(terms.price.amountOs), deadlineAt: Date.parse(expiresAt) } };
      const isTimeHeld = !isCreator(purchaseId) && records[2] && !records[2].closed && status !== 'payment_handoff' && !isApprovalOver(records[2], operation, clock.now());
      return { view: show(isTimeHeld ? { code: 'unavailable', message: APPROVAL_TIME_HELD_TEXT } : new OperationError('purchase_release_unproven', 'purchase_release_unproven')) };
    });
    if (next.view) return next.view;
    const historyMark = historyLength(readers, purchaseId);
    try { return await whilePaying(purchaseId, () => pay(next.pay)); } catch (error) {
      if (!isSellerAnswer(error) && PASSED_ON.includes(error?.code)) throw error;
      return mapPurchaseView(readers.operation(purchaseId), { historyMark, clientResult: error });
    }
  }
  /**
   * Finish closing a recorded order on its saved end. Only reconciliation releases an amount. Repeat unfinished steps on the next call.
   */
  async function finishEnding(purchaseId) {
    let view;
    await journal.withLock(async owner => {
      const { isOut, operation } = savedState(owner, purchaseId);
      if (!isStopped() && !isOut && PROVEN_ENDINGS.includes(operation.status)) {
        renewed.delete(purchaseId);
        const needsProof = canReadIssuance && ['cancelled', 'expired'].includes(operation.status);
        if (!needsProof) await closeOpenApprovals({ guard, journal }, owner, { purchaseId, reason: operation.status });
        if (!needsProof || await closeRecorded(owner, purchaseId)) try { await reconciliation.run(owner, { purchaseId }); } catch { /* It stays reserved. */ }
      }
      view = mapPurchaseView(readers.operation(purchaseId));
    });
    return view;
  }
  /** Whether the seller confirmed the reservation and recorded the order, and both saved records of the purchase agree that its payment is open. */
  async function isReadyToPay(owner, operation, entry) {
    const { sellerReceipt, commitment } = operation.state.protocol;
    if (!sellerReceipt || !commitment || entry?.agreementAnchor !== 'done' || entry.payment !== 'approved') return false;
    const record = await savedPurchases.getPurchase(operation.id, { owner });
    return Boolean(record) && canonicalize(record) === canonicalize(entry);
  }

  /** A saved move of this purchase is the only work of this call. The lane checks both stages against the ledger again. */
  async function resumeState(owner, purchaseId) {
    const saved = savedState(owner, purchaseId);
    if (!saved.isOut && !saved.isFinished && guard.paymentClaimFailure(purchaseId) === 'held') {
      // Only the recorded-order check can end this handoff. It checks the time again under its own lock.
      if (canReadIssuance && saved.isAnchored && saved.operation.status === 'payment_handoff' && !unconfirmedOrder(saved)
        && timeToEnd(saved, clock.now())) return saved;
      return { view: heldClaim(mapPurchaseView(saved.operation)) };
    }
    if (saved.history && needsWalletProof(saved.operation, saved.history)) {
      if (!saved.isFinished) await reconciliation.run(owner, { purchaseId }).catch(() => {});
      renewed.delete(purchaseId);
      return { held: true };
    }
    if (saved.isOut || saved.isFinished || !resuming.hasOpenMove(purchaseId)) return saved;
    const { operation } = saved;
    const ended = PROVEN_ENDINGS.includes(operation.status);
    try {
      gates.payee(operation);
      try { reconciliation.requireReconciled(purchaseId); } catch (error) {
        if (error?.code !== 'purchase_reconciliation_incomplete' || error.step !== 'unmatched-reservation') return ended ? saved : { held: true };
      }
      // Only the local move may finish after the delegation or Agreement ends. No payment step inherits that permission.
      payPreflight({ operation, now: clock.now() }, true);
      requireRunning();
      await resuming.finishMove(owner, purchaseId);
    } catch (error) {
      if (ended && !isStopped()) return saved;
      throw error;
    }
    if (!isStopped()) await reconciliation.run(owner, { purchaseId });
    return { held: true };
  }

  /** Continue one saved purchase, as far as its saved state allows. It signs and sends nothing that the first call was not allowed to.
   * `isJustOpened` says that the same call opened this part, which has asked for every held delivery already. */
  async function resume(input, { isJustOpened = false } = {}) {
    const purchaseId = resumedId(input);
    if (STDIO_PURCHASE_ACTIVATION !== 'testnet-tp1') refuse('funded_purchase_unavailable');
    requireRunning();
    const operation = readers.operation(purchaseId) ?? refuse('purchase_not_found');
    gates.agreement(operation);
    // The step that still pays holds the lock and reads the result itself, so this doesn't wait for it.
    if (isPaying(purchaseId)) return mapPurchaseView(operation);
    const saved = await journal.withLock(async owner => {
      const state = await resumeState(owner, purchaseId);
      if (state.isFinished) renewed.delete(purchaseId);
      if (state.held || state.isFinished || (state.isDeliveryHeld && (isJustOpened || !deliveryDue(state.operation, () => state.history, clock.now())))) {
        return { view: mapPurchaseView(readers.operation(purchaseId)) };
      }
      return state;
    });
    if (saved.view) return saved.view;
    const { isAnchored, isOut, operation: { status } } = saved;
    if (isOut) {
      const view = await readPayment(purchaseId);
      return saved.entry?.payment === 'issued' ? heldClaim(view, true) : view;
    }
    if (!isAnchored) return endUnfinishedStart(purchaseId);
    const code = unconfirmedOrder(saved);
    if (code && status === 'payment_handoff' && clock.now() >= Date.parse(saved.operation.expiresAt)) {
      try {
        await journal.withLock(owner => endHeldOrder(owner, purchaseId, { status, expiresAt: saved.operation.expiresAt, reason: code }));
      } catch (error) {
        if (PASSED_ON.includes(error?.code)) throw error;
        if (readers.operation(purchaseId)?.status === status) return heldOrderView(saved.operation, code);
      }
      return mapPurchaseView(readers.operation(purchaseId));
    }
    if (code) return heldOrderView(saved.operation, code);
    return PROVEN_ENDINGS.includes(status) ? finishEnding(purchaseId) : goOnUnpaid(purchaseId);
  }
  const holdsApproval = (operation, history) => !wholeHistory(history) || recheckReason(operation, history) !== null;
  return Object.freeze({ pay, holdsApproval, endHeldOrder, endUnclaimed, resume });
}
