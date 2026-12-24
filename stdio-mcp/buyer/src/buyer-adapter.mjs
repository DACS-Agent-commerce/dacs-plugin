// The buyer's purchase flow: a new purchase up to its first approval, the frame that every later step runs in, and the view of a saved
// purchase. Only `buy` starts a purchase, and it refuses while purchases are held.
import { createHash, randomUUID } from 'node:crypto';
import { OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { STDIO_PURCHASE_ACTIVATION } from './activation.mjs';
import { operationIsOver } from './approval-records.mjs';
import { projectBuyerListing } from './listing.mjs';
import { earlierAttemptsOf, endingOf, isClientAnswer, limitRefusal, outcomeOf, plainRefusal, toolRefusal } from './outcomes.mjs';
import { assertShownText, pageAnswer, pageFailure, paidWriteLines, purchaseLabels, stopGuard, untrustedRows, wholeTextRows } from './page.mjs';
import { createPurchaseGates, purchaseInput } from './purchase-gates.mjs';
import { isPurchaseId } from './purchase-id.mjs';
import { PURCHASE_FINISHED_STATUSES, PURCHASE_HANDOFF_TTL_MS, PURCHASE_SERVICE_MEMBERS } from './purchase-store.mjs';

const refuse = (code, message = code, details) => { throw new OperationError(code, message, details && Object.freeze(details)); };
const needFunctions = (...members) => { if (!members.every(member => typeof member === 'function')) refuse('buyer_operation_refused'); };
/** The saved history of a purchase, or null when it cannot be read. */
const historyOf = (readers, purchaseId) => { try { const history = readers.history(purchaseId); return Array.isArray(history) ? history : null; } catch { return null; } };

/** A deadline refused here, before any page. Only this ends the purchase it belongs to: a page that fails does not. */
class DeadlineRefused extends OperationError {}
function decisionDeadlineMs(expiresAt, clock) {
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0) throw new DeadlineRefused('approval_expiry_invalid', 'approval_expiry_invalid');
  if (expiresAt <= clock.now()) throw new DeadlineRefused('approval_expired', 'approval_expired');
  return expiresAt;
}
/** The saved end of the time to answer, in milliseconds, or NaN. */
const approvalDeadlineMs = ({ expiresAt }) => typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;

const isPairs = rows => Array.isArray(rows) && rows.every(row => Array.isArray(row) && row.length === 2 && row.every(part => typeof part === 'string'));
const isCard = card => typeof card?.headline === 'string' && typeof card.digest === 'string' && isPairs(card.rows) && (card.untrusted === undefined || isPairs(card.untrusted));
const orRefuse = (run, refusal) => { try { return run(); } catch (error) { throw refusal(error); } };
const noTerminal = () => new OperationError('approval_terminal_unavailable', 'approval_terminal_unavailable');

/**
 * Ask a person about one `{card, expiresAt}` on a page of its own and resolve 'approved', 'declined' or 'expired'. Everything else, a stop
 * included, refuses. The receiver holds `{page, terminal, guards, clock}`. The link goes to the terminal once and works only after that.
 */
export async function showDecisionPage(request) {
  const { page, terminal, guards, clock } = this, expiresAt = decisionDeadlineMs(request?.expiresAt, clock), { card } = request;
  if (!isCard(card)) refuse('buyer_operation_refused');
  const lease = orRefuse(() => terminal.acquire(), noTerminal);
  let handle, answer, failure;
  try {
    try { handle = await page.prepare({ card, expiresAt, stopped: stopGuard(() => guards.effectsStopped()) }); } catch (error) { throw pageFailure(error); }
    orRefuse(() => lease.write(handle.url), noTerminal);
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
 * reverse whatever happens. A failure is passed on as it is and nothing is tried again.
 */
export function createStepFrame({ readers, walletFor, guard, lane, reconciliation, journal, clock, gates }) {
  needFunctions(gates?.agreement, gates?.payee, gates?.freeFor);
  return async function runStepFrame({ purchaseId, operationId, priceOs, stages, deadlineAt, approval, preflight, rollover, record, work, afterPreflight, afterCleanup }) {
    const isRenewalPage = !stages.length && afterPreflight !== undefined, markHistory = () => historyOf(readers, purchaseId)?.length ?? null;
    needFunctions(...(isRenewalPage ? [afterPreflight] : [record, work]), ...(afterCleanup === undefined ? [] : [afterCleanup]));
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
        const wallet = await walletFor(owner, { ...step, priceOs, stages });
        releases.unshift(() => wallet.close());
        result = await work({ owner, wallet, operation, token: readers.token(purchaseId), historyMark, markHistory });
      } catch (error) { failures.push(error); }
      for (const release of releases) try { await release(); } catch (error) { failures.push(error); }
      if (failures.length) throw failures[0];

      if (afterCleanup) {
        const needOwner = () => { if (!journal.isLive(owner)) refuse('purchase_lane_owner_required'); };
        needOwner();
        await afterCleanup({ owner, result });
        needOwner();
      }
      return result;
    });
  };
}

const REAPPROVE = 'session_gone_reapprove';
/**
 * Build `mapPurchaseView(operation, {historyMark, clientResult})`. With `clientResult`, a client's answer or error or a caller's
 * `{code, message}`, the view says what it means. `historyMark` is the history length right before that request. Without it the view says only
 * what the saved purchase proves, and never that something was refused. A `message` is the caller's own fixed text, never an error's.
 */
export function createPurchaseViewMapper({ readers, guard, guards, clock, handoffTtlMs, outcomeOf, heldStep }) {
  needFunctions(heldStep);
  return function mapPurchaseView(operation, { historyMark, clientResult } = {}) {
    const { id: purchaseId, status, createdAt } = operation, protocol = operation.state?.protocol ?? {}, history = historyOf(readers, purchaseId);
    const whole = earlierAttemptsOf(history), isUntouched = !whole.possibleDispatch, isAgreeing = status === 'agreement_pending';
    const isHeld = !clientResult && heldStep(purchaseId) === 'unmatched-reservation';
    // Whatever is not one of the client's own answers, also a plain error of the approval guard, does not prove that nothing left when
    // the history shows more, also after the mark.
    const isLocal = clientResult !== undefined && !isClientAnswer(clientResult);
    const retained = history?.findLast(entry => typeof entry?.data?.code === 'string')?.data.code;
    const isRenewed = () => {
      try {
        const { open, expiresAt, sessionPublicKey } = guard.reapproval(purchaseId);
        return open === true && expiresAt > clock.now() && sessionPublicKey === protocol.sessionDelegation.payload.sessionPublicKey;
      } catch { return false; }
    };
    const reapprovalRequired = retained === REAPPROVE, reapprovalClosed = clientResult?.code === REAPPROVE || (reapprovalRequired && !isRenewed());
    const handoffEnd = Date.parse(createdAt) + handoffTtlMs;
    const answered = outcomeOf(isHeld ? { code: 'purchase_reconciliation_incomplete', step: 'unmatched-reservation' }
      : clientResult ?? { code: reapprovalRequired && !reapprovalClosed ? undefined : retained }, {
      earlierAttempts: isLocal && !isUntouched ? whole : earlierAttemptsOf(history, historyMark),
      context: { knownPurchase: true, handoffExpired: Number.isSafeInteger(handoffEnd) && clock.now() >= handoffEnd, recordedSuspension: protocol.sellerSuspension,
        reapprovalRequired, reapprovalClosed, stopReason: clientResult && guards.effectsStoppedReason() },
    });
    const kept = (cls, code, retry, transportInvoked = isUntouched ? false : null) => Object.freeze({ class: cls, code, retry, transportInvoked });
    const savedOutcome = () => {
      if (answered.class === 'suspended') return answered;
      if (operationIsOver(operation)) return protocol.stage === 'completed' && status === 'settled_verified' ? kept('result', status, 'none', true) : kept('readback-only', status, 'none');
      if (answered.class === 'readback-only') return answered;
      return kept(isAgreeing && isUntouched && approvalDeadlineMs(operation) > clock.now() ? 'progress' : 'unknown', isAgreeing ? 'purchase_in_progress' : status, 'resume');
    };
    const ending = clientResult && answered.code === 'writes_stopped' ? null : endingOf(operation, history);
    const heldAnswer = isHeld || (answered.class === 'held' && answered.code === 'purchase_held_unmatched' && answered.transportInvoked === null);
    const outcome = heldAnswer ? answered : ending ? kept('readback-only', ending.code, 'none') : clientResult ? answered : savedOutcome();
    const isUnpaidOrder = ending?.code === 'order_recorded_never_paid', labels = purchaseLabels(operation);
    const given = clientResult instanceof Error ? undefined : clientResult?.message;
    return Object.freeze({
      purchaseId, outcome, status: isUnpaidOrder ? ending.code : status, stage: protocol.stage ?? null,
      approvals: Object.freeze({ 1: protocol.sessionBegin?.body || protocol.sessionDelegation || protocol.planned ? 'approved' : isAgreeing ? 'open' : 'none',
        2: protocol.nativePaymentLaneIssued === true ? 'approved' : status === 'awaiting_approval' ? 'open' : 'none' }),
      labels: isUnpaidOrder ? Object.freeze({ ...labels, status: ending.text }) : labels,
      next: outcome.retry !== 'resume' ? 'none' : reapprovalClosed && !heldAnswer && outcome.class !== 'suspended' ? 're-approve' : 'resume',
      message: typeof given === 'string' ? given : heldAnswer ? plainRefusal('purchase_held_unmatched')
        : ending?.text ?? (outcome.class === 'refused' && isUntouched ? toolRefusal(clientResult).message : null) ?? null,
    });
  };
}

/** A refusal made before anything was signed, marked so that its fixed text may be shown. */
const beforeSigning = error => error instanceof OperationError && plainRefusal(error.code) !== null
  ? new OperationError(error.code, plainRefusal(error.code), Object.freeze({ beforeSigning: true })) : error;

/**
 * The buyer's `{buy, resume, status, diagnostics}` over ports that it does not build. `ledger` is the wallet's own spending ledger, which is
 * only read. `buy` ends after the first approval with start_stage_unbuilt: this file reserves nothing and opens no wallet.
 */
export function createBuyerAdapter({ accountId, service, readers, getListing, walletFor, guard, reconciliation, journal, page, terminal, guards, verifier, mode, clock, assertPayeeAllowed, ledger }) {
  needFunctions(getListing, walletFor, assertPayeeAllowed, readers?.operation, readers?.operationByKey, readers?.history, readers?.token, reconciliation?.heldStep, ledger?.checkPurchase);
  const gates = createPurchaseGates({ service, journal, assertPayeeAllowed });
  const mapPurchaseView = createPurchaseViewMapper({ readers, guard, guards, clock, handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, outcomeOf, heldStep: id => reconciliation.heldStep(id) });
  const pages = { page, terminal, guards, clock, showDecisionPage: showDecisionPage.bind({ page, terminal, guards, clock }) };

  /** Throw unless the Listing, read and checked now, is the requested one and for sale. */
  async function requirePurchasable(request) {
    let isHeld = false;
    const noting = { async verify(asked) { try { return await verifier.verify(asked); } catch (error) { isHeld = error?.code === 'profile_not_admitted'; throw error; } } };
    const projection = await projectBuyerListing(await getListing({ ...request }), { request, verifier: noting, activation: STDIO_PURCHASE_ACTIVATION, mode });
    if (isHeld) refuse('profile_not_admitted');
    if (projection.purchasable !== true) refuse('listing_not_transactable', 'the listing is not available for purchase');
  }

  /** Throw unless today's limit leaves room for `needOs`. With 0n that is a limit that is there and readable. A later reservation compares again and decides. */
  function requireLimit(needOs) {
    try { ledger.checkPurchase(needOs, 'purchase'); } catch (error) { const code = limitRefusal(error); throw beforeSigning(new OperationError(code, code)); }
  }

  /** Show the first approval and resolve its answer. The person sees the whole text that the wallet signs first. */
  async function askFirst(operation, { listingId, version }) {
    const { id: operationId, terms: { seller, price, buyer } } = operation, { offering, seller: shown } = operation.state.protocol.listing;
    gates.payee(operation);
    const expiresAt = decisionDeadlineMs(approvalDeadlineMs(operation), clock);
    requireLimit(BigInt(price.amountOs) + 2n * BigInt(PAID_WRITE_FEE_CEILING_OS));
    const { message } = await service.agreementBeginRequest({ operationId, token: readers.token(operationId), address: buyer.wallet });
    const prompt = wholeTextRows('Text your wallet will sign', message);
    const facts = [['Approval', 'Start'], ['Seller', seller.claim], ['Listing', `${listingId} v${version}`], ['Price', `${price.amount} DEM`], ['Payee', seller.payee],
      ['Network', purchaseLabels(operation).network], ['Answer before', operation.expiresAt], ...paidWriteLines(PAID_WRITE_FEE_CEILING_OS).map(line => ['Costs besides the price', line])];
    const card = {
      headline: `START the purchase of ${listingId}`, rows: [...facts.flatMap(([label, value]) => wholeTextRows(label, value).slice(0, -1)), ...prompt], digest: prompt.at(-1)[1],
      untrusted: [['Title', offering.title], ['Description', offering.description], ['Seller name', shown.displayName]].flatMap(([label, text]) => text ? untrustedRows(label, text) : []),
    };
    const answer = await pages.showDecisionPage({ card, expiresAt });
    if (answer === 'approved') assertShownText(card, readers.operation(operationId).state.protocol.sessionBegin?.buyerProofMessage);
    return answer;
  }

  /** The view of a purchase that ended without a yes, or null when its history or state shows more than the first approval. */
  function unansweredView(operation, code, retry) {
    const history = historyOf(readers, operation.id)?.filter(({ type }) => !['cancelled', 'expired'].includes(type)), kept = operation.state.protocol;
    if (earlierAttemptsOf(history).possibleDispatch || kept.sessionBegin?.body || kept.sessionDelegation || kept.planned || kept.walletAnchor) return null;
    const view = mapPurchaseView(operation);
    if (view.outcome.code === 'purchase_held_unmatched') return view;
    return Object.freeze({ ...view, outcome: Object.freeze({ class: 'refused', code, retry, transportInvoked: false }), next: 'none', message: plainRefusal(code) });
  }
  /** Cancel a purchase that got no yes. The saved purchase then says whether it ended; the client saves an expiry before it refuses the cancel. */
  async function endPurchase(operationId, code) {
    let isSettled = true;
    try { await service.cancel({ accountId, operationId }); } catch (error) { isSettled = error?.code === 'invalid_state'; }
    const operation = readers.operation(operationId), { status } = operation;
    if (['settled_verified', 'payment_failed', 'payment_mismatch'].includes(status)) return mapPurchaseView(operation);
    return unansweredView(operation, code, isSettled && PURCHASE_FINISHED_STATUSES.includes(status) ? 'explicit-new' : 'none') ?? mapPurchaseView(operation, { clientResult: new OperationError(code, code) });
  }

  return Object.freeze({
    async buy(args) {
      const { newPurchase, ...request } = purchaseInput(args, 'newPurchase');
      if (STDIO_PURCHASE_ACTIVATION !== 'testnet-tp1') refuse('funded_purchase_unavailable');
      if (stopGuard(() => guards.effectsStopped())()) refuse('writes_stopped', 'writes_stopped', { reason: guards.effectsStoppedReason() });
      const { listingId, version, seller } = request;
      const idempotencyKey = newPurchase ? `stdio-new:${randomUUID()}` : `stdio-first:${createHash('sha256').update(JSON.stringify([listingId, version, seller])).digest('hex')}`;
      const isKnown = !newPurchase && readers.operationByKey(idempotencyKey) !== null, prepare = () => gates.prepare({ accountId, ...request, idempotencyKey });
      if (!isKnown) {
        await gates.beforeNew();
        requireLimit(0n);
        await requirePurchasable(request);
        await gates.cost().catch(error => { throw beforeSigning(error); });
      }
      // The key was free a moment ago, so a conflict now is another process with the same request: read what it saved, once.
      const { operation: { id }, created } = await prepare().catch(error => { if (isKnown || error?.code !== 'idempotency_conflict') throw error; return prepare(); });
      const operation = readers.operation(id);
      if (!created) {
        if (operation.status === 'agreement_pending') gates.payee(operation);
        // The saved status does not say whether the person declined or did not answer, so both get one code that is true either way.
        return (['cancelled', 'expired'].includes(operation.status) ? unansweredView(operation, 'approval_not_given', 'explicit-new') : null) ?? mapPurchaseView(operation);
      }
      let answer;
      try { answer = await askFirst(operation, request); } catch (error) {
        const ended = error instanceof DeadlineRefused ? await endPurchase(id, error.code) : null;
        if (ended && error.code === 'approval_expired') return ended;
        // Once something may have left, the answer is a view and never a refusal.
        if (earlierAttemptsOf(historyOf(readers, id)?.filter(({ type }) => type !== 'cancelled')).possibleDispatch) return mapPurchaseView(readers.operation(id), { clientResult: error });
        throw beforeSigning(error);
      }
      if (answer !== 'approved') return endPurchase(id, answer === 'declined' ? 'approval_declined' : 'approval_expired');
      return refuse('start_stage_unbuilt');
    },
    async resume() { refuse('resume_unbuilt'); },
    /** The saved purchase as it is. It reads no node, page or wallet, and it is never proof of a payment. */
    async status(purchaseId) {
      if (!isPurchaseId(purchaseId)) refuse('purchase_id_invalid');
      return mapPurchaseView(readers.operation(purchaseId) ?? refuse('purchase_not_found'));
    },
    diagnostics() {
      const stopped = guards.effectsStoppedReason();
      return { fundedPurchaseAvailable: STDIO_PURCHASE_ACTIVATION === 'testnet-tp1' && mode === 'keystore' && stopped === null, activation: STDIO_PURCHASE_ACTIVATION, walletMode: mode, stopped };
    },
  });
}

/** The two purchase tools over `{buy, status}`, as functions that never throw: `{result, isError}` holds a view or a closed refusal. */
export function createPurchaseTools(buyer) {
  needFunctions(buyer?.buy, buyer?.status);
  const answering = run => async args => { try { return { result: await run(args), isError: false }; } catch (error) { return { result: toolRefusal(error), isError: true }; } };
  return Object.freeze({ buy: answering(args => buyer.buy(purchaseInput(args, 'new_purchase'))), status: answering(args => buyer.status(args?.purchaseId)) });
}

/** The ports of `createBuyerAdapter` for a start without a purchase store. Every function refuses purchase_store_unavailable and opens nothing. */
export function unboundPurchasePorts() {
  const refuses = () => refuse('purchase_store_unavailable'), rejects = async () => refuses();
  const port = (names, answer = rejects) => Object.freeze(Object.fromEntries(names.map(name => [name, answer])));
  return { accountId: null, service: port(PURCHASE_SERVICE_MEMBERS), protocol: port(['supportsMode']), readers: port(['operation', 'operationByKey', 'history', 'token'], refuses),
    walletFor: rejects, guard: port(['beginStep', 'reapproval']), lane: port(['coverage', 'registerStep']), reconciliation: Object.freeze({ requireReconciled: rejects, heldStep: refuses }),
    journal: port(['withLock', 'read', 'isLive']), verifier: port(['verify']), assertPayeeAllowed: refuses, ledger: port(['checkPurchase'], refuses) };
}
