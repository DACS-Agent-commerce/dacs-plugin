// Decides whether the wallet may sign one message of an approved purchase. The buyer gives Approval 1 before Start and
// Approval 2 before Pay. A renewal ('R') replaces only the seller session delegation. The guard rebuilds each message from
// the saved purchase, compares it byte for byte and stores the request before the wallet signs. The two paid writes go
// through approval-paid-writes.mjs, which uses the same checks.
import os from 'node:os';
import {canonicalize, fixedPriceAgreementSignedBytes, sha256Hex} from '@kynesyslabs/dacs';
import {buildUnsignedIdentityBundle, normalizeDemAmount, purchaseApprovalChallengeText} from '@kynesyslabs/dacs-client';
import {sellerSessionDelegationSigningBytes} from '@kynesyslabs/dacs/wire';
import {createPaidWrites, isPaymentLimit} from './approval-paid-writes.mjs';
import {
  addBinding, addIntent, APPROVAL_KINDS, approvalBinding, closeSlots, keptRequest, MAX_SIGN_BYTES, operationIsOver,
  readKeptRequest, replaceReapprovalRound, requireTextSizes, stageOf,
} from './approval-records.mjs';
import {purchaseRoom} from './journal.mjs';

const BAD_BINDING = 'approval_binding_invalid';
const BAD_MATERIAL = 'approval_material_invalid';
const CONFLICT = 'purchase_journal_conflict';
const LOCAL_CHANGED = 'tp1_local_binding_changed';
const SPENT = 'approval_write_spent';
const UNCOVERED = 'purchase_reservation_invalid';
const UNKNOWN = 'approval_write_unknown';
const PROOF = 'approval-proof';
const STAGES = ['anchor', 'payment'];
const TRANSACTION_PHASES = ['sign', 'confirmTx', 'broadcastTx'];
/** The SDK exports no builder for this message, so the prefix is only compared with the text the SDK saved. */
const SESSION_BEGIN_PREFIX = 'dacs-session-begin:v1:';
const BUYER_CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
/** What both approvals and every message of one purchase must agree on. */
const SCOPE = ['buyer', 'seller', 'listingPin', 'jobId'];
/** How far the two clocks may move apart during one step, in milliseconds. */
const MAX_CLOCK_GAP_MS = 5_000;

function refuse(code, cause) {
  throw Object.assign(new Error(code, {cause}), {code});
}
const demand = (condition, code) => { if (!condition) refuse(code); };
const same = (a, b) => canonicalize(a) === canonicalize(b);
const matches = (a, b, keys) => keys.every(key => same(a[key], b[key]));
const digest = value => sha256Hex(canonicalize(value));
const utf8 = bytes => Buffer.from(bytes).toString('utf8');
const isTime = value => Number.isSafeInteger(value) && value >= 0;
/** Read a clock port. Any failure, or anything other than a non-negative finite number, becomes NaN so every check refuses. */
function readClock(read) {
  let value;
  try { value = read(); } catch { return NaN; }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : NaN;
}

/** Run a comparison. Any failure inside it, a missing member included, means the material does not match. */
function matching(compare) {
  let result;
  try { result = compare(); } catch (cause) { refuse(BAD_MATERIAL, cause); }
  demand(result, BAD_MATERIAL);
  return result;
}
/** Whether a renewed delegation keeps everything of the saved one except its key and start. */
function renews(payload, original, approved) {
  const {sessionPublicKey, notBefore} = original;
  return same({...payload, sessionPublicKey, notBefore}, original) && matches(payload, approved, SCOPE) &&
    BUYER_CLAIM.test(payload.buyer) && isTime(payload.expiresAt) && payload.notBefore < payload.expiresAt;
}
function sameParties(approved, drafted, scope) {
  return approved.length === drafted.length &&
    approved.every((party, index) => matches(party, drafted[index], ['role', 'primaryClaim', ...Object.keys(party)])) &&
    ['buyer', 'seller'].every(role => drafted.some(party => party.role === role && party.primaryClaim === scope[role]));
}
/** The text both parties sign for the approved Agreement. False when the plan differs from Approval 1; a damaged plan throws. */
function agreementMessage(plan, approved) {
  const {agreement} = approved, {jobId, listingRef, parties, terms} = plan.draft, {payoutBindings: [payout, ...others]} = terms;
  return jobId === approved.jobId && same(listingRef, approved.listingPin) &&
    others.length === 0 && payout.payeeAddress === agreement.payee && payout.railId === agreement.rail && terms.rail.railId === agreement.rail &&
    terms.deadline === agreement.deadlineAt && terms.price.currency === 'DEM' && normalizeDemAmount(terms.price.amount).amountOs === agreement.priceOs &&
    sameParties(agreement.parties, parties, approved) && utf8(fixedPriceAgreementSignedBytes(plan));
}
/** Whether the challenge of a payment names exactly the approved purchase. */
function challengeApproved(fields, operation, approved) {
  const {listingId, version, contentHash} = approved.listingPin, shown = fields.binding;
  return fields.purpose === 'approve-purchase' && fields.address === approved.address &&
    shown.operation === approved.operationId && shown.seller === approved.seller && shown.payee === approved.payee &&
    shown['amount-os'] === approved.priceOs && shown.listing === `${listingId}@v${version}` && shown['listing-hash'] === contentHash &&
    shown['terms-hash'] === operation.termsHash && shown.amount === `${operation.terms.price.amount} DEM`;
}

/**
 * One check per message kind. Each compares the offered material with the saved purchase and the approval, and returns
 * false or the rebuilt `message` with its own expiry. A delegation has no `message` here, because its builder is async.
 */
const CHECKS = {
  'session-begin'({material: {proofPayload}, saved: {sessionBegin: begin}, approved}) {
    const {scope} = begin;
    return same(proofPayload, begin.proofPayload) && proofPayload.requestId === begin.requestId &&
      matches(proofPayload, approved, SCOPE) && matches(proofPayload, scope, [...SCOPE, 'expiresAt']) &&
      scope.agreementHash === null && proofPayload.scopeHash === digest(scope) &&
      begin.buyerProofMessage === SESSION_BEGIN_PREFIX + canonicalize(begin.proofPayload) &&
      {message: begin.buyerProofMessage, expiresAt: proofPayload.expiresAt};
  },
  delegation({material: {payload}, request, saved, approved, renewal}) {
    const original = saved.sessionDelegation.payload;
    const agreed = renewal
      ? renews(payload, original, approved) && payload.sessionPublicKey === renewal.sessionPublicKey && sha256Hex(request.message) === renewal.messageSha256
      : same(payload, original) && matches(payload, approved, SCOPE);
    return agreed && {expiresAt: payload.expiresAt};
  },
  'identity-presentation'({material: {bundleSession, challenge}, saved, approved}) {
    const {identity: {bundle, bundleHash, message}, challenge: {sessionNonce, expiresAt}, challengeScope} = saved;
    const session = {address: approved.address, presentedAt: bundle.presentedAt, sessionNonce};
    const rebuilt = buildUnsignedIdentityBundle(session);
    return same(rebuilt, {bundle, bundleHash, message}) && same(bundleSession, {...session, ...rebuilt}) &&
      same(challenge, {sessionNonce, expiresAt, challengeScope}) && challengeScope.wallet === approved.address &&
      matches(challengeScope, approved, SCOPE) && {message, expiresAt};
  },
  'agreement-signature'({material: {plan}, saved, approved}) {
    const message = same(plan, saved.planned.plan) && agreementMessage(plan, approved);
    return message && {message, expiresAt: Infinity};
  },
  'approval-proof'({material: {challengeFields: fields}, operation, approved}) {
    return same(fields, approved.challenge) && challengeApproved(fields, operation, approved) && isPaymentLimit(operation, approved.feeCeilingOs) &&
      {message: purchaseApprovalChallengeText(fields), expiresAt: Date.parse(fields.expiresAt)};
  },
};

/**
 * Create the guard. Every port but `walletRows` and `uptime` is required; a missing one throws TypeError. Two of them are checks that throw to refuse
 * and must return undefined: `consumeApprovedSelection(selection, approved)` uses up one page selection, and
 * `assertPayeeAllowed(payee)` applies the user's list. While `isSimulated()` is not false, which means that an answer of the node was marked
 * as simulated, a step signs and sends nothing. A refused method throws a coded error and grants nothing:
 * - recordApproval1/2(owner, binding) resolve {revision} once the approval is durable and read back. The feeCeilingOs of Approval 2
 *   must be the limit that the SDK gives for what the signed CREATE of the saved purchase cost. The payment is recorded, refreshed and
 *   claimed only with exactly that limit, and the SDK's own write-fee-cap passes unchanged when nothing is left.
 *   Before the first approval of a purchase, a large journal moves its finished approvals to the archive.
 * - recordReapproval(owner, renewal) uses up the page selection first, then resolves {revision, round, payloadHash}.
 * - startPaymentClock(owner, purchaseId) samples time before the approval page. limitPaymentTime(owner, purchaseId, signBy)
 *   applies the signing deadline to that same clock in each payment step. paymentTimeOpen(purchaseId, signBy) checks it between steps.
 *   The uptime port reads milliseconds including sleep and defaults to system uptime.
 * - beginStep(owner, {purchaseId, operationId, deadlineAt, approval, stillCovers}) returns {end()}. One step is open at a time.
 *   deadlineAt is a calendar time in milliseconds.
 * - expect(owner, input) checks and remembers one request. approve(request) resolves true for exactly that request.
 * - recordPreparedWrite(owner, {purchaseId, approval, kind, operationId, content, material, originalRequest}) resolves {revision} once
 *   the wallet's preview of a paid write is stored. A stored one refuses every repeat, identical bytes included.
 * - refreshPreparedWrite(owner, input) takes the same input and replaces that preview in the same step, before its claim. A payment that was
 *   approved in an earlier step may be replaced in a new step too if it remains unclaimed and no attempt is unresolved. Only the
 *   height, the network fee and its totals may differ, for the anchor CREATE its fee limit, and for a payment its connection, which must be
 *   the current one. The buyer approves each preview first. After a restart a refresh or claim cannot supply the original start time.
 *   Signing a payment or its proof without that time refuses with unavailable.
 * - claimPreparedWrite(owner, {purchaseId, approval, kind, operationId}) resolves {revision} once a payment is marked `issued` or an order
 *   record `claimed`. A step tries it once, after the permit and right before the wallet request.
 * - paymentClaimFailure(purchaseId) reports an unresolved attempt as held, or a proven pre-issue refusal in this step as unclaimed.
 * - startSending({phase}) must be awaited before each request of the wallet. Before the first one it saves a claimed order record as `issued`.
 * - withdrawPreparedWrite(owner, {purchaseId, approval, kind, operationId, refusal}) takes back this step's claim of a payment that was
 *   certainly not signed and resolves {revision}, also while stopped or past the deadline. `refusal` is the code the payment failed with. Without
 *   the optional port `walletRows(work)` (wallet-journal.mjs), and in every doubt, it refuses and the claim stays.
 * - finalCheck({phase, ahead}) returns only for the paid write this step claimed, while nothing was saved since. It throws otherwise. Each pass
 *   counts as a request that may have reached the key, except with `ahead: true`, a look before the wallet is asked.
 * - requireOpenApproval({purchaseId, approval}) and reapproval(purchaseId) read under the last owner given to the guard.
 *   requireOpenApproval({purchaseId, approval}, owner) reads under exactly that live owner, also before a step, and compares the approval
 *   with the saved purchase too.
 * - retained({purchaseId, approval, kind}) resolves the stored request, also after a restart. It never signs. For a paid write it is
 *   {operationId, content, originalRequest, writeState}.
 * - closeBinding(owner, {purchaseId, approval}) resolves the revision of the first close, also while stopped or closed and after the
 *   approval moved to the archive.
 * - resumeFull(owner, {purchaseId}) is the step for a purchase that purchase_history_full stopped. It moves finished approvals if room is
 *   missing and resolves {moved, room, payment, message, write}: `payment` is 'sent', 'not sent' or 'unknown', `message` is null while there
 *   is room, and `write` is the stored payment or null. It never signs or sends, and works while stopped.
 * A new text over its limit refuses approval_text_too_long before its signature. Approvals 1 and 2, when first saved, and the claim of a
 * payment refuse purchase_history_full without room for the rest of the purchase.
 * - lastRefusal(purchaseId) returns {code, at} or null. close() refuses every later use with wallet_closed.
 */
export function createApprovalGuard(ports) {
  const {journal, lane, guards, admission, clock, monotonic, uptime = () => os.uptime() * 1000, binding, currentLocal, isSimulated, readOperation, consumeApprovedSelection, assertPayeeAllowed} = ports;
  const functions = [journal?.withLock, journal?.isLive, journal?.liveView, journal?.approvalView, journal?.updateApprovals,
    journal?.updateUnderOwner, journal?.read, journal?.archiveApprovals, journal?.archivedApproval, lane?.coverage, lane?.egressAllowed,
    lane?.releasedStages, guards?.effectsStoppedReason, admission?.bind, admission?.fences?.beforeSignature, clock?.now, monotonic, uptime, currentLocal, isSimulated, readOperation, consumeApprovedSelection, assertPayeeAllowed];
  if (!functions.every(port => typeof port === 'function') || typeof binding?.localDigest !== 'string') throw new TypeError('approval guard port missing');
  const refusals = new Map();
  let closed = false, current = null, lastOwner;
  checkLocal();

  function checkLocal() {
    let local;
    try { local = digest(currentLocal()); } catch (cause) { refuse(LOCAL_CHANGED, cause); }
    demand(local === binding.localDigest, LOCAL_CHANGED);
  }
  function checkOpen() {
    demand(!closed, 'wallet_closed');
    const reason = guards.effectsStoppedReason();
    if (reason !== null) refuse(reason === 'plugin_held' ? 'funded_purchase_unavailable' : 'writes_stopped');
    checkLocal();
  }
  const wall = () => readClock(() => clock.now()), steady = () => readClock(monotonic);
  // System uptime includes sleep. Keep the first sample across steps, including the wait for the approval page.
  const paymentClocks = new Map();
  const paymentClockReady = () => Number.isFinite(readClock(uptime));
  function startPaymentClock(owner, purchaseId) {
    demand(journal.isLive(owner), 'purchase_lane_owner_required');
    if (paymentClocks.has(purchaseId)) { latestPaymentTime(purchaseId); return; }
    // A first sample must precede the first save of Approval 2.
    demand(!stored(owner, purchaseId, 2).record, 'unavailable');
    const start = readClock(uptime), from = wall();
    demand(Number.isFinite(start) && Number.isFinite(from), 'unavailable');
    paymentClocks.set(purchaseId, {start, from, last: start, anchorUp: start, anchorWall: from});
  }
  function latestPaymentTime(purchaseId) {
    const timer = paymentClocks.get(purchaseId);
    demand(timer, 'unavailable');
    const now = wall(), sample = readClock(uptime);
    timer.last = sample >= timer.last ? sample : NaN;
    // Second guard: keep the first pair alongside the greatest observed lead of the calendar over uptime (e.g. floating-point rounding).
    if (now - timer.anchorWall > sample - timer.anchorUp) {
      timer.anchorUp = sample;
      timer.anchorWall = now;
    }
    // Uptime can be reported in whole seconds. Round each elapsed interval up by one second.
    const latest = Math.max(timer.from + (timer.last - timer.start), timer.anchorWall + (timer.last - timer.anchorUp)) + 1000;
    demand(Number.isFinite(latest) && Number.isFinite(now), 'unavailable');
    return latest;
  }
  function paymentTimeOpen(purchaseId, signBy) {
    try { return latestPaymentTime(purchaseId) < signBy; } catch { return false; }
  }
  function checkPaymentTime(step, approved) {
    if (step.approval !== 2) return;
    const latest = latestPaymentTime(step.purchaseId);
    const until = step.signBy ?? Math.min(step.deadlineAt, approved.expiresAt, Date.parse(approved.challenge.expiresAt));
    demand(latest < until, 'approval_expired');
  }
  function limitPaymentTime(owner, purchaseId, signBy) {
    demand(current && current.owner === owner && current.purchaseId === purchaseId && current.approval === 2, 'approval_step_required');
    current.signBy = Math.min(current.signBy ?? current.deadlineAt, signBy);
    checkPaymentTime(current);
  }
  const checkPayee = payee => demand(assertPayeeAllowed(payee) === undefined, 'purchase_payee_not_allowed');
  // Written so that a time which is not a number counts as past. A calendar that cannot be read marks whichever step is open.
  function checkUnexpired(expiresAt, code = 'approval_expired') {
    const now = wall();
    if (Number.isNaN(now) && current) current.clocksParted = true;
    demand(now < expiresAt, code);
  }

  /** Read one stored approval under a live owner. `approved` holds the buyer's own terms, which a renewal takes from Approval 1. */
  function stored(owner, purchaseId, approval) {
    const {approvals, useIntents} = journal.approvalView(owner);
    lastOwner = owner;
    const records = approvals[purchaseId] ?? {}, record = records[approval], source = approval === 2 ? record : records[1];
    return {record, approved: source && JSON.parse(source.binding), renewal: approval === 'R' ? record : null, slots: useIntents[purchaseId] ?? {}};
  }
  /** Read an approval that may be used now. */
  function openApproval(owner, {purchaseId, approval}) {
    demand([1, 2, 'R'].includes(approval), UNKNOWN);
    const open = stored(owner, purchaseId, approval), {record, approved, renewal} = open;
    demand(record, 'approval_binding_missing');
    demand(!record.closed, 'approval_binding_closed');
    checkUnexpired((renewal ?? approved).expiresAt);
    checkPayee((approved.agreement ?? approved).payee);
    return open;
  }

  // The calendar clock can be set back, and the counter can stand still while the computer sleeps. The first to run out ends the step.
  // checkClocks compares the two and refuses a counter that ran backwards.
  function timeLeft(step) {
    const {deadlineAt, endsAt} = step, counter = steady(), now = wall();
    // A counter that ran backwards never extends the timer, and marks the step: checkClocks, which refuses it, may read it right again.
    const left = Math.min(endsAt - Math.max(counter, step.lastSteady), deadlineAt - now);
    if (Number.isNaN(left) || counter < step.lastSteady) step.clocksParted = true;
    demand(left > 0, 'unavailable');
    step.lastSteady = Math.max(step.lastSteady, counter);
    return left;
  }
  // The clocks started together. If they moved apart, a clock could not be read or the counter ran backwards, the time of the step is
  // not known. The step remembers that, so it stays refused when the clocks come together again. Time that ran out is not remembered.
  function checkClocks(step) {
    const {deadlineAt, endsAt} = step, counter = steady(), gap = (endsAt - counter) - (deadlineAt - wall());
    if (!(counter >= step.lastSteady && Math.abs(gap) <= MAX_CLOCK_GAP_MS)) step.clocksParted = true;
    else step.lastSteady = counter;
    if (step.clocksParted) refuse('unavailable', Object.assign(new Error('clock_gap'), {code: 'clock_gap'}));
  }
  function checkStep(step) {
    checkOpen();
    demand(isSimulated() === false, 'network_identity_mismatch');
    demand(step && step === current, 'approval_step_required');
    timeLeft(step);
    const open = openApproval(step.owner, step);
    demand(open.record.bindingHash === step.bindingHash, 'approval_binding_changed');
    return open;
  }
  /** Require one of these stages to be reserved for the purchase, and registered and bound for its operation. */
  function checkCovered({purchaseId, operationId}, stages) {
    const errors = [];
    for (const stage of stages) {
      try {
        lane.coverage({purchaseId, stage});
        return lane.egressAllowed({operationId, stage});
      } catch (error) { errors.push(error); }
    }
    // A stage this step never registered says less than the one it did.
    throw errors.find(error => error.code !== UNCOVERED) ?? errors[0];
  }
  /** Every synchronous check of a use. A message has no stage of its own (`null`), so any covered stage serves. */
  function checkNow(step, stage) {
    const open = checkStep(step), isProof = stage === null && step.approval === 2;
    if (!isProof) checkCovered(step, stage === null ? STAGES : [stage]);
    else {
      // The payment is bound only after this proof is signed. Until then the registered step vouches for its stage.
      demand(step.stillCovers, UNCOVERED);
      step.stillCovers('payment');
      try { checkCovered(step, ['payment']); } catch (error) { if (error.code !== 'purchase_reservation_unbound') throw error; }
    }
    checkClocks(step);
    if (step.signBy !== undefined) checkPaymentTime(step);
    return open;
  }

  /** Read the saved purchase and require it to be the approved one. */
  function approvedOperation(purchaseId, approved) {
    const operation = readOperation(purchaseId), {buyer, seller, listing: {listingId, version, contentHash}, price, protocol} = operation.terms;
    const {priceOs, payee} = approved.agreement ?? approved;
    demand(operation.id === approved.operationId && buyer.wallet === approved.address && seller.claim === approved.seller &&
      seller.payee === payee && price.amountOs === priceOs && protocol.jobId === approved.jobId &&
      same({listingId, version, contentHash}, approved.listingPin), BAD_MATERIAL);
    return operation;
  }
  /** Compare a request with the saved purchase and the approval. Returns the rebuilt message and its expiry. */
  function checkMaterial(kind, {request, material}, {purchaseId, approved, renewal}) {
    return matching(() => {
      const operation = approvedOperation(purchaseId, approved);
      return request.address === approved.address && CHECKS[kind]({material, request, operation, saved: operation.state.protocol, approved, renewal});
    });
  }
  async function delegationMessage(payload) {
    try { return utf8(await sellerSessionDelegationSigningBytes(payload, binding, currentLocal())); } catch (cause) { return refuse(BAD_MATERIAL, cause); }
  }
  /** Check the material, then compare the rebuilt message byte for byte. Returns the message's own expiry. */
  async function rebuild(kind, kept, scope) {
    const {message, expiresAt} = checkMaterial(kind, kept, scope);
    demand((message ?? await delegationMessage(kept.material.payload)) === kept.request.message, BAD_MATERIAL);
    return expiresAt;
  }

  /** Run one approval change and require it to read back at its own revision. */
  async function commit(owner, transition, purchaseId, needsRoom = false) {
    const result = await journal.updateApprovals(owner, transition, needsRoom ? purchaseId : undefined, purchaseId);
    demand(journal.liveView().revision === result.revision, CONFLICT);
    return result;
  }
  const insertIntent = (owner, {purchaseId, slot, kept}) => commit(owner, section => addIntent(section, {purchaseId, slot, kept}), purchaseId);

  /** Whether each purchase asked about has ended with nothing held. One ledger read serves them all, and no clear answer means no. */
  function overChecker() {
    let releasedStages;
    return (purchaseId, claimed, isUnsent) => {
      try {
        releasedStages ??= lane.releasedStages();
        const released = releasedStages(purchaseId, isUnsent);
        return released !== null && claimed.every(stage => released.includes(stage)) && operationIsOver(readOperation(purchaseId));
      } catch { return false; }
    };
  }
  /** Move finished approvals away if purchase `id` lacks room for its largest rest. */
  async function makeRoom(owner, id) {
    try { return await journal.archiveApprovals(owner, overChecker(), id); } catch (error) {
      // Only a new purchase depends on the archive. A running one can use the space it already has.
      if (error.code?.startsWith('approval_archive_')) return 0;
      throw error;
    }
  }
  /** Whether a closed Approval 1 belongs to a finished Start of this exact purchase and operation. */
  function finishedStart(owner, purchaseId, approved) {
    try {
      if (journal.archivedApproval(owner, purchaseId) !== null) return false;
      const entry = journal.liveView().entries?.[purchaseId], op = approvedOperation(purchaseId, approved);
      if (operationIsOver(op) || op.status !== 'awaiting_approval') return false;
      const p = op.state?.protocol, receipt = p?.sellerReceipt, hash = p?.agreement?.hash;
      const hasReceipt = Boolean(receipt && typeof receipt === 'object' && Object.keys(receipt).sort().join() === 'agreementHash,reservedMaximumOs' &&
        /^[0-9a-f]{64}$/.test(hash) && receipt.agreementHash === hash && /^[1-9][0-9]*$/.test(receipt.reservedMaximumOs) &&
        BigInt(receipt.reservedMaximumOs) >= BigInt(approved.priceOs) && p?.stage === 'seller-committed' && typeof p?.commitment?.verifiedAt === 'string' && p.commitment.verifiedAt.length > 0);
      return hasReceipt && entry?.agreementAnchor === 'done' && entry?.payment === 'approved' &&
        typeof op.termsHash === 'string' && op.termsHash.length > 0 && entry.termsHash === op.termsHash &&
        entry.amountOs === approved.priceOs && entry.payee === approved.payee;
    } catch { return false; }
  }
  async function recordApproval(owner, approval, input) {
    checkOpen();
    const approved = approvalBinding({approval, binding: input}), {purchaseId} = approved, terms = approved.agreement ?? approved;
    const {record} = stored(owner, purchaseId, approval), isNew = approval === 1 && !record;
    if (isNew) {
      demand(journal.archivedApproval(owner, purchaseId) === null, 'approval_binding_closed');
      // A move of many purchases can take seconds, so every check of this approval comes after it.
      const isOver = overChecker();
      await journal.archiveApprovals(owner, isOver);
      await journal.archiveApprovals(owner, isOver, purchaseId);
      checkOpen();
    } else if (approval === 2 && !record) {
      startPaymentClock(owner, purchaseId);
      await makeRoom(owner, purchaseId);
      checkOpen();
    }
    const {approved: first} = stored(owner, purchaseId, 1);
    // Approval 2 can never be changed, so another purchase or another fee limit than the CREATE left would stay with it.
    demand(approval === 1 || (first && matches(approved, first, [...SCOPE, 'operationId', 'address']) && matches(terms, first.agreement, ['payee', 'priceOs']) &&
      isPaymentLimit(matching(() => readOperation(purchaseId)), approved.feeCeilingOs)), BAD_BINDING);
    checkUnexpired(approved.expiresAt);
    checkPayee(terms.payee);
    // An approval saved before these limits may be longer, and a repeat of it changes nothing.
    if (!record) requireTextSizes(approval, {binding: canonicalize(approved)});
    // The save that starts a purchase also requires room for the largest whole one, so nothing is signed for one that cannot finish.
    // The first save of Approval 2 requires room for the rest, before the proof and the payment's slot are used up.
    const {revision} = await commit(owner, section => {
      if (approval === 2) {
        const firstRecord = section.approvals[purchaseId]?.[1];
        demand(firstRecord && (firstRecord.closed === false || finishedStart(owner, purchaseId, approved)), 'approval_binding_closed');
        checkUnexpired(JSON.parse(firstRecord.binding).expiresAt);
      }
      return addBinding(section, {purchaseId, approval, binding: approved});
    }, purchaseId, isNew || (approval === 2 && !record));
    checkOpen();
    demand(same(openApproval(owner, {purchaseId, approval}).approved, approved), CONFLICT);
    return {revision};
  }

  async function recordReapproval(owner, {purchaseId, operationId, payload: offered, message: offeredMessage, expiresAt, approvedSelection}) {
    checkOpen();
    stored(owner, purchaseId, 1);
    const {payload, message} = matching(() => {
      const text = canonicalize({payload: offered, message: offeredMessage});
      return Buffer.byteLength(text) <= MAX_SIGN_BYTES && JSON.parse(text, (_, member) => Object.freeze(member));
    });
    requireTextSizes('delegation', {payload: canonicalize(payload), request: canonicalize({method: 'sign', address: payload.buyer, message})});
    const {sessionPublicKey} = payload, selected = {payload, message, sessionPublicKey, purchaseId, operationId, expiresAt};
    demand(consumeApprovedSelection(approvedSelection, selected) === undefined, 'approval_selection_invalid');
    /** Everything the renewal rests on. Returns the approved terms and the text of the saved delegation. */
    function check() {
      checkOpen();
      const {record, approved} = stored(owner, purchaseId, 1);
      demand(record && approved.operationId === operationId && isTime(expiresAt), BAD_BINDING);
      demand(!record.closed, 'approval_binding_closed');
      checkUnexpired(expiresAt);
      checkPayee(approved.agreement.payee);
      return matching(() => {
        const operation = readOperation(purchaseId), original = operation.state.protocol.sessionDelegation.payload;
        return operation.id === operationId && renews(payload, original, approved) && wall() < original.expiresAt &&
          {approved, saved: canonicalize(original)};
      });
    }
    const {approved: {listingPin, seller, jobId}, saved} = check();
    demand(await delegationMessage(payload) === message, BAD_MATERIAL);
    demand(check().saved === saved, BAD_MATERIAL);
    const payloadHash = sha256Hex(message);
    let round;
    const {revision} = await commit(owner, section => {
      round = (section.approvals[purchaseId].R?.round ?? 0) + 1;
      const renewal = {round, operationId, sessionPublicKey, messageSha256: payloadHash, listingPin, seller, jobId, expiresAt};
      return replaceReapprovalRound(section, {purchaseId, binding: renewal});
    }, purchaseId);
    checkOpen();
    openApproval(owner, {purchaseId, approval: 'R'});
    return {revision, round, payloadHash};
  }

  function beginStep(owner, {purchaseId, operationId, deadlineAt, approval, stillCovers}) {
    if (stillCovers !== undefined && typeof stillCovers !== 'function') throw new TypeError('stillCovers must be a function');
    checkOpen();
    const {record, approved} = openApproval(owner, {purchaseId, approval});
    demand(operationId === approved.operationId, BAD_BINDING);
    // A step whose owner is gone was left behind by a failed callback and cannot sign.
    demand(!current || !journal.isLive(current.owner), 'approval_step_active');
    demand(isTime(deadlineAt), 'unavailable');
    const start = steady(), left = deadlineAt - wall(), endsAt = start + left;
    const step = {owner, purchaseId, operationId, deadlineAt, endsAt, lastSteady: start, approval, stillCovers, bindingHash: record.bindingHash, expected: null};
    timeLeft(step);
    checkClocks(step);
    current = step;
    return Object.freeze({end() { if (current === step) current = null; }});
  }

  const checkKind = (approval, kind) => demand(APPROVAL_KINDS[approval]?.includes(kind), UNKNOWN);

  async function expect(owner, {purchaseId, approval, kind, operationId, walletRequest, material, ...others}) {
    const step = current, open = checkNow(step, null);
    demand(owner === step.owner, 'purchase_lane_owner_required');
    checkKind(approval, kind);
    demand(Object.keys(others).length === 0 && stageOf(kind) === null, UNKNOWN);
    demand(purchaseId === step.purchaseId && operationId === step.operationId && approval === step.approval, BAD_BINDING);
    const slot = `${approval === 'R' ? 'R' + open.renewal.round : approval}:${kind}`, used = open.slots[slot];
    demand(!used || kind !== PROOF, SPENT);
    // This copy is taken before the first await, so later changes to the caller's objects have no effect.
    const kept = keptRequest({slot, request: walletRequest, material});
    demand(!used || matches(used, kept, ['requestHash', 'materialHashes']), SPENT);
    if (!used) requireTextSizes(kind, {request: kept.request, ...kept.material});
    const decoded = Object.entries(kept.material).map(([name, text]) => [name, JSON.parse(text)]);
    const copy = {request: JSON.parse(kept.request), material: Object.fromEntries(decoded)}, {bindingDigests = {}} = copy.material;
    demand(matches(bindingDigests, binding, Object.keys(bindingDigests)), BAD_MATERIAL);
    checkUnexpired(await rebuild(kind, copy, {purchaseId, ...open}), BAD_MATERIAL);
    checkNow(step, null);
    step.expected = {kind, slot, kept, copy};
  }

  /** Observe the network afresh and check that observation, both within the step's own time. */
  async function checkNetwork(step) {
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, timeLeft(step)); }).then(() => refuse('unavailable'));
    const observed = async () => admission.fences.beforeSignature(await admission.bind());
    try { await Promise.race([observed(), late]); } finally { clearTimeout(timer); }
  }

  async function approve(request) {
    const step = current, {slots} = checkNow(step, null);
    demand(request?.method === 'sign' && typeof request.message === 'string', UNKNOWN);
    demand(step.expected, BAD_MATERIAL);
    const {kind, slot, kept, copy} = step.expected, {purchaseId, owner} = step;
    demand(!slots[slot] || kind !== PROOF, SPENT);
    demand(same(request, copy.request), slots[slot] ? SPENT : BAD_MATERIAL);
    if (!slots[slot]) await makeRoom(owner, purchaseId);
    const {revision} = journal.liveView();
    await checkNetwork(step);
    checkNow(step, null);
    demand(journal.liveView().revision === revision, CONFLICT);
    const saved = await insertIntent(owner, {purchaseId, slot, kept});
    // A repeated message is the same signature again. A repeated proof could approve a second payment.
    demand(!saved.unchanged || kind !== PROOF, SPENT);
    // Nothing may be awaited from here on: the wallet signs right after this returns.
    const open = checkNow(step, null);
    checkUnexpired(checkMaterial(kind, copy, {purchaseId, ...open}).expiresAt, BAD_MATERIAL);
    demand(journal.liveView().revision === saved.revision, CONFLICT);
    checkPaymentTime(step, open.approved);
    return true;
  }

  const paid = createPaidWrites({journal, binding, currentStep: () => current, stored, checkNow, checkCovered, checkNetwork, commit, insertIntent, makeRoom,
    approvedOperation, agreementMessage, challengeApproved, refuse, demand, same, matches, walletRows: ports.walletRows});

  function finalCheck({phase, ahead}) {
    const open = checkStep(current);
    demand(TRANSACTION_PHASES.includes(phase), UNKNOWN);
    // A renewal opens one message and no transaction. Without a registered stage it may only read.
    if (current.approval === 'R') checkCovered(current, STAGES);
    paid.checkClaimed(current, open, phase);
    checkClocks(current);
    if (phase === 'sign') checkPaymentTime(current, open.approved);
    // The caller may act from here on.
    if (ahead !== true) current.paid.passed.push(phase);
  }
  const requireOpenApproval = (scope, ...given) => {
    checkOpen();
    if (given.length === 0) { openApproval(lastOwner, scope); return; }
    const [owner] = given, {purchaseId} = scope, {approved} = openApproval(owner, scope);
    demand(!current || !journal.isLive(current.owner) || current.purchaseId === purchaseId, 'approval_step_active');
    matching(() => approvedOperation(purchaseId, approved));
  };
  function reapproval(purchaseId) {
    const {record} = stored(lastOwner, purchaseId, 'R');
    if (!record) return null;
    const {round, sessionPublicKey, expiresAt, closed: isClosed} = record;
    return Object.freeze({round, sessionPublicKey, expiresAt, open: !isClosed && wall() < expiresAt});
  }

  async function retained({purchaseId, approval, kind}) {
    demand(!closed, 'wallet_closed');
    checkKind(approval, kind);
    const read = async owner => {
      if (stageOf(kind) !== null) return paid.read(owner, {purchaseId, approval, kind});
      const kept = readKeptRequest(journal.approvalView(owner), {purchaseId, approval, kind});
      // The stored request may be past its expiry: reading it back authorizes nothing.
      await rebuild(kind, kept, {purchaseId, ...stored(owner, purchaseId, approval)});
      return kept;
    };
    return journal.isLive(lastOwner) ? journal.withLock(read, {owner: lastOwner}) : journal.withLock(read);
  }

  async function closeBinding(owner, {purchaseId, approval}) {
    const archived = stored(owner, purchaseId, 1).record ? null : journal.archivedApproval(owner, purchaseId)?.approvals[approval];
    if (archived?.closed) {
      if (approval === 2) paymentClocks.delete(purchaseId);
      return {revision: archived.closedRevision};
    }
    const close = section => closeSlots(section, {purchaseId, approval, closedRevision: journal.liveView().revision + 1});
    const {revision, unchanged} = await commit(owner, close, purchaseId), {closedRevision} = stored(owner, purchaseId, approval).record;
    demand(unchanged || closedRevision === revision, CONFLICT);
    if (approval === 2 || (!unchanged && approval === 1 && !stored(owner, purchaseId, 2).record)) paymentClocks.delete(purchaseId);
    return {revision: closedRevision};
  }

  /** Finish a purchase that a full history stopped: make room, then read back what is saved of its payment. */
  async function resumeFull(owner, {purchaseId}) {
    demand(!closed, 'wallet_closed');
    const saved = stored(owner, purchaseId, 2).slots['2:payment'], moved = await makeRoom(owner, purchaseId);
    const write = saved && !saved.closed ? paid.read(owner, {purchaseId, approval: 2, kind: 'payment'}) : null;
    return Object.freeze({moved, ...purchaseRoom(await journal.read(), purchaseId), write});
  }

  /** Remember why a purchase was refused, without delaying or changing the refusal itself. */
  const noted = (method, purchaseOf = (owner, input) => input?.purchaseId) => (...args) => {
    const purchaseId = purchaseOf(...args);
    const note = error => { refusals.set(purchaseId, Object.freeze({code: error.code ?? error.name, at: wall()})); };
    try {
      const result = method(...args);
      result?.catch?.(note);
      return result;
    } catch (error) { note(error); throw error; }
  };
  const inStep = () => current?.purchaseId, ofInput = input => input?.purchaseId;
  return Object.freeze({
    recordApproval1: noted((owner, input) => recordApproval(owner, 1, input)), recordApproval2: noted((owner, input) => recordApproval(owner, 2, input)),
    startPaymentClock: noted(startPaymentClock, (owner, id) => id), limitPaymentTime: noted(limitPaymentTime, (owner, id) => id), paymentTimeOpen, paymentClockReady,
    recordReapproval: noted(recordReapproval), beginStep: noted(beginStep), expect: noted(expect), closeBinding: noted(closeBinding),
    resumeFull: noted(resumeFull), recordPreparedWrite: noted(paid.record), refreshPreparedWrite: noted(paid.refresh), claimPreparedWrite: noted(paid.claim),
    paymentClaimFailure: paid.paymentClaimFailure,
    withdrawPreparedWrite: paid.withdraw,
    approve: noted(approve, inStep), startSending: noted(paid.startSending, inStep), finalCheck: noted(finalCheck, inStep),
    requireOpenApproval: noted(requireOpenApproval, ofInput), retained: noted(retained, ofInput), reapproval,
    lastRefusal: purchaseId => refusals.get(purchaseId) ?? null,
    close() { closed = true; paymentClocks.clear(); },
  });
}
