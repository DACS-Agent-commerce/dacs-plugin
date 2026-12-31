// The buyer's purchase flow: a new purchase up to its first approval, the frame that every later step runs in, and the view of a saved
// purchase. Only `buy` starts a purchase, and it refuses while purchases are held.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { canonicalize, CREATE_STORAGE_RESERVE_OS, OperationError, PAID_WRITE_FEE_CEILING_OS, readAnchorReservedWriteId } from '@kynesyslabs/dacs-client';
import { STDIO_PURCHASE_ACTIVATION } from './activation.mjs';
import { operationIsOver, purchaseRecords } from './approval-records.mjs';
import { savedApprovalSection, withMoved } from './journal.mjs';
import { createPayDriver } from './engine-pay.mjs';
import { reservationParts } from './fees.mjs';
import { projectBuyerListing } from './listing.mjs';
import { CAN_CONTINUE, DELIVERY_LINK_ENDED, DELIVERY_REFUSED, DELIVERY_REQUEST_REFUSED, deliveryAdvice, earlierAttemptsOf, endingOf, FEE_CHANGED_TEXT, hasPaymentBinding, HEIGHT_REFUSED_TEXT, HELD_HANDOFF_TEXT, HELD_HANDOFF_UNREADABLE_TEXT, isClientAnswer, isOwnCheck, KEPT, limitRefusal, markDuplicateListing, nameKept, nameOpenStart, NEW_LINK, ORDER_RECORDED, ORDER_UNCONFIRMED, outcomeOf, PAGE_ENDED, PAID_CALL_FAILED, PAID_CALL_STOPPED, plainRefusal, sayOpenDecision, sayStart, toolRefusal, UNSENT_ENDED, UNSENT_TEXTS, UNSIGNED_PAYMENT_TEXT, withKept } from './outcomes.mjs';
import { anchorCreateCard, assertShownText, HELD_HANDOFF_LABEL, HELD_HANDOFF_UNREADABLE_LABEL, openPaidOrderCard, pageAnswer, pageFailure, paidWriteLines, purchaseLabels, renewedApprovalCard, stopGuard, untrustedRows, wholeTextRows } from './page.mjs';
import { isClaimRefusal, withClaimMark } from './claim-mark.mjs';
import { createPurchaseGates, purchaseInput } from './purchase-gates.mjs';
import { firstPurchaseKey, isPurchaseId } from './purchase-id.mjs';
import { deliveryDue, deliveryPending, deliveryRefused, deliveryRequestRefused } from './delivery-readback.mjs';
import { canReadIssuance, PAYMENT_OUT, PURCHASE_FINISHED_STATUSES, PURCHASE_HANDOFF_TTL_MS, PURCHASE_SERVICE_MEMBERS, stoppedDelivery } from './purchase-store.mjs';
import { isEntryIssued, noneGivenOut } from './reservation-lane.mjs';
import { carryRefusalProof, isPaymentHash, isSellerAnswer, markRefusalProof } from './seller-output.mjs';
import { createStartResume } from './start-resume.mjs';

const refuse = (code, message = code, details) => { throw new OperationError(code, message, details && Object.freeze(details)); };
const demand = (condition, code) => { if (!condition) refuse(code); };
const isObject = value => value !== null && typeof value === 'object', isAmount = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const areFunctions = (...members) => members.every(member => typeof member === 'function');
const needFunctions = (...members) => demand(areFunctions(...members), 'buyer_operation_refused');
/** The saved history of a purchase, or null when it cannot be read. */
const historyOf = (readers, purchaseId) => { try { const history = readers.history(purchaseId); return Array.isArray(history) ? history : null; } catch { return null; } };

/** A deadline that passed before the first page could be answered. Only this ends the purchase it belongs to: a page that fails for another reason does not. */
class DeadlineRefused extends OperationError {}
class FirstApprovalExpired extends OperationError {}
function decisionDeadlineMs(expiresAt, clock) {
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) throw new DeadlineRefused('approval_expiry_invalid', 'approval_expiry_invalid');
  if (expiresAt <= clock.now()) throw new DeadlineRefused('approval_expired', 'approval_expired');
  return expiresAt;
}
/** The saved end of the time to answer, in milliseconds, or NaN. */
const approvalDeadlineMs = ({ expiresAt }) => typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
/** The Agreement's own deadline in milliseconds, or NaN when not present yet. */
function agreementDeadlineMs(operation) {
  const p = operation?.state?.protocol;
  const d = p?.agreement?.artifact?.terms?.deadline ?? p?.planned?.draft?.terms?.deadline
    ?? (Number.isSafeInteger(p?.challengeScope?.generatedAt) && Number.isSafeInteger(p?.listing?.terms?.deadlineSecAfterCommit)
      ? p.challengeScope.generatedAt + p.listing.terms.deadlineSecAfterCommit * 1000 : NaN);
  return Number.isSafeInteger(d) && d > 0 ? d : NaN;
}
const stepDeadlineOf = operation => {
  const a = approvalDeadlineMs(operation), g = agreementDeadlineMs(operation);
  return Number.isSafeInteger(g) ? Math.min(a, g) : a;
};

const isPairs = rows => Array.isArray(rows) && rows.every(row => Array.isArray(row) && row.length === 2 && row.every(part => typeof part === 'string'));
const isCard = card => typeof card?.headline === 'string' && typeof card.digest === 'string' && isPairs(card.rows) && (card.untrusted === undefined || isPairs(card.untrusted));
const orRefuse = (run, refusal) => { try { return run(); } catch (error) { throw refusal(error); } };
const orElse = (run, other) => { try { return run(); } catch { return other; } };
/** How often a read that a stop has to end looks for that stop. */
const STOP_LOOK_MS = 100;
const noTerminal = () => new OperationError('approval_terminal_unavailable', 'approval_terminal_unavailable');

/**
 * Ask a person about one `{card, expiresAt}` on a page of its own and resolve 'approved', 'declined' or 'expired'. Everything else, a stop
 * included, refuses. The receiver holds `{page, terminal, guards, clock}`. The link goes to the terminal once and works only after that.
 * When `preacquiredLease` is supplied, it is used instead of acquiring a second lease and closed here on every exit.
 */
export async function showDecisionPage(request, preacquiredLease) {
  const { page, terminal, guards, clock } = this;
  let expiresAt;
  try {
    expiresAt = decisionDeadlineMs(request?.expiresAt, clock);
    if (!isCard(request?.card)) refuse('buyer_operation_refused');
  } catch (error) {
    if (preacquiredLease) orElse(() => preacquiredLease.close());
    throw error;
  }
  const { card } = request;
  const lease = preacquiredLease ?? orRefuse(() => terminal.acquire(), noTerminal);
  let handle, answer, failure;
  try {
    try { handle = await page.prepare({ card, expiresAt, stopped: stopGuard(() => guards.effectsStopped()) }); } catch (error) { throw pageFailure(error); }
    orRefuse(() => lease.write(`\n${handle.url}\n`), noTerminal);
    orRefuse(() => handle.activate(), pageFailure);
    answer = await pageAnswer(handle.decision);
  } catch (error) { failure = error; }
  // A cancelled question rejects later, when nobody waits for it.
  Promise.resolve(handle?.decision).catch(() => {});
  for (const release of [() => handle?.cancel(), () => lease.close()]) {
    try { release(); } catch { failure ??= new OperationError('buyer_operation_refused', 'buyer_operation_refused'); }
  }
  if (failure) throw failure;
  return answer;
}

/**
 * Build `runStepFrame`, which runs one later step of a purchase under one wallet lock. It checks the saved purchase, the payee and the
 * wallet before anything else of the step, registers the reserved stages, opens the guard's step and the wallet, and closes them in
 * reverse whatever happens. A failure is passed on as it is and nothing is tried again. With `unopened(error, historyMark)` a wallet that does
 * not open is no failure of the step: its answer takes the place of the work's, and `afterCleanup` runs as after any work.
 */
export function createStepFrame({ readers, walletFor, guard, lane, reconciliation, journal, clock, gates }) {
  needFunctions(gates?.agreement, gates?.payee, gates?.freeFor);
  return async function runStepFrame({ purchaseId, operationId, priceOs, stages, deadlineAt, approval, preflight, rollover, record, work, afterPreflight, afterCleanup, unopened }) {
    const isRenewalPage = !stages.length && afterPreflight !== undefined, markHistory = () => historyOf(readers, purchaseId)?.length ?? null;
    needFunctions(...(isRenewalPage ? [afterPreflight] : [record, work]), ...[afterCleanup, unopened].filter(given => given !== undefined));
    if (!stages.length && !isRenewalPage && approval !== 'R') refuse('purchase_reservation_invalid');
    return journal.withLock(async owner => {
      await reconciliation.requireReconciled(purchaseId);
      const historyMark = markHistory(), current = readers.operation(purchaseId);
      gates.agreement(current);
      if (stages.length || approval === 'R') {
        gates.payee(current);
        await gates.freeFor(purchaseId, { paying: approval !== 1 });
      }
      const until = preflight ? Math.min(deadlineAt, preflight({ operation: readers.operation(purchaseId), deadlineAt, now: clock.now() }).deadlineAt) : deadlineAt;
      if (rollover) await rollover({ owner });
      if (isRenewalPage) return afterPreflight({ owner, operation: readers.operation(purchaseId), now: clock.now(), historyMark });
      const operation = (await record({ owner, operation: readers.operation(purchaseId), approval, historyMark }))?.operation;
      if (operation?.id !== purchaseId) refuse('buyer_operation_refused');

      const step = { purchaseId, operationId, deadlineAt: until, approval }, releases = [], failures = [];
      let result;
      try {
        if (stages.length) {
          for (const stage of stages) await lane.coverage({ purchaseId, stage });
          const registration = await lane.registerStep(owner, { operationId, purchaseId, stages });
          releases.unshift(() => registration.release());
          step.stillCovers = stage => registration.stillCovers(stage);
        }
        const guarded = guard.beginStep(owner, { ...step });
        releases.unshift(() => guarded.end());
        let wallet, isOpen = false;
        try { wallet = await walletFor(owner, { ...step, priceOs, stages }); isOpen = true; } catch (error) {
          if (!unopened) throw error;
          result = unopened(error, historyMark);
        }
        if (isOpen) {
          releases.unshift(() => wallet.close());
          result = await work({ owner, wallet, operation, token: readers.token(purchaseId), historyMark, markHistory });
        }
      } catch (error) { failures.push(error); }
      for (const release of releases) try { await release(); } catch (error) { failures.push(error); }
      if (failures.length) throw failures[0];

      if (afterCleanup) {
        const needOwner = () => { if (!journal.isLive(owner)) refuse('purchase_lane_owner_required'); };
        needOwner();
        await afterCleanup({ owner, result });
        needOwner();
      }
      if (isClaimRefusal(result?.clientResult)) throw result.clientResult;
      return result;
    });
  };
}

const GO_ON = CAN_CONTINUE ? 'resume' : 'none';
const REAPPROVE = 'session_gone_reapprove', STOPPED = 'writes_stopped';
/** Protocol stages whose saved `delivery` the installed client treats as current (`protocolView` in protocol-purchases.mjs). */
const DELIVERY_STAGES = new Set(['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'bundle-rejected']);
const pickDeliveryRef = ref => {
  if (!isObject(ref) || Array.isArray(ref)) return ref;
  const { anchor, contentHash } = ref;
  return Object.freeze({
    ...(anchor !== undefined && { anchor: isObject(anchor) && !Array.isArray(anchor)
      ? Object.freeze({ ...(anchor.kind !== undefined && { kind: anchor.kind }), ...(anchor.locator !== undefined && { locator: anchor.locator }) })
      : anchor }),
    ...(contentHash !== undefined && { contentHash }),
  });
};
/** The current saved delivery projection, or undefined when none is saved at a delivery stage. */
function savedDeliveryOf(protocol) {
  const raw = protocol?.delivery;
  if (!DELIVERY_STAGES.has(protocol?.stage) || raw === undefined || raw === null) return undefined;
  if (!isObject(raw) || Array.isArray(raw)) return raw;
  const { status, fulfilmentId, deliverableRef, payloadHash, report } = raw;
  const shownStatus = status === 'delivered' && protocol.stage === 'delivery-ready' ? 'delivery-ready' : status;
  return Object.freeze({
    ...(shownStatus !== undefined && { status: shownStatus }),
    ...(fulfilmentId !== undefined && { fulfilmentId }),
    ...(deliverableRef !== undefined && { deliverableRef: pickDeliveryRef(deliverableRef) }),
    ...(payloadHash !== undefined && { payloadHash }),
    ...(report !== undefined && { report }),
  });
}
/**
 * Build `mapPurchaseView(operation, {historyMark, clientResult})`. With `clientResult`, a client's answer or error or a caller's
 * `{code, message}`, the view says what it means. `historyMark` is the history length right before that request. Without it the view says only
 * what the saved purchase proves, including a final payment refusal from the seller. A `message` is the caller's own fixed text, never an error's.
 * With `isEnding` the view says what the answer means once the purchase has ended. With `isHeldBack` a stop kept the call from ending the purchase
 * or freeing its amounts: the view then says that stop, also while the records of the purchase don't match, because the next call goes on.
 */
export function createPurchaseViewMapper({ readers, guard, guards, clock, handoffTtlMs, outcomeOf, heldStep, hasPaymentBinding: boundOf }) {
  needFunctions(heldStep);
  return function mapPurchaseView(operation, { historyMark, clientResult: result, isEnding = false, isHeldBack = false, paymentBound } = {}) {
    const clientResult = isHeldBack ? { code: STOPPED } : result;
    const { id: purchaseId, status, createdAt } = operation, protocol = operation.state?.protocol ?? {}, history = historyOf(readers, purchaseId);
    const whole = earlierAttemptsOf(history), isUntouched = !whole.possibleDispatch, isAgreeing = status === 'agreement_pending';
    // Whatever is not one of the client's own answers, also a plain error of the approval guard, does not prove that nothing left when
    // the history shows more, also after the mark.
    const isLocal = clientResult !== undefined && !isClientAnswer(clientResult);
    const retained = history?.findLast(entry => typeof entry?.data?.code === 'string' && !isSellerAnswer(entry.data))?.data.code;
    const isRenewed = () => {
      try {
        const { open, expiresAt, sessionPublicKey } = guard.reapproval(purchaseId);
        return open === true && expiresAt > clock.now() && sessionPublicKey === protocol.sessionDelegation.payload.sessionPublicKey;
      } catch { return false; }
    };
    const reapprovalRequired = retained === REAPPROVE, reapprovalClosed = clientResult?.code === REAPPROVE || (reapprovalRequired && !isRenewed());
    const handoffEnd = Date.parse(createdAt) + handoffTtlMs;
    const isEnded = isEnding || operationIsOver(operation);
    const step = isHeldBack ? null : heldStep(purchaseId);
    const answered = outcomeOf(clientResult ?? { code: reapprovalRequired && !reapprovalClosed ? undefined : retained }, {
      earlierAttempts: isLocal && !isUntouched ? whole : earlierAttemptsOf(history, historyMark),
      context: { knownPurchase: true, purchaseEnded: isEnded, handoffExpired: Number.isSafeInteger(handoffEnd) && clock.now() >= handoffEnd, recordedSuspension: protocol.sellerSuspension ?? stoppedDelivery(operation, () => history),
        reapprovalRequired, reapprovalClosed, stopReason: clientResult && guards.effectsStoppedReason(), heldStep: step },
    });
    const kept = (cls, code, retry, transportInvoked = isUntouched ? false : null) => Object.freeze({ class: cls, code, retry, transportInvoked });
    const rejected = deliveryRefused(operation), linkEnded = deliveryPending(operation) && (operation.linkEnded === true || readers.linkEnded?.(purchaseId));
    const deliveryReason = rejected ? DELIVERY_REFUSED : linkEnded ? DELIVERY_LINK_ENDED
      : deliveryRequestRefused(operation) ? DELIVERY_REQUEST_REFUSED : null;
    const savedOutcome = () => {
      if (linkEnded || deliveryReason === DELIVERY_REQUEST_REFUSED) return kept('unknown', status, 'none');
      if (rejected) return kept('refused', 'buyer_operation_refused', 'none', true);
      if (isEnded) return protocol.stage === 'completed' && status === 'settled_verified' ? kept('result', status, 'none', true) : kept('readback-only', status, 'none');
      if (answered.class === 'suspended') return answered;
      if (answered.class === 'readback-only') return answered;
      return kept(isAgreeing && isUntouched && approvalDeadlineMs(operation) > clock.now() ? 'progress' : 'unknown', isAgreeing ? 'purchase_in_progress' : status, 'resume');
    };
    const isUnmatched = answered.class === 'held' && answered.code === 'purchase_held_unmatched' && answered.transportInvoked === null;
    const isStoppedAnswer = Boolean(clientResult && answered.code === 'writes_stopped');
    const cancelledHandoff = !isUnmatched && !isStoppedAnswer && status === 'cancelled' && !protocol.nativePaymentLaneIssued
      && Array.isArray(history) && history.some(row => row?.type === 'payment_handoff');
    if (cancelledHandoff && paymentBound === undefined) paymentBound = boundOf?.(purchaseId);
    const heldHandoff = cancelledHandoff && (paymentBound === false || paymentBound === null || step === 'payment-readback-unavailable');
    const pendingEnd = canReadIssuance && protocol.agreement?.anchorReceipt && clientResult?.code === UNPROVEN;
    const ending = heldHandoff || isUnmatched || pendingEnd || isStoppedAnswer ? null : endingOf(operation, history);
    const meant = heldHandoff ? kept('unknown', status, 'none', null) : isUnmatched ? answered : ending ? kept('readback-only', ending.code, 'none') : clientResult ? answered : savedOutcome();
    // Continuing is offered only while `CAN_CONTINUE` says so, and a new purchase only once this one has ended for good. Of an open one the rest can only be continued.
    const canBuyAgain = isEnding || [...ENDED, 'terms_changed'].includes(status), retry = meant.retry === 'explicit-new' && !canBuyAgain ? isEnded ? 'none' : 'resume' : meant.retry;
    const outcome = Object.freeze({ ...meant, retry: retry === 'resume' && !CAN_CONTINUE ? 'none' : retry });
    const isUnpaidOrder = ending?.code === 'order_recorded_never_paid', labels = purchaseLabels(operation);
    const given = clientResult instanceof Error ? undefined : clientResult?.message;
    const savedDeliveryReason = !isUnmatched && !clientResult && deliveryReason;
    const transactionHash = savedDeliveryReason && history?.findLast(entry => entry?.type === 'settled_verified')?.data?.txHash;
    const deliveryMessage = savedDeliveryReason ? deliveryAdvice(savedDeliveryReason, transactionHash)
      : deliveryReason && clientResult && isLocal && typeof given !== 'string'
        ? outcome.code === STOPPED ? PAID_CALL_STOPPED : PAID_CALL_FAILED : null;
    const approval1Approved = Boolean(protocol.sessionBegin?.body || protocol.sessionDelegation || protocol.planned);
    const canCarry = outcome.class === 'refused' && isUntouched && !approval1Approved && outcome.transportInvoked === false;
    const delivery = savedDeliveryOf(protocol);
    const view = Object.freeze({
      purchaseId, outcome, status: isUnpaidOrder ? ending.code : status, stage: protocol.stage ?? null,
      approvals: Object.freeze({ 1: approval1Approved ? 'approved' : isAgreeing ? 'open' : 'none',
        2: protocol.nativePaymentLaneIssued === true ? 'approved' : status === 'awaiting_approval' ? 'open' : 'none' }),
      labels: heldHandoff ? Object.freeze({ ...labels, status: paymentBound === null ? HELD_HANDOFF_UNREADABLE_LABEL : HELD_HANDOFF_LABEL }) : isUnpaidOrder ? Object.freeze({ ...labels, status: ending.text }) : labels,
      next: outcome.retry !== 'resume' ? 'none' : reapprovalClosed && outcome.class !== 'suspended' ? 're-approve' : 'resume',
      message: heldHandoff ? paymentBound === null ? HELD_HANDOFF_UNREADABLE_TEXT : HELD_HANDOFF_TEXT : isUnmatched ? plainRefusal('purchase_held_unmatched') : deliveryMessage ?? (typeof given === 'string' ? given : ending?.text ?? (canCarry ? toolRefusal(clientResult).message : null) ?? null),
      ...(isPaymentHash(transactionHash) && { transactionHash }),
      ...(delivery !== undefined && { delivery }),
    });
    return canCarry && !ending && typeof given !== 'string' ? carryRefusalProof(view, clientResult) : view;
  };
}

const MISUSED = 'purchase_composition_invalid', CHANGED = 'anchor_request_changed', NO_PERMIT = 'anchor_permit_unavailable', JOURNAL_LANE = ['get', 'put', 'withWalletLock'];
/** The CREATE of the Agreement record among the approvals, and the place of its saved request. */
const ANCHOR_WRITE = Object.freeze({ approval: 1, kind: 'anchor-create' }), ANCHOR_SLOT = '1:anchor-create';

/** The saved purchase as the client leaves it when it saves its own claim of the CREATE, between the permit and the wallet request. */
const claimedText = ({ state: { protocol, ...state }, ...operation }, { updatedAt }) => canonicalize({ ...operation, updatedAt, state: { ...state,
  protocol: { ...protocol, walletAnchorClaimed: true, revision: (protocol.revision ?? 0) + 1, progressGeneration: (protocol.progressGeneration ?? 0) + 1 } } });

/**
 * The buyer's side of the one paid write of a Start, the CREATE of its Agreement record. The client's wallet bridge takes
 * `obtainPaidWritePermit` and `requestWallet` from here. They work only inside `withStep(scope, work)`, in one locked step of one purchase:
 * - runPass(1, run) captures the exact CREATE that the client would send, with its fee limit, and gives no permit. captured(), feeCeilingOs()
 *   and paidMembers() then hold it, its limit and the two functions that preview and permit it.
 * - arm({prepared, content}) hands over one preview that the buyer approved. Only the next runPass(n, run) uses it, whatever comes of it: for
 *   the same request, limit, charge and purchase it gets the permit, claims the approval and lets the wallet be asked once.
 * - sendResult() is {claim, refusal} of the last pass. Unless the claim is 'none', the CREATE must not be sent again. It may be
 *   out, except while its saved state is still `claimed`: `issued` is saved before the first request.
 * Outside the live step and pass everything refuses purchase_composition_invalid.
 */
export function createAnchorPermitPort({ feeCeilingOs, bridgeWalletFactory, getPublicAccount, getWriteProfile } = {}) {
  demand(feeCeilingOs === PAID_WRITE_FEE_CEILING_OS && areFunctions(bridgeWalletFactory, getPublicAccount, getWriteProfile), MISUSED);
  const steps = new AsyncLocalStorage(), passes = new AsyncLocalStorage();
  function liveStep() {
    const step = steps.getStore();
    demand(step?.isLive, MISUSED);
    return step;
  }
  /** The running pass of a step. Work left over from an ended pass or step gets none. */
  function livePass(step) {
    const pass = passes.getStore();
    demand(step.isLive && pass?.isLive && step.pass === pass, MISUSED);
    return pass;
  }
  /** The saved purchase of this CREATE, read now. */
  function savedFor(step, { params: [{ jobId }] }) {
    let operation = null;
    try { operation = step.readOperation(); } catch { /* refused below */ }
    demand(jobId && operation?.id === step.operationId && operation.status === 'agreement_pending' && operation.state?.protocol?.walletAnchor?.jobId === jobId
      && operation.terms?.protocol?.jobId === jobId, CHANGED);
    return operation;
  }

  function capture(step, request, { preparePaidWrite, authorizePaidWrite, feeCeilingOs: limitOs }) {
    demand(isObject(request?.params?.[0]?.transaction?.content?.data?.[1]) && areFunctions(preparePaidWrite, authorizePaidWrite)
      && isAmount(limitOs) && BigInt(limitOs) <= BigInt(feeCeilingOs), MISUSED);
    step.captured = { request, limitOs, paid: Object.freeze({ preparePaidWrite, authorizePaidWrite }) };
  }
  async function permitOnce(step, pass, request, members) {
    const { armed, captured: { request: approved, paid }, owner, purchaseId, operationId } = step, { sent } = pass;
    step.armed = null;
    demand(armed, NO_PERMIT);
    demand(canonicalize(request) === canonicalize(approved) && Object.keys(paid).every(name => members[name] === paid[name]), CHANGED);
    if (members.feeCeilingOs !== armed.limitOs) {
      // The client binds the limit to its request, so the next preview needs this new one.
      capture(step, request, members);
      refuse('anchor_fee_changed');
    }
    savedFor(step, request);
    demand(await step.readCharge() === armed.content.content.debit.totalOs, CHANGED);
    const permit = await paid.authorizePaidWrite(armed.prepared, armed.content);
    livePass(step);
    savedFor(step, request);
    sent.claim = 'unknown';
    try { await step.guard.claimPreparedWrite(owner, { purchaseId, ...ANCHOR_WRITE, operationId }); } catch (error) {
      // After a coded refusal the saved approval says whether it was claimed.
      if (typeof error?.code === 'string') sent.claim = 'none';
      throw error;
    }
    sent.claim = 'issued';
    livePass(step);
    step.pending = { request, permit, saved: JSON.parse(canonicalize(savedFor(step, request))) };
    return permit;
  }
  async function obtainPaidWritePermit(request, members) {
    const step = liveStep(), pass = livePass(step);
    try {
      if (pass.number > 1) return await permitOnce(step, pass, request, members);
      capture(step, request, members);
      return refuse('anchor_content_approval_required');
    } catch (error) { pass.sent.refusal = error; throw error; }
  }

  function openFacade(step) {
    // One wallet view serves every bridge of the step. Its journal is the one of the newest bridge, which knows the limit of its submission.
    const forward = name => (...args) => { demand(step.isLive, MISUSED); return step.journal[name](...args); };
    const view = bridgeWalletFactory({ anchorJournal: Object.freeze(Object.fromEntries(JOURNAL_LANE.map(name => [name, forward(name)]))) });
    demand(areFunctions(view?.preparePaidWrite, view?.authorizePaidWrite, view?.request), MISUSED);
    function request(asked, options) {
      const { sent } = livePass(step), { pending } = step;
      step.pending = null;
      try {
        demand(pending && pending.permit === options?.paidApproval, NO_PERMIT);
        demand(asked === pending.request, CHANGED);
        demand(getPublicAccount()?.address, MISUSED);
        const now = savedFor(step, asked);
        demand(canonicalize(now) === claimedText(pending.saved, now), CHANGED);
        demand(step.guard.finalCheck({ phase: 'sign' }) === undefined, MISUSED);
      } catch (error) { sent.refusal = error; throw error; }
      // Nothing may be awaited between the last check and the wallet.
      return view.request(asked, options);
    }
    return Object.freeze({ getPublicAccount, getWriteProfile, preparePaidWrite: (...args) => view.preparePaidWrite(...args), authorizePaidWrite: (...args) => view.authorizePaidWrite(...args), request });
  }
  function requestWallet(input) {
    const step = liveStep(), journal = input?.anchorJournal;
    demand(isObject(journal) && areFunctions(...JOURNAL_LANE.map(name => journal[name])), MISUSED);
    step.journal = journal;
    if (step.facade === undefined) {
      step.facade = null;
      step.facade = openFacade(step);
    }
    demand(step.facade, MISUSED);
    return step.facade;
  }

  async function runPass(step, number, run) {
    const { armed } = step;
    demand(step.isLive && !step.pass && number === step.last + 1, MISUSED);
    demand(number === 1 || armed, NO_PERMIT);
    const pass = { number, isLive: false, sent: { claim: 'none', refusal: null } };
    Object.assign(step, { last: number, pass, sent: pass.sent });
    const inside = async () => { pass.isLive = true; try { return await passes.run(pass, run); } finally { pass.isLive = false; } };
    try { return await (number === 1 ? step.wallet.runStep(inside) : step.wallet.runStep(inside, { feeCeilingOs: armed.limitOs })); } finally {
      Object.assign(step, { pass: null, armed: null, pending: null });
    }
  }
  async function withStep({ owner, purchaseId, operationId, approval, stage, wallet, guard, readOperation, readCharge } = {}, work) {
    demand(owner && purchaseId && operationId && approval === ANCHOR_WRITE.approval && stage === 'anchor'
      && areFunctions(wallet?.runStep, guard?.finalCheck, guard?.claimPreparedWrite, readOperation, readCharge, work), MISUSED);
    const step = { owner, purchaseId, operationId, wallet, guard, readOperation, readCharge, isLive: true, last: 0 };
    const between = () => { demand(step.isLive && !step.pass && step.captured, MISUSED); return step.captured; };
    const handle = Object.freeze({
      runPass: (number, run) => runPass(step, number, run), captured: () => step.captured?.request ?? null, feeCeilingOs: () => between().limitOs, paidMembers: () => between().paid,
      arm({ prepared, content } = {}) { step.armed = { prepared, content, limitOs: between().limitOs }; }, sendResult: () => ({ ...step.sent }),
    });
    try { return await steps.run(step, () => work(handle)); } finally {
      Object.assign(step, { isLive: false, pass: null, captured: null, armed: null, pending: null, journal: null, facade: null });
    }
  }
  return Object.freeze({ withStep, obtainPaidWritePermit, requestWallet });
}

// What the client's history says of a CREATE: it was asked for, it never left, or a later release of its plan was refused.
const ASKED = 'protocol_wallet_anchor_intent', NOT_ISSUED = 'protocol_wallet_anchor_not_issued', RELEASE_REFUSED = 'protocol_wallet_anchor_release_refused';
/** The client's reasons for a CREATE that never left and whose plan its wallet still keeps. */
const PLAN_KEPT = ['paid-write-permit-required', 'paid-write-callback-required', 'handoff-not-issued'];
/** The refusals that leave an approval unused, after which the buyer is asked again with a fresh preview. */
const ASK_AGAIN = ['paid_approval_stale', 'anchor_fee_changed'];
/** The statuses before a payment, which the client ends when their time is over. */
const UNPAID = ['agreement_pending', 'awaiting_approval'];
/** The saved states of a claimed order record whose first request never started. */
const UNSENT_CLAIM = ['claimed', 'unsent'];
const ENDED = ['agreement_rejected', 'cancelled', 'expired'], UNPROVEN = 'purchase_release_unproven', MISMATCH = 'purchase_reservation_invalid';
const START_STAGES = ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit', 'anchorReopen'];
/** Where the client keeps the signed refusal of each of its three session requests. */
const KEPT_REFUSALS = Object.freeze({ agreementBeginAccept: ({ sessionBegin }) => sessionBegin?.refusal, agreementDelegation: ({ sessionDelegation }) => sessionDelegation?.bootstrapRefusal,
  agreementIdentityAccept: ({ sessionDelegation }) => sessionDelegation?.identityRefusal });
const LOCAL_START_REFUSALS = new WeakSet(), expiredSaves = new WeakMap();
function unsentText(code, isLocal, ending) {
  if (!isLocal || !Object.hasOwn(UNSENT_TEXTS, code)) return UNSENT_ENDED;
  const released = ending.reservation === 'released' || ending.reservation === 'none';
  return UNSENT_TEXTS[code] + (code === 'approval_expired' && released ? NEW_LINK : '');
}
/** Fixed Start-step sentences allowed for a projected view state, each also with KEPT behind it. Local-only refusal sentences require a locally produced view. */
export function startOwnTexts({ code, view, source } = {}) {
  if (!view) return [];
  if (code === 'approval_expired' && expiredSaves.has(source)) return [expiredSaves.get(source)];
  if (code === 'cancelled' && view.status === 'cancelled' && view.outcomeClass === 'unknown') return [HELD_HANDOFF_TEXT, HELD_HANDOFF_UNREADABLE_TEXT];
  const out = [];
  // Until the seller's commitment is read back, a recorded order is still saved as agreement_pending, and no payment can follow.
  if (view.isPostCreate && !view.ending && ['progress', 'suspended'].includes(view.outcomeClass) && UNPAID.includes(view.status)) {
    out.push(view.status === 'awaiting_approval' ? ORDER_RECORDED : ORDER_UNCONFIRMED);
  }
  if (!view.isPostCreate && !view.ending && code === 'buyer_operation_refused' && view.status === 'agreement_pending' && view.outcomeClass === 'unknown') {
    out.push(PAGE_ENDED);
  }
  if (!view.isPostCreate && !view.ending && view.outcomeClass === 'refused' && (view.status === 'cancelled' || view.status === 'expired')) {
    out.push(UNSENT_ENDED);
    if (LOCAL_START_REFUSALS.has(source) && view.retry === 'explicit-new' && Object.hasOwn(UNSENT_TEXTS, code)) out.push(unsentText(code, true, source.diagnostics));
  }
  return out.flatMap(text => [text, `${text} ${KEPT}`]);
}

/**
 * Build `start(operation)`, which takes a purchase from its first approval to the verified record of its Agreement. It saves the approval,
 * reserves both paid writes, runs the signed exchange with the seller, asks the buyer about the exact CREATE and lets it be sent once. It
 * resolves the view and throws when the step itself fails. A Start that cannot go on is ended, its approval closed and its reservation freed,
 * each only on proof that nothing of the CREATE was signed or sent. A CREATE that was claimed and whose first request never started ends it
 * too, and its reservation stays. In every other case nothing is changed and nothing is sent again; reading back an issued CREATE is not
 * implemented here.
 */
function createStart({ accountId, service, submitOrder, readers, guard, guards, lane, reconciliation, journal, binding, anchorPermit, savedPurchases, pages, mapPurchaseView, runStepFrame, clock, isKept }) {
  const isOver = purchaseId => ENDED.includes(readers.operation(purchaseId).status), codeOf = error => typeof error?.code === 'string' ? error.code : 'buyer_operation_refused';
  const slotOf = (owner, purchaseId) => journal.approvalView(owner).useIntents[purchaseId]?.[ANCHOR_SLOT], isStopped = stopGuard(() => guards.effectsStopped());
  const anchorEventsOf = purchaseId => (historyOf(readers, purchaseId) ?? refuse(UNPROVEN)).filter(({ type }) => type.startsWith('protocol_wallet_anchor_'));

  /** Save Approval 1, reserve both paid writes and bind the saved ID of the CREATE, before the wallet opens. */
  const recordFor = (purchaseId, priceOs) => async ({ owner, operation }) => {
    const { terms, state: { protocol: { sessionBegin, challengeScope, listing } } } = operation, { buyer } = sessionBegin.proofPayload, { listingId, version, contentHash } = terms.listing, seller = terms.seller.claim;
    try {
      if (journal.claimMark) await journal.claimMark.check();
      await guard.recordApproval1(owner, { purchaseId, operationId: purchaseId, buyer, seller, listingPin: { listingId, version, contentHash }, jobId: terms.protocol.jobId, address: terms.buyer.wallet,
        agreement: { priceOs: terms.price.amountOs, payee: terms.seller.payee, rail: terms.rail, deadlineAt: challengeScope.generatedAt + listing.terms.deadlineSecAfterCommit * 1000,
          parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }] }, expiresAt: approvalDeadlineMs(operation) });
    } catch (error) {
      if (error?.code !== 'approval_expired' || isSellerAnswer(error)) throw error;
      // The guard checks the time again when it reads back the saved approval.
      const saved = journal.approvalView(owner).approvals[purchaseId]?.[1];
      if (saved?.closed === false && !isStopped()) await guard.closeBinding(owner, { purchaseId, approval: 1 });
      throw new FirstApprovalExpired(error.code, saved ? `Your approval for purchase ${purchaseId} expired as it was saved. Nothing was signed or paid.`
        : `Your approval for purchase ${purchaseId} could not be saved in time. Nothing was signed or paid.`);
    }
    await lane.reserveForPurchase(owner, { purchaseId, priceOs, storageReserveOs: BigInt(CREATE_STORAGE_RESERVE_OS) });
    const reservedWriteId = orRefuse(() => readAnchorReservedWriteId(readers.operation(purchaseId)), cause => new OperationError('purchase_reservation_unbound', 'purchase_reservation_unbound', undefined, { cause }));
    await lane.bindReservedWrite(owner, { purchaseId, operationId: purchaseId, stage: 'anchor', reservedWriteId });
    return { operation: readers.operation(purchaseId) };
  };

  /** Save what the payment is compared with later: the journal entry, then the same record in the store. A different one is never replaced. */
  async function finish(owner, purchaseId, operation, recovering = false) {
    const copyMismatch = () => Object.assign(new OperationError(MISMATCH, MISMATCH), recovering ? { step: 'order-copy' } : {});
    const readOr = (read, fallback) => {
      try { return read(); } catch (cause) {
        if (recovering && !(cause instanceof OperationError)) throw new OperationError(fallback, fallback, undefined, { cause });
        throw cause;
      }
    };
    const { termsHash, terms: { price: { amountOs }, seller: { payee } } } = operation, { reservations, entries } = readOr(() => journal.liveView(), 'purchase_journal_unreadable');
    const [reserved, ...more] = reservations.filter(row => row.purchaseId === purchaseId && row.stage === 'payment'), { priceOs, networkFeeOs } = reserved?.parts ?? {};
    demand(!more.length && reserved?.state === 'linked' && priceOs === amountOs && networkFeeOs === PAID_WRITE_FEE_CEILING_OS, MISMATCH);
    const record = Object.freeze({ state: 'started', agreementAnchor: 'done', payment: 'approved', termsHash, amountOs, feeCeilingOs: networkFeeOs, payee, reservation: purchaseId });
    const isMissing = kept => {
      if (!kept) return true;
      let same = false;
      try { same = canonicalize(kept) === canonicalize(record); } catch (cause) { if (!recovering) throw cause; }
      if (!same) throw copyMismatch();
      return false;
    };
    const needsEntry = recovering ? undefined : isMissing(entries[purchaseId]);
    const savedRow = await savedPurchases.getPurchase(purchaseId, { owner }).catch(cause => {
      if (recovering && !(cause instanceof OperationError)) throw new OperationError('purchase_store_unavailable', 'purchase_store_unavailable', undefined, { cause });
      throw cause;
    });
    if (recovering) {
      demand(!isStopped(), STOPPED);
      const first = readOr(() => journal.approvalView(owner), 'purchase_journal_unreadable').approvals[purchaseId]?.[1];
      demand(first, 'approval_binding_missing');
      if (isMissing(entries[purchaseId]) || isMissing(savedRow)) throw copyMismatch();
      if (!first.closed) await guard.closeBinding(owner, { purchaseId, approval: 1 });
      return;
    }
    const needsRow = isMissing(savedRow);
    if (needsEntry) await journal.updateUnderOwner(owner, document => { document.entries[purchaseId] = { ...record }; });
    if (needsRow) await savedPurchases.savePurchase(purchaseId, record, { owner });
    // A close that fails changes no outcome. The next locked step of this purchase repeats it.
    if (operation.state.protocol.sellerReceipt || isOver(purchaseId)) await guard.closeBinding(owner, { purchaseId, approval: 1 }).catch(() => {});
    return isOver(purchaseId) ? {} : { clientResult: { answerClass: 'progress', code: operation.status, message: readers.operation(purchaseId).status === 'agreement_pending' ? ORDER_UNCONFIRMED : ORDER_RECORDED } };
  }

  /** Throw unless everything saved proves that no CREATE of this purchase was issued and that nothing of its payment began. */
  function requireUnsent(owner, purchaseId) {
    const { walletAnchor, walletAnchorClaimed, agreement } = readers.operation(purchaseId).state.protocol, slot = slotOf(owner, purchaseId), view = journal.liveView();
    demand(!walletAnchor && walletAnchorClaimed !== true && !agreement && (!slot || slot.writeState === 'approved') && !journal.approvalView(owner).approvals[purchaseId]?.[2]
      && !isEntryIssued(view, purchaseId) && !view.reservations.some(row => row.purchaseId === purchaseId && row.stage === 'payment' && row.binding), UNPROVEN);
    demand(noneGivenOut(historyOf(readers, purchaseId)), UNPROVEN);
  }
  /**
   * End a Start that sent nothing: proof, cancel, retire the wallet's unused plan, proof again, close Approval 1, free both stages. Each step
   * is saved before the next one, and a repeat has no second effect. It never throws. `{ended, plan, reservation}` says how far it came. The
   * caller may have waited for the lock, so a stop is looked for here once more, before anything else: then nothing changes.
   */
  async function endUnsentStart(owner, { purchaseId, operationId }) {
    const done = { ended: false, plan: 'none', reservation: 'none' };
    try {
      demand(!isStopped(), STOPPED);
      // A claimed order record that was never sent has an ending of its own, which keeps both amounts reserved.
      const slot = slotOf(owner, purchaseId);
      if (UNSENT_CLAIM.includes(slot?.writeState)) {
        demand(await reconciliation.release(owner, purchaseId), UNPROVEN);
        return Object.freeze({ ended: true, plan: 'retired', reservation: 'kept' });
      }
      if (!isOver(purchaseId)) {
        requireUnsent(owner, purchaseId);
        // When the time is over, the client saves the expiry and then refuses the cancel. The saved status decides.
        await service.cancel({ accountId, operationId }).catch(error => { if (error?.code !== 'invalid_state') throw error; });
        demand(isOver(purchaseId), UNPROVEN);
      }
      const last = anchorEventsOf(purchaseId).at(-1), isKept = last?.type === ASKED || (last?.type === NOT_ISSUED && PLAN_KEPT.includes(last.data.reason));
      // A refusal, or a client without this call, leaves the plan in its wallet and stops nothing here.
      if (isKept) done.plan = await Promise.resolve().then(() => service.retireUnsentAgreementPlan({ accountId, operationId })).then(() => 'retired', codeOf);
      requireUnsent(owner, purchaseId);
      const { revision: bindingClosedRevision } = await guard.closeBinding(owner, { purchaseId, approval: 1 });
      done.ended = true;
      const reserved = journal.liveView().reservations.filter(row => row.purchaseId === purchaseId && ['open', 'linked'].includes(row.state));
      if (reserved.length) {
        // An order record whose payment got no debit was not bound yet. Its release saves which write it was for.
        const unbound = reserved.length === 1 ? { anchorWriteId: readAnchorReservedWriteId(readers.operation(purchaseId)) } : {};
        if (journal.claimMark) await journal.claimMark.check();
        await lane.releaseUnsentStart(owner, { purchaseId, operationId, bindingClosedRevision, ...unbound });
        done.reservation = 'released';
      }
    } catch (error) { done.reservation = codeOf(error); }
    return Object.freeze(done);
  }

  /** The `work` of a fresh or resumed Start in its frame. It resolves `{isUnsent, clientResult, historyMark, refusal}`, from which the view is made. */
  function startWork({ purchaseId, operationId, approval, stage, beforeUsedSlot }) {
    const from = START_STAGES.indexOf(stage), isResumed = beforeUsedSlot !== undefined;
    demand(from >= 0 && (beforeUsedSlot === undefined || typeof beforeUsedSlot === 'function'), 'invalid_state');
    return async ({ owner, wallet, operation, token, historyMark, markHistory }) => {
      const scope = { purchaseId, operationId, approval }, address = operation.terms.buyer.wallet, saved = () => readers.operation(purchaseId).state.protocol;
      // isUnanswered: a request may be without its answer. isOut: the CREATE may have been issued.
      let mark = historyMark, isUnanswered = false, isOut = false, isPageEnd = false, sellerRefusal = null;
      const outcomeAt = (error, isEnding) => mapPurchaseView(readers.operation(purchaseId), { historyMark: mark, clientResult: error, isEnding }).outcome;
      /**
       * What the step answers when it cannot go on. A purchase whose end the client has saved is over. Otherwise a fresh Start ends on any coded
       * refusal with nothing open, and a resumed step only after a declined or expired page or a signed seller refusal, new or already saved by
       * the client. Never during a stop. A seller that says it is not ready after the first signed request has refused nothing: the purchase
       * stays open with both amounts until the end that this request names. `isProven` is for a claimed order record that was never sent.
       */
      function settle(error, isProven = false) {
        if (isOver(purchaseId)) return { isUnsent: !isOut };
        const isNotReady = !isProven && error?.code === 'seller_not_ready' && error !== sellerRefusal && !!saved().sessionBegin?.body?.buyerProof?.signature;
        const mayEnd = isResumed ? isPageEnd || error === sellerRefusal : !isUnanswered && !isNotReady;
        const isUnsent = !isOut && mayEnd && typeof error?.code === 'string' && !isStopped();
        return { isUnsent, clientResult: error ?? undefined, historyMark: mark, refusal: isUnsent && outcomeAt(error, true) };
      }
      async function* ask(name, input) {
        const given = { operationId, token, ...input };
        mark = markHistory();
        isUnanswered = true;
        const request = async retry => {
          if (retry) {
            await lane.coverage({ purchaseId, stage: 'anchor' });
            const current = readers.operation(purchaseId);
            demand(!isStopped(), STOPPED);
            demand(current.termsHash === operation.termsHash, 'approval_prompt_mismatch');
            demand(clock.now() < stepDeadlineOf(current), 'approval_expired');
            demand(!isOver(purchaseId) && !saved().agreement?.anchorReceipt, 'invalid_state');
            if (isOut) demand(slotOf(owner, purchaseId)?.writeState === 'approved', 'approval_write_spent');
            mark = markHistory();
          }
          if (name === 'agreementSubmit' && submitOrder) return submitOrder(given);
          return service[name](given);
        };
        try {
          const answer = yield* pages.orderRequests(operationId, stepDeadlineOf(operation), request);
          isUnanswered = false;
          return answer;
        } catch (thrown) {
          // The client throws a signed refusal of the seller as an error of its own. Its history says whose a new one is. One that it has saved for
          // this request it throws again without a new event.
          const isNew = mark !== null && historyOf(readers, purchaseId)?.slice(mark).some(({ type, data }) => type === 'protocol_seller_session_refused' && data.code === thrown?.code);
          const isSellers = isNew || (typeof thrown?.code === 'string' && KEPT_REFUSALS[name]?.(saved())?.error === thrown.code);
          const error = isSellers ? Object.assign(new OperationError(thrown.code, thrown.code), { answerClass: 'definite' }) : thrown;
          if (isSellers) sellerRefusal = error;
          // Nothing is open after a refusal on this computer that saved nothing, or after the seller refused the very first request.
          const isLocal = error instanceof OperationError && error.answerClass === undefined && mark !== null && markHistory() === mark;
          isUnanswered = !isLocal && outcomeAt(error).class !== 'refused';
          throw error;
        }
      }
      async function sign(kind, message, kept, material) {
        demand(message === kept, 'approval_prompt_mismatch');
        demand(clock.now() < stepDeadlineOf(readers.operation(purchaseId)), 'approval_expired');
        await guard.expect(owner, { ...scope, kind, walletRequest: { method: 'sign', address, message }, material });
        demand(clock.now() < stepDeadlineOf(readers.operation(purchaseId)), 'approval_expired');
        const { success, data } = await wallet.request({ method: 'sign', params: [message] });
        demand(success === true && data?.address === address && data.signature, 'wallet_signature_refused');
        return data.signature;
      }
      async function useSlot(kind, keptSig, doSign) {
        if (beforeUsedSlot) try { await beforeUsedSlot({ approval: 1, kind }); } catch (error) { if (keptSig || error?.code !== 'approval_intent_missing') throw error; }
        return keptSig ?? doSign();
      }
      async function checkAnchorSlot() {
        if (!beforeUsedSlot) return null;
        try { return await beforeUsedSlot({ approval: 1, kind: ANCHOR_WRITE.kind }); } catch (error) { if (error?.code === 'approval_intent_missing') return null; throw error; }
      }
      /** The signed exchange with the seller, from `stage` up to the client's request for the CREATE. */
      async function* exchange() {
        let begin, delegation, presentation, presentationSignature, request;
        if (from === 0) begin = yield* ask('agreementBeginRequest', { address });
        if (from <= 1) {
          const { proofPayload, buyerProofMessage, body } = saved().sessionBegin, keptSig = body?.buyerProof?.signature;
          const doSign = () => sign('session-begin', begin?.message ?? buyerProofMessage, operation.state.protocol.sessionBegin.buyerProofMessage, { proofPayload });
          yield* ask('agreementBeginAccept', { buyerProofSignature: from === 0 && !keptSig ? await doSign() : await useSlot('session-begin', keptSig, doSign) });
        }
        if (from <= 2) ({ delegation } = yield* ask('agreementIdentity', { address }));
        if (from <= 3) {
          const { delegationMessage, sessionDelegation: { payload, signature: keptSig } } = saved(), { recordDigest, localDigest, authorityDigest, profile } = binding;
          const doSign = () => sign('delegation', delegation?.message ?? delegationMessage, delegationMessage, { payload, bindingDigests: { recordDigest, localDigest, authorityDigest, profile } });
          presentation = yield* ask('agreementDelegation', { delegationSignature: from < 3 && !keptSig ? await doSign() : await useSlot('delegation', keptSig, doSign) });
        }
        if (from <= 4) {
          const { identity, challenge: { sessionNonce, expiresAt }, challengeScope, buyerBundle } = saved(), keptSig = buyerBundle?.presentation?.signatures?.[0]?.signature;
          const doSign = () => sign('identity-presentation', presentation?.message ?? identity.message, identity.message,
            { bundleSession: { address, presentedAt: identity.bundle.presentedAt, sessionNonce, ...identity }, challenge: { sessionNonce, expiresAt, challengeScope } });
          presentationSignature = from < 4 && !keptSig ? await doSign() : await useSlot('identity-presentation', keptSig, doSign);
          yield* ask('agreementIdentityAccept', { presentationSignature });
        }
        if (from <= 5) yield* ask('agreementContextAccept');
        if (from <= 6) {
          if (!presentationSignature) presentationSignature = await useSlot('identity-presentation', saved().buyerBundle?.presentation?.signatures?.[0]?.signature, () => refuse('invalid_state'));
          ({ request } = yield* ask('agreementPlan', { signature: presentationSignature }));
        }
        const { planned, signatures, walletAnchor } = saved(), keptSig = signatures?.agreement;
        const doSign = () => sign('agreement-signature', request?.agreementMessage ?? planned.agreementMessage, planned.agreementMessage, { plan: planned.plan });
        const agreementSignature = from === 8 ? await useSlot('agreement-signature', keptSig, () => null) : from < 7 && !keptSig ? await doSign() : await useSlot('agreement-signature', keptSig, doSign);
        const hasUnmatchedAnchor = () => {
          const asked = [];
          return !historyOf(readers, purchaseId)?.every(({ seq }, i) => seq === i + 1) || anchorEventsOf(purchaseId).some(({ type, data: { logicalAddress, agreementHash } }) => {
            const scope = `${logicalAddress} ${agreementHash}`, at = asked.indexOf(scope);
            return type === ASKED ? (asked.push(scope), false) : type === NOT_ISSUED ? (at < 0 || (asked.splice(at, 1), false)) : type !== RELEASE_REFUSED;
          }) || asked.length > 0;
        };
        if (from >= 7 || keptSig || walletAnchor) {
          if (await checkAnchorSlot() !== null || walletAnchor || (from === 8 && (!planned || !keptSig || hasUnmatchedAnchor()))) return;
        }
        if (approval === 1) yield* ask('agreementSubmit', keptSig ? {} : { agreementSignature });
      }
      /** Whether the saved approval of exactly this request was never claimed. What cannot be read counts as claimed. */
      async function isUnused(captured) {
        try {
          const { writeState, originalRequest } = await guard.retained({ purchaseId, ...ANCHOR_WRITE });
          return writeState === 'approved' && canonicalize(originalRequest) === canonicalize(captured) && saved().walletAnchor === null;
        } catch { return false; }
      }
      // Suspend only at a refused client request. The exchange retains its exact inputs and signatures across passes.
      const exchangeSteps = exchange();
      async function reviewList(review) {
        try { await review(); } catch (error) {
          if (['approval_declined', 'approval_expired'].includes(error?.code) && !isSellerAnswer(error)) {
            isPageEnd = true;
            isUnanswered = false;
          }
          throw error;
        }
      }
      async function drive(step) {
        const first = await step.runPass(1, () => exchangeSteps.next());
        if (!first.done) return { review: first.value };
        for (let number = 2, card = null; ;) {
          const captured = step.captured();
          if (!captured || isOver(purchaseId)) return settle(step.sendResult().refusal);
          const stepLimit = stepDeadlineOf(readers.operation(purchaseId));
          demand(clock.now() < stepLimit, 'approval_expired');
          const feeCeilingOs = step.feeCeilingOs(), { content, prepared } = await step.paidMembers().preparePaidWrite(captured, { feeCeilingOs });
          const fresh = anchorCreateCard({ purchaseId, operationId, content, feeCeilingOs, chargedOs: '0' });
          card = card ? renewedApprovalCard(card, fresh) : fresh;
          const answer = await pages.showDecisionPage({ card, expiresAt: stepLimit })
            .catch(error => ({ approval_expired: 'expired', buyer_operation_refused: 'closed' })[error?.code] ?? Promise.reject(error));
          if (answer === 'closed') return { clientResult: { code: 'buyer_operation_refused', message: PAGE_ENDED }, historyMark: mark };
          if (answer !== 'approved') { isPageEnd = true; refuse(answer === 'declined' ? 'approval_declined' : 'approval_expired'); }
          assertShownText(card, canonicalize(content));
          await savedPurchases.saveCharge(purchaseId, content.content.debit.totalOs, { owner });
          const write = { ...scope, kind: ANCHOR_WRITE.kind, content, material: { createPreimage: captured.params[0].transaction.content.data[1], feeCeilingOs }, originalRequest: captured };
          if (journal.claimMark) await journal.claimMark.check();
          await (number === 2 ? guard.recordPreparedWrite(owner, write) : guard.refreshPreparedWrite(owner, write));
          const submit = ask('agreementSubmit');
          let failure, settled;
          for (;;) {
            step.arm({ prepared, content });
            isOut = true;
            let sent;
            settled = false;
            try {
              sent = await step.runPass(number++, () => submit.next().finally(async () => {
                settled = true;
                if (step.sendResult().claim === 'issued' && isStopped()) await reconciliation.noteRefusal(owner, purchaseId).catch(() => {});
              }));
            } catch (error) { failure = error; break; }
            if (sent.done) break;
            if (step.sendResult().claim !== 'none' || !await isUnused(captured)) return settle(step.sendResult().refusal ?? new OperationError('approval_write_spent', 'approval_write_spent'));
            isOut = false;
            await reviewList(sent.value);
            demand(await isUnused(captured), 'approval_write_spent');
          }
          const { claim, refusal } = step.sendResult(), now = readers.operation(purchaseId);
          if (now.state.protocol.agreement?.anchorReceipt) return finish(owner, purchaseId, now);
          const reason = refusal ?? failure;
          const { writeState } = slotOf(owner, purchaseId) ?? {}, isUnsent = UNSENT_CLAIM.includes(writeState);
          isOut = !isUnsent && (claim !== 'none' || writeState !== 'approved');
          if (isUnsent) {
            if (!settled) return { isUnsent: false, clientResult: reason, historyMark: mark };
            // The saved order record says that its first request never started, so none is without its answer. The client may name no reason.
            isUnanswered = false;
            return settle(typeof reason?.code === 'string' ? reason : new OperationError('buyer_operation_refused', 'buyer_operation_refused'), true);
          }
          if (isOut || isOver(purchaseId) || !ASK_AGAIN.includes(reason?.code)) return settle(reason);
          if (!await isUnused(step.captured())) {
            isOut = true;
            return settle(reason);
          }
        }
      }
      if (from === 8 && readers.operation(purchaseId).state.protocol.agreement?.anchorReceipt) return finish(owner, purchaseId, readers.operation(purchaseId));
      try {
        if (approval !== 1) {
          for await (const review of exchangeSteps) await reviewList(review);
          return { isUnsent: false, historyMark: mark };
        }
        for (;;) {
          const result = await anchorPermit.withStep({ ...scope, stage: 'anchor', owner, wallet, guard, readOperation: () => readers.operation(purchaseId), readCharge: () => savedPurchases.getCharge(purchaseId, { owner }) }, drive);
          if (!result.review) return result;
          await reviewList(result.review);
        }
      } catch (error) {
        if (beforeUsedSlot && ['approval_intent_invalid', 'approval_intent_missing'].includes(error?.code)) throw error;
        if (approval !== 1 && !isPageEnd && !isOver(purchaseId)) return { isUnsent: false, clientResult: error ?? undefined, historyMark: mark };
        return settle(error);
      }
    };
  }

  /** What the step answers when its wallet did not open: a Start that sent nothing. It is not ended during a stop, after one, or while the purchase is held. */
  function unopenedStart(purchaseId, error, historyMark) {
    const { outcome } = mapPurchaseView(readers.operation(purchaseId), { historyMark, clientResult: error });
    const isUnsent = typeof error?.code === 'string' && !isStopped() && outcome.class !== 'held' && outcome.code !== 'writes_stopped';
    return { isUnsent, clientResult: error, historyMark, refusal: Object.freeze({ class: 'refused', code: codeOf(error), retry: 'explicit-new', transportInvoked: false }) };
  }

  async function start(operation) {
    const { id: purchaseId, terms: { price: { amountOs } } } = operation, scope = { purchaseId, operationId: purchaseId };
    demand(isAmount(amountOs), MISMATCH);
    let ending = null, unopened = null;
    const { isUnsent, clientResult, historyMark, refusal } = await runStepFrame({ ...scope, priceOs: BigInt(amountOs), stages: ['anchor'], deadlineAt: stepDeadlineOf(operation), approval: 1,
      record: recordFor(purchaseId, BigInt(amountOs)), work: startWork({ ...scope, approval: 1, stage: 'agreementBeginRequest' }),
      unopened: (error, mark) => unopened = unopenedStart(purchaseId, error, mark),
      async afterCleanup({ owner, result }) { if (result.isUnsent) ending = await endUnsentStart(owner, scope); },
      // A step that also fails while it closes still answers with its view.
    }).catch(error => unopened ?? Promise.reject(error));
    // A stop that held the ending back is what the answer says, and not the refusal that would have ended the purchase. An ending that the client has saved stays the answer.
    const saved = readers.operation(purchaseId), isHeldBack = ending?.reservation === STOPPED && !ENDED.includes(saved.status);
    const isLocal = !isSellerAnswer(clientResult) || isOwnCheck(clientResult), code = isLocal ? clientResult?.code : 'buyer_operation_refused';
    const view = mapPurchaseView(saved, { historyMark, isHeldBack, clientResult: isUnsent && clientResult ? { code } : clientResult });
    // The frame reserved both stages before its work, and only an ending frees them. The ledger says what is still reserved.
    const withLedger = shown => isKept(purchaseId) ? withKept(shown) : shown;
    if (!ending) return view.outcome.class === 'progress' && view.status === 'awaiting_approval' ? view : withLedger(view);
    if (!ending.ended || !clientResult || view.outcome.code === 'purchase_held_unmatched') return Object.freeze({ ...withLedger(view), diagnostics: ending });
    const outcome = refusal.class === 'refused' ? refusal : Object.freeze({ class: 'refused', code, retry: 'explicit-new', transportInvoked: isLocal ? null : true });
    const endedView = Object.freeze({ ...withLedger({ ...view, message: unsentText(code, isLocal, ending) }), outcome, next: 'none', diagnostics: ending });
    if (isLocal) LOCAL_START_REFUSALS.add(endedView);
    return endedView;
  }
  return { start, startWork, endUnsentStart, finish };
}

/** Mark a local refusal raised before the first approval page, never a seller answer (second guard: markRefusalProof also rejects seller answers; checking here also blocks top-level answerClass/status before copying). */
const markLocal = (error, proof) => !isSellerAnswer(error) && error instanceof OperationError && plainRefusal(error.code) !== null
  ? markRefusalProof(Object.assign(new OperationError(error.code, plainRefusal(error.code), error.details), error.step !== undefined ? { step: error.step } : {}), proof) : error;
const beforeApproval = error => markLocal(error, 'before-approval');
/** Mark a local refusal raised before any signature or send, never a seller answer. */
const beforeSigning = error => markLocal(error, 'before-signing');

/**
 * The buyer's `{buy, resume, status, diagnostics}` over ports that it does not build. `ledger` is the wallet's own spending ledger, which is
 * only read, `anchorPermit` the permit port that the client's wallet bridge uses too, `savedPurchases` the purchase store and `binding` the
 * approved network record. An approved `buy` records the Agreement on the network and then continues into the payment step.
 * `purchasesOf({listingId, version, seller})` answers `{id, status, expiresAt}` of each saved purchase of a Listing, and `openStarts()` the same of
 * each Start that has not finished within its time.
 * `readback` has the two calls of the service that read the result of a sent payment, `reportWalletResult` and `protocolRecheck`.
 * `requireSeparateFolders` checks where the wallet keeps its claim mark before a new purchase can start.
 * `requirePassword` throws when the keystore's password cannot be read now. Only a new purchase asks it, before anyone is asked and before
 * anything is reserved. It returns nothing: the wallet reads the password again.
 * `isSellerAdmitted({listingId, version, seller, contentHash}, {signal})` answers whether the node's signed operator list admits the seller for that
 * Listing now, true or false, and rejects when the list cannot be read or proven. Only a new purchase asks it, once, before it is prepared.
 */
export function createBuyerAdapter({ accountId, stateDir, service, submitOrder, readback = service, protocol, readers, getListing, walletFor, guard, lane, reconciliation, journal, page, terminal, guards, verifier, mode, clock, assertPayeeAllowed, ledger, anchorPermit, savedPurchases, binding, purchasesOf, openStarts = () => [], isSellerAdmitted, requireSeparateFolders = () => {}, requirePassword = () => {} }) {
  needFunctions(requireSeparateFolders, requirePassword, purchasesOf, openStarts, isSellerAdmitted, getListing, walletFor, assertPayeeAllowed, readers?.operation, readers?.operationByKey, readers?.history, readers?.token, reconciliation?.heldStep, ledger?.checkPurchase,
    anchorPermit?.withStep, savedPurchases?.savePurchase, savedPurchases?.getPurchase, savedPurchases?.saveCharge, savedPurchases?.getCharge, guard?.paymentClockReady);
  demand(isObject(binding) && isObject(journal), 'buyer_operation_refused');
  if (stateDir !== undefined) journal = withClaimMark(journal, stateDir, accountId.slice('local:'.length));
  if (journal.claimMark) guard = journal.claimMark.protect(guard);
  const gates = createPurchaseGates({ service, journal, assertPayeeAllowed, lane, readOperation: id => readers.operation(id) });
  const hasPaymentBindingOf = purchaseId => { try { return hasPaymentBinding(journal.liveView(), purchaseId); } catch { return undefined; } };
  const mapPurchaseView = createPurchaseViewMapper({ readers, guard, guards, clock, handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, outcomeOf, heldStep: id => reconciliation.heldStep(id), hasPaymentBinding: hasPaymentBindingOf });
  const mapWithBinding = async (operation, options) => {
    let paymentBound;
    if (operation.status === 'cancelled' && !operation.state?.protocol?.nativePaymentLaneIssued
      && historyOf(readers, operation.id)?.some(row => row?.type === 'payment_handoff')) {
      // null: the records could not be read.
      try { paymentBound = hasPaymentBindingOf(operation.id) ?? hasPaymentBinding(withMoved(await journal.read()), operation.id) ?? null; } catch { paymentBound = null; }
    }
    return mapPurchaseView(operation, paymentBound === undefined ? options : { ...options, paymentBound });
  };
  const pages = { page, terminal, guards, clock, orderRequests, showDecisionPage: showDecisionPage.bind({ page, terminal, guards, clock }) };
  const runStepFrame = createStepFrame({ readers, walletFor, guard, lane, reconciliation, journal, clock, gates });
  const { start, startWork, endUnsentStart, finish } = createStart({ accountId, service, submitOrder, readers, guard, guards, lane, reconciliation, journal, binding, anchorPermit, savedPurchases, pages, mapPurchaseView, runStepFrame, clock, isKept: id => isKept(id) });
  const resumeStartStage = createStartResume({ runStepFrame, startWork, endUnsentStart, reconciliation, journal, readers, protocol, guard, lane, clock });
  const asking = new Set(), paying = new Set(), isStopped = stopGuard(() => guards.effectsStopped());
  function openMoves(purchaseId, { moves = [] }) {
    const keys = ['anchor', 'payment'].map(s => JSON.stringify([purchaseId, s]));
    return moves.filter(m => m?.state === 'open' && keys.includes(m.key));
  }
  function moveIdFor(purchaseId) {
    const view = journal.liveView(), { revision } = view, open = openMoves(purchaseId, view);
    if (!open.length) return `roll:${purchaseId}:${revision}`;
    const prefixes = new Set(open.map(m => {
      const suffix = ':' + m.stage;
      demand(m.key === JSON.stringify([purchaseId, m.stage]) && typeof m.moveId === 'string' && m.moveId.endsWith(suffix), 'purchase_budget_reconciliation_required');
      return m.moveId.slice(0, -suffix.length);
    }));
    const [prefix] = prefixes, match = prefixes.size === 1 ? /^roll:([^:]+):(0|[1-9][0-9]*)$/.exec(prefix) : null;
    demand(match && match[1] === purchaseId && Number.isSafeInteger(Number(match[2])) && Number(match[2]) < revision, 'purchase_budget_reconciliation_required');
    return prefix;
  }
  const rolloverFor = purchaseId => ({ owner }) => { demand(journal.isLive(owner), 'purchase_lane_owner_required'); return lane.rolloverIfDue(owner, { purchaseId, moveId: moveIdFor(purchaseId) }); };
  async function verifyPayPrice(operation) {
    const { listing: { listingId, version }, seller: { claim: seller }, price: { amountOs } } = operation.terms;
    const checked = await verifier.verify({ listingId, version, seller, purchaseId: operation.id, fresh: true });
    if (checked?.transactable !== true || checked?.price?.amountOs !== amountOs) refuse('terms_changed');
  }
  const whileAsking = async (id, run) => { asking.add(id); try { return await run(); } finally { asking.delete(id); } };
  async function payFrame(step) {
    const isPayEffect = step.approval === 2 && step.stages.length > 0;
    const result = await runStepFrame({
      ...step, rollover: undefined,
      record: ctx => step.record({ ...ctx, rollover: rolloverFor(step.purchaseId), verifyPrice: verifyPayPrice, isStopped, whileAsking }),
      ...(isPayEffect ? { async afterCleanup({ owner, result: out }) { if (out?.confirmedCancellation === true || out?.paymentClaimed === true) await reconciliation.run(owner, { purchaseId: step.purchaseId }); } } : {}),
    });
    return result && typeof result === 'object' && Object.hasOwn(result, 'view') ? result.view : result;
  }
  /** Whether the amount reserved for a payment counts on the current day. Without an answer of the ledger it does. */
  const countsToday = purchaseId => orElse(() => ledger.keyedAll().find(row => row.purchaseId === purchaseId && row.stage === 'payment').day >= new Date(clock.now()).toISOString().slice(0, 10), true);
  /** What only continuing a saved purchase needs. `isCreator` says whether this process created the purchase; no other one is ever added.
   * `paidViews` holds the views that a continued payment step itself answered with. */
  const createdHere = new Set(), paidViews = new WeakSet(), resuming = Object.freeze({
    hasOpenMove: purchaseId => openMoves(purchaseId, journal.liveView()).length > 0,
    finishOrder: (owner, operation) => finish(owner, operation.id, operation, true),
    finishMove: (owner, purchaseId) => rolloverFor(purchaseId)({ owner }),
    reconciliation, isStopped, isCreator: purchaseId => createdHere.has(purchaseId), isPaying: purchaseId => paying.has(purchaseId),
    async whilePaying(purchaseId, run) { paying.add(purchaseId); try { const view = await run(); if (view) paidViews.add(view); return view; } finally { paying.delete(purchaseId); } },
    requireRunning() { if (isStopped()) refuse('writes_stopped', 'writes_stopped', { reason: guards.effectsStoppedReason() }); },
  });
  const payDriver = createPayDriver({ runStepFrame: payFrame, resumeStartStage, mapPurchaseView, service, readback, protocol, readers, savedPurchases, lane, guard, gates, journal, page: { withOrders, showDecisionPage: args => pages.showDecisionPage(args) }, clock, outcomeOf, countsToday, resuming });

  /** The client starts no purchase while an earlier payment is handed out. End that purchase if no claim of its payment stands and its records match.
   * Otherwise throw the refusal. */
  async function endEarlier(refusal) {
    const purchaseId = refusal?.details?.operationId;
    if (refusal?.code !== 'unresolved_payment' || !isPurchaseId(purchaseId)) throw refusal;
    await journal.withLock(async owner => {
      resuming.requireRunning();
      if (reconciliation.heldStep(purchaseId) === 'unmatched-reservation' || (await payDriver.endUnclaimed(owner, purchaseId)).confirmedCancellation !== true) throw refusal;
      await reconciliation.run(owner, { purchaseId });
    });
  }

  /** Another process can have ended after the client saved the receipt of an order and before the wallet's journal had its entry. When that order is
   * what takes the wallet, save the entry on the saved proof. Otherwise throw the refusal. */
  async function completeOrder(refusal, isJustOpened) {
    const { blockingPurchaseId: id, stage } = refusal?.details ?? {};
    if (refusal?.code !== 'purchase_wallet_blocked' || stage !== 'anchor' || !isPurchaseId(id)) throw refusal;
    if (await journal.withLock(async owner => reconciliation.completeOrder(owner, id)).catch(() => false) === true) return;
    // The opening already checked every order. A later start can finish a saved ending before repeating the wallet gate.
    if (isJustOpened || !await recheckOrder(orElse(() => readers.operation(id), null))) throw refusal;
  }

  /** Check only the blocking payment against its saved records and passive readback. Delivery stays with the original purchase. */
  async function completePayment(refusal) {
    const purchaseId = refusal?.details?.blockingPurchaseId;
    if (refusal?.code !== 'purchase_wallet_blocked' || !isPurchaseId(purchaseId)) throw refusal;
    const done = await journal.withLock(async owner => {
      const mark = () => journal.liveView().entries[purchaseId]?.payment;
      if (isStopped() || paying.has(purchaseId) || isUnmatched(purchaseId)) return false;
      const payment = mark();
      if (payment === 'done') return true;
      if (payment !== 'issued') return false;
      const status = readers.operation(purchaseId)?.status;
      const resolved = status === 'superseded' && readers.history(purchaseId).at(-1)?.type === 'native_supersession_resolved';
      if (status !== 'settled_verified' && !resolved) return false;
      // Start this owner's read round. An omitted ID selects every payment, while null matches none and leaves delivery to its own repeat.
      await reconciliation.recheckPayments(owner, null);
      if (isStopped()) return false;
      await reconciliation.run(owner, { purchaseId });
      return mark() === (resolved ? 'failed' : 'done');
    }).catch(() => false);
    resuming.requireRunning();
    if (!done) throw refusal;
  }

  /** Throw unless the Listing, read and checked now, is the requested one and for sale. Resolves the exact Listing that was checked and its price. */
  async function requirePurchasable(request) {
    let isHeld = false, isDuplicate = false;
    const noting = {
      async verify(asked) {
        try {
          const verdict = await verifier.verify(asked);
          isDuplicate = verdict?.disposition === 'directory-row-invalid' && Array.isArray(verdict.checks)
            && verdict.checks.some(check => check?.name === 'directory-row-contract' && check.ok === false
              && typeof check.detail === 'string' && check.detail.startsWith('directory_row_ambiguous:'));
          return verdict;
        } catch (error) { isHeld = error?.code === 'profile_not_admitted'; throw error; }
      },
    };
    const projection = await projectBuyerListing(await getListing({ ...request }), { request, verifier: noting, activation: STDIO_PURCHASE_ACTIVATION, mode })
      .catch(error => {
        if (error?.code !== 'listing_mismatch') throw error;
        const marked = beforeApproval(error);
        throw isDuplicate ? markDuplicateListing(marked) : marked;
      });
    if (isHeld) refuse('profile_not_admitted');
    if (projection.purchasable !== true) refuse('listing_not_transactable', 'the listing is not available for purchase');
    return { listing: { ...request, contentHash: projection.contentHash }, price: projection.price };
  }

  /** Throw unless the signed operator list admits the seller of this checked Listing. A list that cannot be read has its own refusal. The read keeps
   * the time limit of its reader, and a stop or a client that leaves ends it with the code of a stop. */
  async function requireAdmitted(listing) {
    const over = new AbortController(), look = setInterval(() => { if (isStopped()) over.abort(); }, STOP_LOOK_MS);
    let isAdmitted = null, failure = null;
    try { isAdmitted = await isSellerAdmitted(listing, { signal: over.signal }); } catch (error) { failure = error; } finally { clearInterval(look); }
    if (failure?.code === 'purchase_composition_closed') throw failure;
    resuming.requireRunning();
    if (isAdmitted === true) return;
    const code = isAdmitted === false ? 'seller_not_admitted' : 'seller_check_unavailable';
    throw beforeApproval(new OperationError(code, code));
  }

  /** Throw unless today's limit leaves room for `needOs`. With 0n that is a limit that is there and readable. A later reservation compares again and decides. */
  function requireLimit(needOs) {
    try { ledger.checkPurchase(needOs, 'purchase'); } catch (error) {
      if (isSellerAnswer(error)) throw error;
      const code = limitRefusal(error), text = plainRefusal(code);
      const err = Object.assign(new OperationError(code, text ?? code), { step: error?.step });
      throw ['purchase_limit_missing', 'purchase_limit_damaged', 'purchase_budget_cap_exceeded'].includes(code) ? markRefusalProof(err, 'before-approval') : err;
    }
  }

  /** Throw unless today's limit leaves room for everything that both stages of a purchase at this price reserve. */
  function requireRoom(priceOs) {
    const parts = Object.values(reservationParts(BigInt(priceOs), BigInt(CREATE_STORAGE_RESERVE_OS)));
    requireLimit(parts.flatMap(part => Object.values(part)).reduce((sum, os) => sum + os, 0n));
  }
  /** Whether another purchase is open. The client's prepare then says which one it is, or that one can be ended first and make room. What cannot be read counts as open. */
  const isAnotherOpen = () => orElse(() => openStarts().length > 0
    || ledger.keyedAll().some(({ purchaseId, released }) => !released && !PURCHASE_FINISHED_STATUSES.includes(readers.operation(purchaseId)?.status)), true);

  const hasDebit = (purchaseId, isMeant, unread = true) => orElse(() => ledger.keyedAll().some(row => row.purchaseId === purchaseId && isMeant(row)), unread);
  /** Whether an amount of this purchase still counts toward a daily limit. A ledger that cannot be read frees nothing: `unread` is false only when nothing can have been reserved. */
  const isKept = (purchaseId, unread) => hasDebit(purchaseId, row => !row.released, unread);
  /** A fee change or height refusal can end the purchase with a reservation still counting today, including after a withdrawn payment. */
  const paidView = (purchaseId, view) => {
    const isEndedHeightRefusal = view.outcome.cause === 'paid_approval_height'
      && (ENDED.includes(view.status) || view.status === 'order_recorded_never_paid')
      && (view.message === HEIGHT_REFUSED_TEXT || view.message === UNSIGNED_PAYMENT_TEXT);
    if ((view.outcome.cause === 'paid_approval_stale' && ENDED.includes(view.status) && (view.message === FEE_CHANGED_TEXT || view.message === UNSIGNED_PAYMENT_TEXT)) || isEndedHeightRefusal) {
      return nameKept(view, hasDebit(purchaseId, row => !row.released && row.day >= new Date(clock.now()).toISOString().slice(0, 10)));
    }
    return ENDED.includes(view.status) ? view : nameKept(view, isKept(purchaseId));
  };
  /** Whether an amount of this purchase can have been reserved: its first approval is saved before that, in the journal, and may have moved to the archive since. What cannot be read counts as saved. */
  async function mayBeReserved({ id, state }) {
    if (state.protocol.sessionBegin?.body) return true;
    try {
      const snapshot = withMoved(await journal.read()), { approvals = {} } = savedApprovalSection(snapshot, id);
      return Object.hasOwn(approvals, id) || (snapshot.reservations ?? []).some(({ purchaseId }) => purchaseId === id);
    } catch { return true; }
  }
  /** The view after `error` once something of this purchase may have left, or null while nothing can have. */
  function leftView(purchaseId, error) {
    if (!earlierAttemptsOf(historyOf(readers, purchaseId)?.filter(({ type }) => type !== 'cancelled')).possibleDispatch) return null;
    let view = mapPurchaseView(readers.operation(purchaseId), { clientResult: error });
    // The order was recorded in this call. Name the refused payment step alongside the saved outcome.
    if (paying.has(purchaseId) && ['purchase_payee_not_allowed', 'purchase_wallet_blocked'].includes(view.outcome.code)) {
      const { code, message, blockingPurchaseId } = toolRefusal(error);
      if (code === view.outcome.code && message) view = Object.freeze({ ...view, message, ...(blockingPurchaseId && { blockingPurchaseId }) });
    }
    return nameKept(view, isKept(purchaseId));
  }

  function orderResult(result) {
    if (result?.refused === 'open_paid_order' || result?.refused === 'open_paid_order_unknown') {
      demand(!result.payload && !isSellerAnswer(result), 'buyer_operation_refused');
      throw new OperationError(result.refused, result.refused, result.details);
    }
    return result;
  }

  function changedOrders(error) {
    if (!(error instanceof OperationError) || error.code !== 'open_paid_order' || isSellerAnswer(error)) throw error;
    const orders = error.details?.openPaidOrders;
    demand(Array.isArray(orders) && orders.length > 0, 'open_paid_order_unknown');
    return orders;
  }

  async function withOrders(operationId, expiresAt, request) {
    const steps = orderRequests(operationId, expiresAt, request);
    for (;;) {
      const result = await steps.next();
      if (result.done) return result.value;
      await result.value();
    }
  }

  /** Yield the review to the caller so the wallet pass ends before the page opens. */
  async function* orderRequests(operationId, expiresAt, request) {
    if (typeof service.acknowledgePaidOrders !== 'function') return request(false);
    for (let attempt = 0; ; attempt++) {
      let orders;
      try { return orderResult(await request(attempt > 0)); } catch (error) {
        if (attempt >= 3) throw error;
        orders = changedOrders(error);
      }
      yield () => reviewOrders(operationId, expiresAt, orders);
    }
  }

  async function reviewOrders(operationId, expiresAt, orders) {
    const current = readers.operation(operationId);
    const { termsHash, terms: { listing, seller, price } } = current;
    const until = Math.min(expiresAt, stepDeadlineOf(current));
    const facts = [['Purchase', operationId], ['Listing', `${listing.listingId} v${listing.version}`],
      ['Seller', seller.claim], ['Payee', seller.payee], ['Price', `${price.amount} DEM`], ['Answer before', new Date(until).toISOString()]];
    const card = { headline: 'Open orders changed. Continue this purchase?', digest: termsHash,
      rows: facts.flatMap(([label, text]) => wholeTextRows(label, text).slice(0, -1)) };
    const check = () => demand(readers.operation(operationId).termsHash === termsHash, 'approval_prompt_mismatch');
    const answer = await askOrders(operationId, card, until, orders, check);
    if (answer !== 'approved') refuse(answer === 'declined' ? 'approval_declined' : 'approval_expired');
    resuming.requireRunning();
    demand(clock.now() < until, 'approval_expired');
    check();
  }

  /** One local decision for exactly the list shown. Only the client stores the answer. */
  async function askOrders(operationId, card, expiresAt, orders, check, takeLease) {
    for (let round = 0; round < 3; round++) {
      const reviewed = structuredClone(orders);
      const question = openPaidOrderCard(card, reviewed);
      const answer = await pages.showDecisionPage({ card: question.card, expiresAt }, takeLease?.());
      if (answer !== 'approved') return answer;
      if (question.card.ordersOmitted) return 'declined';
      check();
      if (!question.operationIds.length) return answer;
      resuming.requireRunning();
      if (clock.now() >= expiresAt) return 'expired';
      try {
        // The client saves the yes only for the whole list that the page showed.
        const result = orderResult(await service.acknowledgePaidOrders({ operationId, token: readers.token(operationId), operationIds: question.operationIds }, reviewed));
        demand(result !== false && !result?.refused, 'buyer_operation_refused');
        return answer;
      } catch (error) { orders = changedOrders(error); }
    }
    refuse('open_paid_order');
  }

  /** Show the first approval and resolve its answer. The person sees the whole text that the wallet signs first. */
  async function askFirst(operation, { listingId, version }, orders, takeLease) {
    const { id: operationId, terms: { seller, price, buyer } } = operation, { offering, seller: shown } = operation.state.protocol.listing;
    gates.payee(operation);
    const expiresAt = decisionDeadlineMs(approvalDeadlineMs(operation), clock);
    // A purchase that does not fit gets no question. Report a lock or stop that keeps it open.
    try { requireRoom(price.amountOs); } catch (error) {
      const ended = await endPurchase(operationId, error.code).catch(() => null);
      if (ended?.status === 'agreement_pending' && ['journal_locked', STOPPED].includes(ended.outcome?.code)) return { held: ended };
      throw error;
    }
    const { message } = await service.agreementBeginRequest({ operationId, token: readers.token(operationId), address: buyer.wallet });
    let card;
    try {
      const prompt = wholeTextRows('Text your wallet will sign', message);
      const facts = [['Approval', 'Start'], ['Seller', seller.claim], ['Listing', `${listingId} v${version}`], ['Price', `${price.amount} DEM`], ['Payee', seller.payee],
        ['Network', purchaseLabels(operation).network], ['Purchase expires', operation.expiresAt], ...paidWriteLines(PAID_WRITE_FEE_CEILING_OS).map(line => ['Costs besides the price', line])];
      card = {
        headline: `START the purchase of ${listingId}`, rows: [...facts.flatMap(([label, value]) => wholeTextRows(label, value).slice(0, -1)), ...prompt], digest: prompt.at(-1)[1],
        untrusted: [['Title', offering.title], ['Description', offering.description], ['Seller name', shown.displayName]].flatMap(([label, text]) => text ? untrustedRows(label, text) : []),
      };
    } catch (error) { throw beforeApproval(error); }
    // The code is the same when the deadline has passed before the page and when the page's time runs out before its link works.
    try {
      return await askOrders(operationId, card, expiresAt, orders, () => assertShownText(card, readers.operation(operationId).state.protocol.sessionBegin?.buyerProofMessage), takeLease);
    } catch (error) { throw error?.code === 'approval_expired' ? new DeadlineRefused(error.code, error.code) : beforeSigning(error); }
  }

  /** The view of a purchase without a usable approval, or null when its history or state shows more than the first approval or its records do not match. */
  function unansweredView(operation, code, retry, expiryText) {
    const view = mapPurchaseView(operation);
    if (view.outcome.code === 'purchase_held_unmatched') return null;
    const history = historyOf(readers, operation.id)?.filter(({ type }) => !['cancelled', 'expired'].includes(type)), kept = operation.state.protocol;
    if (earlierAttemptsOf(history).possibleDispatch || kept.sessionBegin?.body || kept.sessionDelegation || kept.planned || kept.walletAnchor) return null;
    const answer = markRefusalProof(Object.freeze({ ...view, outcome: Object.freeze({ class: 'refused', code, retry, transportInvoked: false }), next: 'none', message: expiryText ?? plainRefusal(code) }), 'before-signing');
    if (expiryText) expiredSaves.set(answer, expiryText);
    return answer;
  }
  /** Cancel a purchase without a usable approval. The saved purchase then says whether it ended; the client saves an expiry before it refuses the cancel. */
  async function endPurchase(operationId, code, expiryText) {
    const end = async () => {
      resuming.requireRunning();
      let isSettled = true;
      try { await service.cancel({ accountId, operationId }); } catch (error) { isSettled = error?.code === 'invalid_state'; }
      const operation = readers.operation(operationId), { status } = operation;
      if (['settled_verified', 'payment_failed', 'payment_mismatch', ...PAYMENT_OUT].includes(status)) return mapPurchaseView(operation);
      return unansweredView(operation, code, isSettled && PURCHASE_FINISHED_STATUSES.includes(status) ? 'explicit-new' : 'none', expiryText) ?? mapPurchaseView(operation, { clientResult: new OperationError(code, code) });
    };
    try { return await journal.withLock(end); } catch (error) {
      if (!['journal_locked', STOPPED].includes(error?.code)) throw error;
      const operation = readers.operation(operationId);
      const view = operation.status === 'agreement_pending' && unansweredView(operation, error.code, 'none');
      return view ? sayOpenDecision(view, operation, code === 'approval_declined', clock.now()) : mapPurchaseView(operation);
    }
  }
  /** Whether the journal has the first approval of a purchase as open. It takes no lock. */
  const isFirstOpen = async purchaseId => (await journal.read()).approvals?.[purchaseId]?.[1]?.closed === false;
  /**
   * End a purchase whose saved time is over, each only on saved proof: a Start that sent nothing with its cleanup, which frees its amounts,
   * and one that was never approved or whose recorded order was never paid with a cancel, which frees none. Every other one stays as it is,
   * and so does one whose reservations do not match, unless the cleanup proves that only its own release was cut off.
   */
  async function endOverdue({ id, status, expiresAt, state: { protocol } }) {
    resuming.requireRunning();
    if (!(approvalDeadlineMs({ expiresAt }) <= clock.now())) return;
    if (ENDED.includes(status) && !protocol.agreement?.anchorReceipt && !protocol.nativePaymentLaneIssued && !isUnmatched(id)) {
      // An issued order has its own check under the wallet lock. A closed unsent order keeps both amounts too.
      let saved, kept = { records: {}, slots: {} };
      try { saved = withMoved(await journal.read(), id); kept = purchaseRecords(saved, id); } catch { /* Cleanup checks the records under the lock. */ }
      resuming.requireRunning();
      const { records, slots } = kept, order = slots['1:anchor-create'];
      if (order?.writeState === 'issued' || (UNSENT_CLAIM.includes(order?.writeState) && !order.closed)) return;
      if (records[1]?.closed === true && order?.closed === true && order.writeState === 'unsent'
        && !records[2] && !slots['2:payment'] && !saved.entries?.[id]?.payment && !saved.settlementIntents?.some(row => row.purchaseId === id && row.state === 'open')) return;
    }
    const isRecorded = Boolean(protocol.agreement?.anchorReceipt);
    if (isRecorded && isUnmatched(id)) return;
    if (!isRecorded && (await resumeStartStage({ purchaseId: id, operationId: id, stage: 'cleanup' })).diagnostics) return;
    // An order that has ended needs the lock only while its first approval is open.
    if (UNPAID.includes(readers.operation(id).status) || await isFirstOpen(id)) await journal.withLock(async owner => {
      resuming.requireRunning();
      const { approvals, useIntents } = journal.approvalView(owner), operation = readers.operation(id);
      if (isRecorded && operation.status === 'awaiting_approval' && await payDriver.endHeldOrder(owner, id)) return;
      const end = endingOf({ ...operation, status: 'cancelled' }, historyOf(readers, id))?.code;
      const isPayStarted = !UNPAID.includes(operation.status) || approvals[id]?.[2] || useIntents[id]?.['2:payment'];
      if (canReadIssuance && isRecorded && !isPayStarted) {
        if (end === 'order_recorded_never_paid' && approvalDeadlineMs(operation) <= clock.now()) {
          // A different process may have saved the CREATE but not its journal entry.
          // Restore that proof before asking the keyless reader about an unsigned payment.
          if (!journal.liveView().entries[id] && !await reconciliation.completeOrder(owner, id)) return;
          const result = await payDriver.endUnclaimed(owner, id);
          if (result.confirmedCancellation && !resuming.isStopped()) await reconciliation.run(owner, { purchaseId: id });
        }
        return;
      }
      // When the time is over, the client saves the expiry and then refuses the cancel. The saved status decides.
      if (!isPayStarted && ['cancelled_unpaid', 'order_recorded_never_paid'].includes(end)) await service.cancel({ accountId, operationId: id }).catch(error => { if (error?.code !== 'invalid_state') throw error; });
      // An unconfirmed order still has its first approval open. A close that fails changes no outcome: the callers go on, and the next call repeats it.
      const current = readers.operation(id);
      if (approvals[id]?.[1]?.closed === false && ENDED.includes(current.status)) {
        await guard.closeBinding(owner, { purchaseId: id, approval: 1 });
      }
    });
  }

  /** A repeat of the ended order gets one check unless opening the wallet already checked it for this call. */
  async function recheckOrder(operation, isJustOpened) {
    const protocol = operation?.state?.protocol;
    if (!ENDED.includes(operation?.status) || !protocol || protocol.agreement || protocol.walletAnchorReceipt
      || protocol.nativePaymentLaneIssued || isUnmatched(operation.id) || isStopped()) return;
    const purchaseId = operation.id;
    return journal.withLock(async owner => {
      const order = journal.approvalView(owner).useIntents[purchaseId]?.[ANCHOR_SLOT];
      if (isStopped() || !(UNSENT_CLAIM.includes(order?.writeState)
        || (order?.writeState === 'issued' && protocol.walletAnchorClaimed))) return;
      if (!isJustOpened && !order.closed) await reconciliation.run(owner, { purchaseId });
      return true;
    }).catch(() => {});
  }

  /** Read the chain again for the payment of a repeated purchase, then its journal and ledger. A failure changes nothing, and the view shows what is
   * saved. While this process still pays for it, that step holds the lock and reads the result itself, so this doesn't wait for it. */
  async function recheckPayment(purchaseId) {
    if (!paying.has(purchaseId)) await journal.withLock(async owner => {
      await reconciliation.recheckPayments(owner, purchaseId);
      if (!isStopped()) await reconciliation.run(owner, { purchaseId });
    }).catch(() => {});
  }

  /** Read this purchase alone back from the chain under the wallet's lock, unless the opening of this part has just done that for every purchase.
   * The view says `verified: true` only when the client's saved status and the journal then name the same proven end of the payment and no step
   * holds the purchase. It asks no seller, opens no page and signs nothing. */
  const freshStatus = (purchaseId, isJustOpened) => journal.withLock(async owner => {
    const isRead = !isStopped() && (isJustOpened || await reconciliation.run(owner, { purchaseId }) !== 'pending');
    const operation = readers.operation(purchaseId), payment = journal.liveView().entries[purchaseId]?.payment;
    const isDecided = (operation.status === 'settled_verified' && payment === 'done') || (operation.status === 'superseded' && payment === 'failed');
    return Object.freeze({ ...await mapWithBinding(operation), verified: isRead && isDecided && !reconciliation.heldStep(purchaseId) });
  });

  const isUnmatched = purchaseId => reconciliation.heldStep(purchaseId) === 'unmatched-reservation';
  /** A held approval uses the same saved view even before its deadline. Only the locked check can end it. */
  const isOverdue = kept => (approvalDeadlineMs(kept) <= clock.now() && (UNPAID.includes(kept.status) || (ENDED.includes(kept.status) && (isKept(kept.id) || isUnmatched(kept.id)))))
    || (kept.status === 'awaiting_approval' && payDriver.holdsApproval(kept, historyOf(readers, kept.id)));

  /** What is saved of a purchase, and after that the wallet's purchase journal, which has each claim before anything can leave. */
  const savedOf = async purchaseId => ({ operation: readers.operation(purchaseId), history: historyOf(readers, purchaseId), snapshot: withMoved(await journal.read(), purchaseId),
    heldStep: reconciliation.heldStep(purchaseId), unsentRequest: reconciliation.unsentRequest?.(purchaseId) });
  /** The client starts no purchase while another one is open. When that one is a Start without a payment, its refusal says which one it is. */
  async function withOpenStart(refusal) {
    if (refusal?.code !== 'unpaid_purchase_account_limit' || isSellerAnswer(refusal)) return refusal;
    try {
      const [open, ...more] = openStarts();
      if (!more.length) nameOpenStart(refusal, await savedOf(open.id));
    } catch { /* The refusal stays as it is. */ }
    return refusal;
  }
  /** The same calls, whose views say of a Start that has not finished what its saved records prove. */
  const sayingStarts = ({ buy, resume, ...others }) => {
    const saying = call => async (...given) => { const view = await call(...given); return sayStart(view, () => savedOf(view.purchaseId)); };
    return { ...others, buy: saying(buy), resume: saying(resume), status: canReadIssuance ? saying(others.status) : others.status };
  };

  return Object.freeze(sayingStarts({
    /** Buy or repeat a purchase. `isJustOpened` says that the same call opened this part, which has asked for every held delivery already. */
    async buy(args, { isJustOpened = false } = {}) {
      const { newPurchase, ...request } = purchaseInput(args, 'newPurchase');
      if (STDIO_PURCHASE_ACTIVATION !== 'testnet-tp1') refuse('funded_purchase_unavailable');
      if (stopGuard(() => guards.effectsStopped())()) refuse('writes_stopped', 'writes_stopped', { reason: guards.effectsStoppedReason() });
      if (journal.claimMark) await journal.claimMark.check();
      const idempotencyKey = newPurchase ? `stdio-new:${randomUUID()}` : firstPurchaseKey(request);
      const known = newPurchase ? null : readers.operationByKey(idempotencyKey), isKnown = known !== null, prepare = () => gates.prepare({ accountId, ...request, idempotencyKey });
      // No repeat finds a purchase that was started as a new one, so each call first ends the overdue ones of its Listing. A failure ends nothing.
      let folderError;
      if (!isKnown) {
        try { requireSeparateFolders(); } catch (error) {
          if (newPurchase || !isClaimRefusal(error) || error.code !== 'funded_purchase_unavailable') throw error;
          folderError = error;
        }
        if (!folderError) await payDriver.endUnclaimed();
      }
      const purchases = orElse(() => purchasesOf(request), []);
      resuming.requireRunning();
      for (const found of purchases) if (found.id !== known?.id && (!folderError || found.status === 'agreement_pending')) {
        try { if (isOverdue(found)) await endOverdue(readers.operation(found.id)); } catch { /* It stays as it is. */ }
        resuming.requireRunning();
      }
      if (folderError) throw folderError;
      if (isKnown && !isJustOpened) await recheckOrder(known);
      if (isKnown && isOverdue(known)) {
        // A failure ends nothing, and the saved purchase says how far it came.
        await endOverdue(known).catch(() => {});
        // A stop that appeared meanwhile held the ending back, and then the answer is that stop.
        const left = readers.operation(known.id), isHeldBack = isStopped() && isOverdue(left);
        // The client's prepare would save an expiry here without any proof, so a purchase that did not end is only shown.
        if (UNPAID.includes(left.status) || isHeldBack) {
          gates.agreement(left);
          const view = mapPurchaseView(left, { isHeldBack });
          return nameKept(view, isKept(left.id, await mayBeReserved(left)));
        }
      }
      if (isKnown && (PAYMENT_OUT.includes(known.status) || (!isJustOpened && (known.status === 'superseded' || deliveryDue(known, () => historyOf(readers, known.id), clock.now()))))) await recheckPayment(known.id);
      let firstLease = null;
      const takeFirstLease = () => { const lease = firstLease; firstLease = null; return lease; };
      const closeFirstLease = () => { if (firstLease) { const lease = firstLease; firstLease = null; orElse(() => lease.close()); } };
      if (!isKnown) {
        if (guard.paymentClockReady() !== true) throw beforeApproval(new OperationError('payment_clock_unavailable', 'payment_clock_unavailable'));
        requirePassword();
        await gates.beforeNew().catch(async error => {
          if (!isJustOpened && error?.details?.stage === 'payment') await completePayment(error);
          else await completeOrder(error, isJustOpened);
          resuming.requireRunning();
          return gates.beforeNew();
        });
        resuming.requireRunning();
        requireLimit(0n);
        const { listing, price } = await requirePurchasable(request);
        await requireAdmitted(listing);
        await gates.cost().catch(error => { throw beforeApproval(error); });
        // A purchase that does not fit is refused before it is saved. The saved price is compared again before the page.
        if (price && !isAnotherOpen()) requireRoom(price.amountOs);
        // Check for a controlling terminal before saving so a missing terminal leaves no open purchase behind.
        firstLease = orRefuse(() => terminal.acquire(), noTerminal);
      }
      let id, created, openPaidOrders, operation, answer;
      try {
        // The key was free a moment ago, so a conflict now is another process with the same request: read what it saved, once.
        ({ operation: { id }, created, openPaidOrders } = await prepare().catch(async error => { if (isKnown) throw error; if (error?.code !== 'idempotency_conflict') await endEarlier(error); return prepare(); })
          .catch(async error => { throw await withOpenStart(error); }));
        operation = readers.operation(id);
        if (!created) {
          closeFirstLease();
          if (operation.status === 'agreement_pending') gates.payee(operation);
          if (operation.status === 'awaiting_approval' && asking.has(operation.id) && approvalDeadlineMs(operation) > clock.now()) {
            return Object.freeze({ ...mapPurchaseView(operation), outcome: Object.freeze({ class: 'progress', code: 'purchase_in_progress', retry: GO_ON, transportInvoked: null }), next: GO_ON });
          }
          // The saved status does not say whether the person declined or did not answer, so both get one code that is true either way.
          // Only a yes reserves an amount, so a purchase that has one in the ledger, freed or not, shows how it ended.
          const isEnded = ['cancelled', 'expired'].includes(operation.status), unread = await mayBeReserved(operation);
          const view = (isEnded && !hasDebit(id, () => true, unread) ? unansweredView(operation, 'approval_not_given', 'explicit-new') : null) ?? await mapWithBinding(operation);
          return nameKept(view, isKept(id, unread));
        }
        createdHere.add(id);
        try {
          const supportsOrders = typeof service.acknowledgePaidOrders === 'function';
          demand(supportsOrders ? Array.isArray(openPaidOrders) : openPaidOrders === undefined, 'open_paid_order_unknown');
          answer = await askFirst(operation, request, openPaidOrders ?? [], takeFirstLease);
        } catch (error) {
          const listRefused = ['open_paid_order_unknown', 'open_paid_order'].includes(error?.code) && !isSellerAnswer(error);
          const ended = error instanceof DeadlineRefused || listRefused ? await endPurchase(id, error.code) : null;
          if (ended && (error.code === 'approval_expired' || ended.status === 'agreement_pending')) return ended;
          // Once something may have left, the answer is a view and never a refusal.
          const left = leftView(id, error);
          if (left) return left;
          throw error;
        }
      } finally {
        closeFirstLease();
      }
      if (answer?.held) return answer.held;
      if (answer !== 'approved') return endPurchase(id, answer === 'declined' ? 'approval_declined' : 'approval_expired');
      // Approval 1 was given: Start adds no before-approval or before-signing mark (except gates.agreement in the step frame before any send).
      try {
        const started = await start(readers.operation(id));
        const after = readers.operation(id);
        if (started.outcome.class === 'progress' && after?.status === 'awaiting_approval' && after.state?.protocol?.agreement?.anchorReceipt && after.state?.protocol?.sellerReceipt) {
          paying.add(id);
          return paidView(id, await payDriver.pay({ purchaseId: id, operationId: id, priceOs: BigInt(after.terms.price.amountOs), deadlineAt: approvalDeadlineMs(after) }));
        }
        return started;
      } catch (error) {
        if (isClaimRefusal(error)) throw error;
        if (error instanceof FirstApprovalExpired && !isStopped()) return endPurchase(id, error.code, error.message);
        // An amount that stays reserved is named too, also when nothing can have left.
        const left = leftView(id, error) ?? (isKept(id) ? withKept(mapPurchaseView(readers.operation(id), { clientResult: error })) : null);
        if (left) return left;
        throw error;
      } finally { paying.delete(id); }
    },
    /** Continue one saved purchase by its ID, as far as its saved state allows. An amount that stays reserved is named, and `isJustOpened` used, as in `buy`. */
    async resume(input, { isJustOpened = false } = {}) {
      demand(isObject(input) && Reflect.ownKeys(input).length === 1 && Object.hasOwn(input, 'purchaseId'), 'purchase_id_invalid');
      const { purchaseId: askedId } = input;
      demand(isPurchaseId(askedId), 'purchase_id_invalid');
      if (STDIO_PURCHASE_ACTIVATION !== 'testnet-tp1') refuse('funded_purchase_unavailable');
      if (journal.claimMark) await journal.claimMark.check();
      let view = await payDriver.resume({ purchaseId: askedId }, { isJustOpened });
      const { purchaseId } = view;
      if (!paidViews.has(view) && ENDED.includes(view.status)) {
        const rejected = view.status === 'agreement_rejected' && view.outcome.code === 'purchase_reconciliation_incomplete';
        const issued = (!isJustOpened || rejected) && await recheckOrder(readers.operation(purchaseId), isJustOpened);
        if (issued && rejected && !isStopped()) view = mapPurchaseView(readers.operation(purchaseId));
      }
      return paidViews.has(view) ? paidView(purchaseId, view) : nameKept(view, isKept(purchaseId, await mayBeReserved(readers.operation(purchaseId))));
    },
    /** The saved purchase as it is. It reads no node, page or wallet, and it is never proof of a payment. With `isFresh` it reads the chain first
     * and says in `verified` whether that proved the end of the payment. `isJustOpened` is used as in `buy`. */
    async status(purchaseId, { isFresh = false, isJustOpened = false } = {}) {
      if (!isPurchaseId(purchaseId)) refuse('purchase_id_invalid');
      if (journal.claimMark) await journal.claimMark.check();
      const saved = readers.operation(purchaseId) ?? refuse('purchase_not_found');
      if (isFresh) return freshStatus(purchaseId, isJustOpened);
      const view = await mapWithBinding(saved);
      return !canReadIssuance && (view.status === 'payment_handoff' || PURCHASE_FINISHED_STATUSES.includes(view.status)
        || reconciliation.heldStep(purchaseId) === 'payment-readback-unavailable')
        ? sayStart(view, () => savedOf(purchaseId)) : view;
    },
    diagnostics() {
      const stopped = guards.effectsStoppedReason();
      return { fundedPurchaseAvailable: STDIO_PURCHASE_ACTIVATION === 'testnet-tp1' && mode === 'keystore' && stopped === null, activation: STDIO_PURCHASE_ACTIVATION, walletMode: mode, stopped };
    },
  }));
}

/** The two purchase tools over `{buy, resume, status}`, as functions that never throw: `{result, isError}` holds a view or a closed refusal.
 * `onError` gets each caught error and must not throw. */
export function createPurchaseTools(buyer, onError = () => {}) {
  needFunctions(buyer?.buy, buyer?.resume, buyer?.status);
  const answering = run => async args => { try { return { result: await run(args), isError: false }; } catch (error) { onError(error); return { result: toolRefusal(error), isError: true }; } };
  const buy = answering(args => {
    const input = purchaseInput(args, 'new_purchase');
    return Object.hasOwn(input, 'purchaseId') ? buyer.resume(input) : buyer.buy(input);
  });
  return Object.freeze({ buy, status: answering(args => buyer.status(args?.purchaseId)) });
}

/** The ports of `createBuyerAdapter` for a start without a purchase store. Every function refuses purchase_store_unavailable and opens nothing. */
export function unboundPurchasePorts() {
  const refuses = () => refuse('purchase_store_unavailable'), rejects = async () => refuses();
  const port = (names, answer = rejects) => Object.freeze(Object.fromEntries(names.map(name => [name, answer])));
  return { accountId: null, service: port(PURCHASE_SERVICE_MEMBERS), protocol: port(['supportsMode', 'assertSellerReceiptReservation']), readers: port(['operation', 'operationByKey', 'history', 'token'], refuses),
    walletFor: rejects, guard: Object.freeze({ ...port(['beginStep', 'reapproval']), paymentClockReady: refuses }), lane: port(['coverage', 'registerStep']), reconciliation: Object.freeze({ requireReconciled: rejects, heldStep: refuses }),
    journal: port(['withLock', 'read', 'isLive']), verifier: port(['verify']), assertPayeeAllowed: refuses, ledger: port(['checkPurchase'], refuses),
    anchorPermit: port(['withStep']), savedPurchases: port(['savePurchase', 'getPurchase', 'saveCharge', 'getCharge']), binding: Object.freeze({}), purchasesOf: refuses, isSellerAdmitted: rejects };
}
