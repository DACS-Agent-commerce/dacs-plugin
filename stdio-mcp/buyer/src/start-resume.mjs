// Resumes an unfinished purchase start in the same process, or cleans up an unsent start after a restart or past its saved deadline.
// Every call checks reconciliation under the wallet lock first. Continuing stages check kept slot requests before reusing saved signatures
// and never repeat earlier seller requests or open a second paid write. Cleanup never opens a wallet, page, reservation or seller request.
import { CREATE_STORAGE_RESERVE_OS, OFFLINE_AGREEMENT_MODE, OperationError, readAnchorReservedWriteId } from '@kynesyslabs/dacs-client';
import { noUnreadCreate } from './engine-pay.mjs';
import { UNSENT } from './reservation-lane.mjs';

const CONTINUING = ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit', 'anchorReopen'];
const UNSENT_TERMINAL = ['agreement_rejected', 'cancelled', 'expired'];
const OTHER_TERMINAL = ['terms_changed', 'superseded', 'payment_failed', 'payment_mismatch', 'settled_verified'];
const UNPROVEN = 'purchase_release_unproven', RELEASED = Object.freeze({ ended: true, plan: 'none', reservation: 'released' });

const refuse = (code, cause) => { throw new OperationError(code, code, undefined, cause && { cause }); };
const isObject = value => value !== null && typeof value === 'object';
const isText = value => typeof value === 'string' && value.length > 0;
const isAmount = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const hold = reason => Object.freeze({ ended: false, plan: 'none', reservation: UNPROVEN, reason });
const withDiagnostics = (operation, diagnostics) => Object.defineProperty({ ...operation }, 'diagnostics', { value: Object.freeze(diagnostics) });

/** The saved message text that a kept approval slot must match for `kind`. */
function expectedMessage(operation, kind) {
  const protocol = operation?.state?.protocol;
  if (kind === 'session-begin') return protocol?.sessionBegin?.buyerProofMessage;
  if (kind === 'delegation') return protocol?.delegationMessage;
  if (kind === 'identity-presentation') return protocol?.identity?.message;
  if (kind === 'agreement-signature') return protocol?.planned?.agreementMessage;
  return undefined;
}

/** Whether `id` is a reconciliation revocation settlement ID for this purchase's anchor stage. */
function isRevokedAnchorId(purchaseId, id) {
  const prefix = `${purchaseId}:anchor:`, suffix = ':revoked';
  return typeof id === 'string' && id.startsWith(prefix) && id.endsWith(suffix)
    && /^(0|[1-9][0-9]*)$/.test(id.slice(prefix.length, -suffix.length));
}

/** Whether a settlement row frees its whole stage. */
const zeroRetained = row => row.release === true && row.retained?.priceOs === '0' && row.retained?.networkFeeOs === '0' && row.retained?.storageFeeOs === '0';
/** The close revision that an open row of an unsent Start's release names, or null for a row that the lane does not save like this for one. */
function openReleaseRev({ purchaseId, stage, state, key, intentId, settlementId, ...row }) {
  const closedRev = Number(/:(0|[1-9][0-9]*)$/.exec(settlementId ?? '')?.[1] ?? NaN);
  return Number.isSafeInteger(closedRev) && settlementId === `${UNSENT}${stage}:${closedRev}` && intentId === settlementId && state === 'open'
    && key === JSON.stringify([purchaseId, stage]) && zeroRetained(row) ? closedRev : null;
}

/**
 * If the only mismatch in the live journal is this purchase's open `unsent:` pair (or its open `unsent:payment:` row beside a completed
 * anchor revocation), return its stored Approval 1 close revision; otherwise return null so the gate refusal stands untouched. An open row
 * of another purchase's own release changes nothing about this one: the lane settles and marks only rows of the purchase it is asked for.
 */
function openUnsentClosedRev(view, purchaseId, operationId) {
  // A refused row never reached the ledger. The lane leaves it out of the pair too.
  const allIntents = view?.settlementIntents ?? [], ownIntents = allIntents.filter(row => row.purchaseId === purchaseId && row.state !== 'closed-refused');
  if (ownIntents.length !== 2 || allIntents.some(row => row.purchaseId !== purchaseId && row.state === 'open' && openReleaseRev(row) === null)) return null;
  const byStage = Object.fromEntries(ownIntents.map(row => [row.stage, row]));
  if (!byStage.anchor || !byStage.payment) return null;
  const closedRev = openReleaseRev(byStage.payment);
  if (closedRev === null) return null;
  const anchorUnsent = openReleaseRev(byStage.anchor) === closedRev;
  const anchorRevoked = byStage.anchor.state === 'done' && zeroRetained(byStage.anchor)
    && byStage.anchor.key === JSON.stringify([purchaseId, 'anchor']) && isRevokedAnchorId(purchaseId, byStage.anchor.settlementId);
  if (!anchorUnsent && !anchorRevoked) return null;
  const reservations = view.reservations ?? [], ownRes = reservations.filter(row => row.purchaseId === purchaseId);
  if (reservations.some(row => row.binding && row.state !== 'open' && row.state !== 'linked')) return null;
  const active = ownRes.filter(row => row.state === 'open' || row.state === 'linked');
  if (active.length !== 2) return null;
  const anchor = active.find(row => row.stage === 'anchor'), payment = active.find(row => row.stage === 'payment');
  if (anchor?.state !== 'linked' || payment?.state !== 'linked' || payment.binding || (anchor.binding && anchor.binding.operationId !== operationId)
    || (anchorRevoked && anchor.binding?.operationId !== operationId)) return null;
  if ((view.moves ?? []).some(row => row.state === 'open')) return null;
  const entry = view.entries?.[purchaseId];
  if (entry && (entry.payment === 'issued' || entry.agreementAnchor === 'issued')) return null;
  return closedRev;
}

/**
 * Build `resumeStartStage({purchaseId, operationId, stage, approval, preflight, rollover})` over the adapter's frame, start work, unsent
 * cleanup and shared ports. Only `buyer-adapter.mjs` calls this factory and keeps the returned function private.
 */
export function createStartResume({ runStepFrame, startWork, endUnsentStart, reconciliation, journal, readers, protocol, guard, lane, clock }) {
  function isAlreadyReleased(purchaseId) {
    try {
      const stages = lane.releasedStages?.()(purchaseId);
      return Array.isArray(stages) && stages.includes('anchor') && stages.includes('payment');
    } catch { return false; }
  }
  /** Whether the reconciled ledger and journal together prove this purchase never reserved either stage. */
  function hasNoReservation(purchaseId) {
    try {
      const stages = lane.releasedStages?.()(purchaseId);
      if (!Array.isArray(stages) || stages.length !== 0) return false;
      const { reservations = [], settlementIntents = [], moves = [] } = journal.liveView();
      const keys = ['anchor', 'payment'].map(stage => JSON.stringify([purchaseId, stage]));
      return !reservations.some(row => row.purchaseId === purchaseId && row.state !== 'closed-refused')
        && !settlementIntents.some(row => row.purchaseId === purchaseId)
        && !moves.some(row => keys.includes(row.key));
    } catch { return false; }
  }

  /** Whether the wallet's durable readback source confirms no CREATE was signed for this purchase. */
  async function checkNotIssued(operation) {
    if (protocol?.supportsMode?.(OFFLINE_AGREEMENT_MODE) !== true) return 'wallet_source_unavailable';
    try { return await noUnreadCreate({ protocol, operation }) ? null : 'anchor_issued'; } catch { return 'read_issued_failed'; }
  }

  /** Check a previously used signature or paid-write slot against the saved operation before reusing its material. */
  function slotChecker(purchaseId, operationId) {
    return async ({ approval: slotApproval, kind }) => {
      let kept;
      try { kept = await guard.retained({ purchaseId, approval: slotApproval, kind }); } catch (error) {
        if (error?.code === 'approval_intent_missing') throw error;
        refuse('approval_intent_invalid', error);
      }
      const operation = readers.operation(purchaseId);
      if (!operation || operation.id !== operationId) refuse('approval_intent_invalid');
      if (kind === 'anchor-create') {
        const req = kept?.originalRequest, jobId = operation.terms?.protocol?.jobId;
        if (kept?.operationId !== operationId || !isObject(kept.content) || !isObject(req) || req.method !== 'sendTransaction'
          || !jobId || req.params?.[0]?.jobId !== jobId || !['approved', 'issued'].includes(kept.writeState)) refuse('approval_intent_invalid');
        return kept;
      }
      const req = kept?.request, message = expectedMessage(operation, kind);
      if (!isObject(req) || !isObject(kept?.material) || req.method !== 'sign' || req.address !== operation.terms?.buyer?.wallet
        || !isText(req.message) || (slotApproval === 1 && message !== undefined && req.message !== message)) refuse('approval_intent_invalid');
      return kept;
    };
  }

  return async function resumeStartStage({ purchaseId, operationId, stage, approval, preflight, rollover } = {}) {
    const isCleanup = stage === 'cleanup';
    if (!isText(purchaseId) || !isText(operationId) || (!isCleanup && !CONTINUING.includes(stage))) refuse('invalid_state');
    if (isCleanup ? (approval !== undefined || preflight !== undefined || rollover !== undefined) : (approval !== 1 && approval !== 'R')) refuse('invalid_state');

    const locked = await journal.withLock(async owner => {
      let gateError = null, expectedClosedRev = null;
      try {
        await reconciliation.requireReconciled(purchaseId);
      } catch (error) {
        if (error?.code !== 'purchase_reconciliation_incomplete' || error.step !== 'unmatched-reservation') throw error;
        expectedClosedRev = openUnsentClosedRev(journal.liveView(), purchaseId, operationId);
        if (expectedClosedRev === null) throw error;
        gateError = error;
      }
      const operation = readers.operation(purchaseId);
      if (!operation || operation.id !== operationId) refuse('invalid_state');
      const hasReceipt = Boolean(operation.state?.protocol?.agreement?.anchorReceipt);
      if ((isCleanup && hasReceipt) || OTHER_TERMINAL.includes(operation.status)) {
        if (gateError) throw gateError;
        return { done: true, operation };
      }

      const isUnsentTerminal = UNSENT_TERMINAL.includes(operation.status);
      const deadlineMs = typeof operation.expiresAt === 'string' ? Date.parse(operation.expiresAt) : NaN;
      const pastDeadline = Number.isFinite(deadlineMs) && deadlineMs <= clock.now();
      const isOpenPastDeadline = !isCleanup && !isUnsentTerminal && operation.status === 'agreement_pending' && !hasReceipt && pastDeadline;
      if (!isCleanup && !isUnsentTerminal && !isOpenPastDeadline && !gateError) return { done: false, operation };

      let approvalView;
      try { approvalView = journal.approvalView(owner); } catch {
        if (gateError) throw gateError;
        return { done: true, operation: withDiagnostics(operation, hold('approval_view_unreadable')) };
      }
      const approval1 = approvalView?.approvals?.[purchaseId]?.[1] ?? null;
      if (!approval1) {
        if (gateError) throw gateError;
        return isCleanup || isUnsentTerminal ? { done: true, operation } : { done: false, operation };
      }
      if (gateError && (!approval1.closed || approval1.closedRevision !== expectedClosedRev)) throw gateError;
      if (!pastDeadline) {
        if (gateError) throw gateError;
        if (isAlreadyReleased(purchaseId)) return { done: true, operation: withDiagnostics(operation, RELEASED) };
        const reason = Number.isFinite(deadlineMs) ? 'deadline_not_passed' : 'deadline_invalid';
        if (isUnsentTerminal && hasNoReservation(purchaseId)) {
          return { done: true, operation: withDiagnostics(operation, approval1.closed ? { ended: true, plan: 'none', reservation: 'none' } : { ended: false, plan: 'none', reservation: 'none', reason }) };
        }
        return { done: true, operation: withDiagnostics(operation, hold(reason)) };
      }
      if (!isUnsentTerminal && operation.status !== 'agreement_pending') {
        if (gateError) throw gateError;
        return isCleanup ? { done: true, operation: withDiagnostics(operation, hold('status_not_unsent')) } : { done: false, operation };
      }
      const notIssuedReason = await checkNotIssued(operation);
      if (notIssuedReason) {
        if (gateError) throw gateError;
        return isOpenPastDeadline ? { done: false, operation } : { done: true, operation: withDiagnostics(operation, hold(notIssuedReason)) };
      }
      if (isOpenPastDeadline) {
        const slot = approvalView?.useIntents?.[purchaseId]?.['1:anchor-create'];
        if (operation.state?.protocol?.walletAnchor || (slot && slot.writeState !== 'approved') || approvalView?.approvals?.[purchaseId]?.[2]) {
          if (gateError) throw gateError;
          return { done: false, operation };
        }
      }
      const ending = await endUnsentStart(owner, { purchaseId, operationId });
      const fresh = readers.operation(purchaseId);
      if (gateError) {
        if (ending.reservation !== 'released' && !isAlreadyReleased(purchaseId)) throw gateError;
        await reconciliation.run(owner, { purchaseId });
        await reconciliation.requireReconciled(purchaseId);
        return { done: true, operation: withDiagnostics(fresh, { ...ending, reservation: 'released' }) };
      }
      const diagnostics = ending.reservation === 'none' && isAlreadyReleased(purchaseId) ? { ...ending, reservation: 'released' } : ending;
      return { done: true, operation: withDiagnostics(fresh, diagnostics) };
    });
    if (locked.done) return locked.operation;

    const amountOs = locked.operation.terms?.price?.amountOs;
    if (!isAmount(amountOs)) refuse('purchase_reservation_invalid');
    const deadlineAt = typeof locked.operation.expiresAt === 'string' ? Date.parse(locked.operation.expiresAt) : NaN;
    let ending = null;
    await runStepFrame({
      purchaseId, operationId, priceOs: BigInt(amountOs), stages: ['anchor'], deadlineAt, approval, preflight, rollover,
      async record({ owner, operation: current }) {
        if (!current || current.id !== operationId || UNSENT_TERMINAL.includes(current.status) || OTHER_TERMINAL.includes(current.status)) refuse('invalid_state');
        guard.requireOpenApproval({ purchaseId, approval }, owner);
        const savedAmount = current.terms?.price?.amountOs;
        if (!isAmount(savedAmount)) refuse('purchase_reservation_invalid');
        await lane.reserveForPurchase(owner, { purchaseId, priceOs: BigInt(savedAmount), storageReserveOs: BigInt(CREATE_STORAGE_RESERVE_OS) });
        let reservedWriteId;
        try { reservedWriteId = readAnchorReservedWriteId(readers.operation(purchaseId)); } catch (cause) { refuse('purchase_reservation_unbound', cause); }
        await lane.bindReservedWrite(owner, { purchaseId, operationId, stage: 'anchor', reservedWriteId });
        return { operation: readers.operation(purchaseId) };
      },
      work: startWork({ purchaseId, operationId, approval, stage, beforeUsedSlot: slotChecker(purchaseId, operationId) }),
      async afterCleanup({ owner, result }) { if (result?.isUnsent) ending = await endUnsentStart(owner, { purchaseId, operationId }); },
    });
    const fresh = readers.operation(purchaseId);
    if (!ending) return fresh;
    const diagnostics = ending.reservation === 'none' && isAlreadyReleased(purchaseId) ? { ...ending, reservation: 'released' } : ending;
    return withDiagnostics(fresh, diagnostics);
  };
}
