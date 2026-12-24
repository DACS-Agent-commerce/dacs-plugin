// The payment step of an approved purchase: receipt and budget checks, Approval 2, one-time payment handoff and binding,
// exact-content payment preview and decision (at most three pages), single-claim wallet send and SDK report/readback.
import { canonicalize, OperationError, PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs, purchaseApprovalChallengeText } from '@kynesyslabs/dacs-client';
import { osToDem } from '../dist/amount.js';
import { approvalBinding, repeatsPreview } from './approval-records.mjs';
import { endingOf } from './outcomes.mjs';
import { assertShownText, feeCeilingLine, PAYMENT_FEES_ROSE_TEXT, paymentWriteCard, purchaseLabels, renewedApprovalCard, wholeTextRows } from './page.mjs';
import { readPaymentNetworkFeeOs } from './purchase-store.mjs';

const PAY_WRITE = Object.freeze({ approval: 2, kind: 'payment' }), PAY_SLOT = '2:payment', MAX_PAYMENT_PAGES = 3;
const PROVEN_ENDINGS = ['cancelled', 'expired', 'terms_changed', 'agreement_rejected'], STILL_CAN_LAND = ['superseded', 'payment_failed'];
const STALE_TEXT = 'The network moved on before your approval arrived three times.', UNRESOLVED_TEXT = 'Payment is unresolved. The wallet remains blocked.';

const refuse = (code, message = code, details) => { throw new OperationError(code, message, details && Object.freeze(details)); };
const demand = (condition, code, message, details) => { if (!condition) refuse(code, message, details); };
const isAmount = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const isHex128 = value => typeof value === 'string' && /^[0-9a-fA-F]{128}$/.test(value);
const isTxHash = value => typeof value === 'string' && /^(?:0x)?[0-9a-fA-F]{64}$/.test(value.trim());
const codeOf = error => typeof error?.code === 'string' ? error.code : 'buyer_operation_refused';
const historyLength = (readers, id) => { try { const h = readers.history(id); return Array.isArray(h) ? h.length : null; } catch { return null; } };
const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); for (const m of Object.values(value)) deepFreeze(m); }
  return value;
};
const withCause = (view, cause, message) => Object.freeze({ ...view, outcome: Object.freeze({ ...view.outcome, cause }), ...(message !== undefined ? { message } : {}) });
class ShortCircuit { constructor(view) { this.view = view; } }

function agreementDeadlineMs(operation) {
  const p = operation?.state?.protocol;
  const d = p?.agreement?.artifact?.terms?.deadline ?? p?.planned?.draft?.terms?.deadline;
  return Number.isSafeInteger(d) && d > 0 ? d : NaN;
}

function payPreflight({ operation, deadlineAt, now }) {
  const expiresAt = operation?.state?.protocol?.sessionDelegation?.payload?.expiresAt;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || now >= expiresAt) refuse('seller_delegation_expired');
  const termsDeadline = agreementDeadlineMs(operation);
  if (Number.isSafeInteger(termsDeadline) && now >= termsDeadline) refuse('approval_expired');
  return { deadlineAt: Math.min(deadlineAt, expiresAt, Number.isSafeInteger(termsDeadline) ? termsDeadline : Infinity) };
}

function readPaymentLimit(operation) {
  const limitOs = paymentFeeCeilingOs(operation, PAID_WRITE_FEE_CEILING_OS);
  demand(isAmount(limitOs) && BigInt(limitOs) <= BigInt(PAID_WRITE_FEE_CEILING_OS),
    'purchase_composition_invalid', 'paymentFeeCeilingOs is missing, malformed or above the installed ceiling', { field: 'paymentFeeCeilingOs' });
  return limitOs;
}

function payQuestionCard(operation, limitOs) {
  try {
    const { id, terms: { seller: { claim: seller, payee }, listing: { listingId, version }, price: { amount } }, termsHash, expiresAt } = operation;
    const createHash = operation.state?.protocol?.agreement?.anchorReceipt?.transactionRef?.value;
    const facts = [
      ['Approval', 'Pay'], ['Purchase', id], ['Seller', seller], ['Listing', `${listingId} v${version}`], ['Payee', payee],
      ['Price', `${amount} DEM`], ['Order record tx', createHash], ['Network', purchaseLabels(operation).network], ['Answer before', expiresAt],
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

/** Create the Pay driver over the adapter's injected ports. */
export function createPayDriver({
  runStepFrame, resumeStartStage, mapPurchaseView, service, protocol, readers, savedPurchases,
  lane, guard, gates, journal, page, clock, outcomeOf,
}) {
  void resumeStartStage; void outcomeOf;
  const asked = new Set();
  const requireOwner = owner => { demand(journal.isLive(owner), 'purchase_lane_owner_required'); };
  const requireLive = (owner, purchaseId, deadlineAt, isStopped) => {
    requireOwner(owner);
    if (isStopped?.()) refuse('writes_stopped');
    if (clock.now() >= deadlineAt) refuse('approval_expired');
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
    try { cancelRes = await service.cancel({ accountId: before.accountId, operationId }); } catch (error) { cancelErr = error; }
    return { after: readers.operation(purchaseId), mark, cancelRes, cancelErr };
  }

  async function endBeforeHandoff(owner, purchaseId, operationId, reason, markHistory) {
    requireOwner(owner);
    if (journal.approvalView(owner).approvals[purchaseId]?.[2]) await guard.closeBinding(owner, { purchaseId, approval: 2, reason });
    requireOwner(owner);
    const { after, mark, cancelRes, cancelErr } = await cancelAndReread(purchaseId, operationId, markHistory);
    if (STILL_CAN_LAND.includes(after.status)) return mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr });
    if (PROVEN_ENDINGS.includes(after.status)) {
      await markPaymentFailed(owner, purchaseId);
      const view = mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr ? undefined : cancelRes });
      return endingOf(after, readers.history(purchaseId)) ? withCause(view, reason) : view;
    }
    return mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr ?? new OperationError(reason, reason) });
  }

  async function boundDecisionRefused(owner, purchaseId, operationId, reason, markHistory) {
    requireOwner(owner);
    if (journal.approvalView(owner).useIntents[purchaseId]?.[PAY_SLOT]?.writeState === 'issued') return { view: mapPurchaseView(readers.operation(purchaseId)) };
    const staleMsg = reason === 'paid_approval_stale' ? STALE_TEXT : undefined, capMsg = reason === 'purchase_charge_cap' ? PAYMENT_FEES_ROSE_TEXT : undefined;
    try { await guard.closeBinding(owner, { purchaseId, approval: 2, reason }); } catch (closeErr) {
      return { view: withCause(mapPurchaseView(readers.operation(purchaseId), { historyMark: markHistory(), clientResult: closeErr }), reason, staleMsg ? `${STALE_TEXT} ${UNRESOLVED_TEXT}` : capMsg) };
    }
    requireOwner(owner);
    const { after, mark, cancelRes, cancelErr } = await cancelAndReread(purchaseId, operationId, markHistory);
    if (STILL_CAN_LAND.includes(after.status)) return { view: mapPurchaseView(after, { historyMark: mark, clientResult: cancelErr }) };
    if (after.status === 'cancelled' || after.status === 'expired') {
      await markPaymentFailed(owner, purchaseId);
      return { confirmedCancellation: true, view: withCause(mapPurchaseView(after, { historyMark: mark }), reason, capMsg ?? staleMsg) };
    }
    const clientResult = cancelErr ?? (cancelRes?.cancelled === false && after.status === 'payment_uncertain' ? new OperationError('payment_uncertain', 'payment_uncertain') : new OperationError(reason, reason));
    return { view: withCause(mapPurchaseView(after, { historyMark: mark, clientResult }), reason, staleMsg ? `${STALE_TEXT} ${UNRESOLVED_TEXT}` : undefined) };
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
      return verifiedView(after) ?? mapPurchaseView(after, { historyMark: mark, clientResult: err ?? res });
    };
    let lastView = mapPurchaseView(readers.operation(purchaseId));
    if (!canCallActive()) return lastView;
    lastView = await callSdk(() => service.reportWalletResult(txHash ? { operationId, token, txHash } : {
      operationId, token,
      walletError: sendError?.message ?? sendAnswer?.error?.message ?? 'wallet returned no payment hash',
      walletErrorCode: sendError?.code ?? sendAnswer?.error?.code,
    }));
    if (canCallActive()) lastView = await callSdk(() => service.protocolRecheck({ operationId, token }));
    return lastView;
  }

  async function pay({ purchaseId, operationId, priceOs, deadlineAt }) {
    demand(typeof protocol?.assertSellerReceiptReservation === 'function', 'buyer_operation_refused');
    let state = null;
    try {
      return await runStepFrame({
        purchaseId, operationId, priceOs, stages: ['payment'], deadlineAt, approval: 2, preflight: payPreflight,
        async record({ owner, operation, historyMark, rollover, verifyPrice, isStopped, whileAsking }) {
          const capped = payPreflight({ operation, deadlineAt, now: clock.now() }).deadlineAt, markLocal = () => historyLength(readers, purchaseId);
          requireLive(owner, purchaseId, capped, isStopped);
          const networkFeeOs = await readPaymentNetworkFeeOs(service);
          let op = requireLive(owner, purchaseId, capped, isStopped);
          protocol.assertSellerReceiptReservation(op, networkFeeOs);
          const limitOs = readPaymentLimit(op);
          await checkPayBudget(owner, purchaseId, op);
          op = requireLive(owner, purchaseId, capped, isStopped);
          if (verifyPrice) await verifyPrice(op);
          requireLive(owner, purchaseId, capped, isStopped);
          await gates.freeFor(purchaseId, { paying: true });
          op = requireLive(owner, purchaseId, capped, isStopped);
          if (asked.has(purchaseId)) throw new ShortCircuit(mapPurchaseView(op, { historyMark, clientResult: new OperationError('approval_write_spent', 'approval_write_spent') }));
          const card = payQuestionCard(op, limitOs);
          asked.add(purchaseId);
          const runPage = () => page.showDecisionPage({ card, expiresAt: capped });
          let answer, pageError;
          try { answer = await (whileAsking ? whileAsking(operationId, runPage) : runPage()); } catch (error) { pageError = error; }
          if (pageError || answer !== 'approved') {
            const reason = pageError ? codeOf(pageError) : (answer === 'declined' ? 'approval_declined' : answer === 'expired' ? 'approval_expired' : 'buyer_operation_refused');
            throw new ShortCircuit(await endBeforeHandoff(owner, purchaseId, operationId, reason, markLocal));
          }
          op = requireLive(owner, purchaseId, capped, isStopped);
          try {
            demand(op.termsHash === card.digest, 'approval_prompt_mismatch');
            if (rollover) await rollover({ owner });
            op = requireLive(owner, purchaseId, capped, isStopped);
            await checkPayBudget(owner, purchaseId, op);
          } catch (error) { throw new ShortCircuit(mapPurchaseView(readers.operation(purchaseId), { historyMark, clientResult: error })); }
          requireLive(owner, purchaseId, capped, isStopped);
          const challengeMark = markLocal();
          let rawChallenge;
          try { rawChallenge = await service.issueApprovalChallenge({ operationId, token: readers.token(purchaseId), address: op.terms.buyer.wallet }); } catch (error) {
            const after = readers.operation(purchaseId);
            if (after?.status === 'terms_changed') throw new ShortCircuit(await endBeforeHandoff(owner, purchaseId, operationId, 'terms_changed', markLocal));
            throw new ShortCircuit(mapPurchaseView(after, { historyMark: challengeMark, clientResult: error }));
          }
          const { challenge, message, challengeId } = parseChallenge(rawChallenge);
          op = requireLive(owner, purchaseId, capped, isStopped);
          const firstRaw = journal.approvalView(owner).approvals[purchaseId]?.[1]?.binding;
          demand(typeof firstRaw === 'string', 'approval_binding_missing');
          const { buyer, seller, listingPin, jobId, address } = JSON.parse(firstRaw);
          await guard.recordApproval2(owner, approvalBinding({
            approval: 2,
            binding: { purchaseId, operationId, buyer, seller, listingPin, jobId, address, expiresAt: capped, priceOs: op.terms.price.amountOs, payee: op.terms.seller.payee, feeCeilingOs: limitOs, challenge },
          }));
          state = { limitOs, challenge, challengeMessage: message, challengeId, capped, address, isStopped, recordedApproval2: true };
          return { operation: readers.operation(purchaseId) };
        },
        async work({ owner, wallet, token, markHistory }) {
          const { limitOs, challenge, challengeMessage, challengeId, capped, address, isStopped } = state;
          const pass1 = await wallet.runStep(async () => {
            requireLive(owner, purchaseId, capped, isStopped);
            await guard.expect(owner, { purchaseId, approval: 2, kind: 'approval-proof', operationId, walletRequest: { method: 'sign', address, message: challengeMessage }, material: { challengeFields: challenge } });
            const signed = await wallet.request({ method: 'sign', params: [challengeMessage] });
            demand(signed?.success === true && isHex128(signed?.data?.signature), 'bad_signature');
            requireLive(owner, purchaseId, capped, isStopped);
            const approveMark = markHistory();
            let handoff;
            try { handoff = await service.approve({ operationId, token, challengeId, signature: '0x' + signed.data.signature }); } catch (error) {
              return { done: mapPurchaseView(readers.operation(purchaseId), { historyMark: approveMark, clientResult: error }) };
            }
            if (!handoff?.payload) {
              const after = readers.operation(purchaseId);
              if (after?.status === 'terms_changed') return { done: await endBeforeHandoff(owner, purchaseId, operationId, 'terms_changed', markHistory) };
              const code = handoff?.refused ?? 'buyer_operation_refused';
              return { done: mapPurchaseView(after, { historyMark: approveMark, clientResult: new OperationError(code, code) }) };
            }
            await bindPaymentStage(owner, purchaseId, operationId);
            if (handoff.paymentFeeCeilingOs !== limitOs) return { refuseBound: 'purchase_composition_invalid' };
            return { payload: handoff.payload };
          });
          if (pass1.done) return pass1.done;
          if (pass1.refuseBound) return boundDecisionRefused(owner, purchaseId, operationId, pass1.refuseBound, markHistory);

          const request = deepFreeze({ method: 'sendTransaction', params: [pass1.payload] });
          const chargedOs = await savedPurchases.getCharge(purchaseId, { owner });
          let permit, approvedPreview;
          for (let round = 1, previousCard = null, previousContent = null; ; round++) {
            try {
              requireLive(owner, purchaseId, capped, isStopped);
              if (round > 1 && journal.approvalView(owner).useIntents[purchaseId]?.[PAY_SLOT]?.writeState !== 'approved') return mapPurchaseView(readers.operation(purchaseId));
              const preview = await wallet.preparePaidWrite(request, { feeCeilingOs: limitOs }), current = readers.operation(purchaseId), details = preview?.content?.content;
              demand(details?.amountOs === current.terms.price.amountOs && details?.to === current.terms.seller.payee, 'approval_material_invalid');
              if (round > 1) {
                let sameWrite = false;
                try { sameWrite = repeatsPreview('payment', previousContent, preview.content); } catch { sameWrite = false; }
                demand(sameWrite, 'approval_write_spent');
              }
              const baseCard = paymentWriteCard({ purchaseId, operationId, content: preview.content, feeCeilingOs: limitOs, chargedOs });
              const shownCard = previousCard ? renewedApprovalCard(previousCard, baseCard) : baseCard;
              const answer = await page.showDecisionPage({ card: shownCard, expiresAt: capped });
              demand(answer === 'approved', answer === 'declined' ? 'approval_declined' : answer === 'expired' ? 'approval_expired' : 'buyer_operation_refused');
              assertShownText(shownCard, canonicalize(preview.content));
              requireLive(owner, purchaseId, capped, isStopped);
              const material = { transactionSummary: { from: details.from, to: details.to, amountOs: details.amountOs, network: details.network, networkBinding: details.networkBinding }, feeCeilingOs: limitOs };
              const writeInput = { purchaseId, ...PAY_WRITE, operationId, content: preview.content, material, originalRequest: request };
              await (round === 1 ? guard.recordPreparedWrite(owner, writeInput) : guard.refreshPreparedWrite(owner, writeInput));
              requireLive(owner, purchaseId, capped, isStopped);
              try { permit = await wallet.authorizePaidWrite(preview.prepared, preview.content); approvedPreview = preview; break; } catch (authErr) {
                if (authErr?.code === 'paid_approval_stale' && round < MAX_PAYMENT_PAGES) {
                  if (journal.approvalView(owner).useIntents[purchaseId]?.[PAY_SLOT]?.writeState !== 'approved') return mapPurchaseView(readers.operation(purchaseId));
                  previousCard = shownCard; previousContent = preview.content; continue;
                }
                throw authErr;
              }
            } catch (error) { return boundDecisionRefused(owner, purchaseId, operationId, codeOf(error), markHistory); }
          }

          let sendAnswer = null, sendError = null, claimDone = false, preSendView = null;
          await wallet.runStep(async () => {
            requireLive(owner, purchaseId, capped, isStopped);
            try { await guard.claimPreparedWrite(owner, { purchaseId, ...PAY_WRITE, operationId }); claimDone = true; } catch (error) {
              if (error?.code === 'purchase_journal_active_holder_invalid') { await gates.freeFor(purchaseId, { paying: true }); throw error; }
              if (error?.code === 'approval_write_issued' || error?.code === 'purchase_journal_commit_uncertain') {
                claimDone = true; preSendView = mapPurchaseView(readers.operation(purchaseId), { historyMark: markHistory(), clientResult: error }); return;
              }
              throw error;
            }
            const op = readers.operation(purchaseId), { terms: t } = op, details = approvedPreview.content.content;
            if (details.from !== t.buyer.wallet || details.network !== t.network || details.networkBinding?.chainIdentity !== t.domain.chainIdentity) {
              preSendView = mapPurchaseView(op, { historyMark: markHistory(), clientResult: new OperationError('wallet_lane_mismatch', 'wallet_lane_mismatch') }); return;
            }
            const laneMark = markHistory();
            let laneRes;
            try {
              requireLive(owner, purchaseId, capped, isStopped);
              laneRes = await service.nativePaymentLane({ operationId, token, key: JSON.stringify([t.network, t.domain.chainIdentity, t.buyer.wallet]) });
            } catch (error) { preSendView = mapPurchaseView(readers.operation(purchaseId), { historyMark: laneMark, clientResult: error }); return; }
            const anchor = op.state?.protocol?.agreement?.anchorReceipt, rec = laneRes?.record;
            if (!(rec?.stage === 'broadcast-accepted' && rec.hash === anchor?.transactionRef?.value && Number.isSafeInteger(rec.nonce) && rec.nonce > 0 && String(rec.nonce) === String(anchor?.nonce))) {
              preSendView = mapPurchaseView(readers.operation(purchaseId), { historyMark: laneMark, clientResult: new OperationError('wallet_fenced', 'wallet_fenced') }); return;
            }
            const sendMark = markHistory();
            try {
              requireLive(owner, purchaseId, capped, isStopped);
              if (guard.finalCheck({ phase: 'sign' }) !== undefined) refuse('purchase_composition_invalid');
              sendAnswer = await wallet.request(request, { paidApproval: permit });
            } catch (error) {
              sendError = error;
              if (isStopped?.() || ['writes_stopped', 'approval_expired', 'seller_delegation_expired'].includes(error?.code)) {
                preSendView = mapPurchaseView(readers.operation(purchaseId), { historyMark: sendMark, clientResult: error }); return;
              }
            }
          });
          if (preSendView) return { paymentClaimed: claimDone, view: preSendView };
          return { paymentClaimed: true, view: await reportAndRecheck({ owner, purchaseId, operationId, token, sendAnswer, sendError, deadlineAt: capped, isStopped, markHistory }) };
        },
      });
    } catch (error) {
      if (error instanceof ShortCircuit) return error.view;
      if (error?.code === 'purchase_wallet_blocked' || error?.code === 'purchase_journal_active_holder_invalid') throw error;
      if (state?.recordedApproval2) return mapPurchaseView(readers.operation(purchaseId), { historyMark: historyLength(readers, purchaseId), clientResult: error });
      throw error;
    }
  }
  return Object.freeze({ pay });
}
