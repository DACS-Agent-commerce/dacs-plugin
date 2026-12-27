// Where a purchase stands in its seller session, read from its saved protocol state alone. Nothing here signs, sends or writes.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { SellerRefusedError } from '@kynesyslabs/dacs-client';
import { OperationError } from '../operations.mjs';
import { sellerRefusalCode } from '../util/allowlisted-cause.mjs';

const SAVED_STEPS = ['sessionBegin', 'sessionDelegation', 'delegationMessage', 'challenge', 'identity', 'buyerBundle', 'sessionCommandCapability', 'contextChallenge', 'contextAcceptance', 'planned', 'signatures'];
const text = (value) => typeof value === 'string' && value !== '';
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const answered = (p, step) => { const entry = p.delegatedCommandHandoffs?.[step?.requestId]; return entry?.stage === 'answered' ? entry : null; };

const signedDraft = (planned, signatures) => object(planned?.draft) && text(signatures?.agreement);
export const AGREEMENT_SIGNATURE_UNKNOWN = 'The Agreement signature status is unknown. This purchase stays on hold. Check the saved purchase. Do not sign again.';

/** The seller's answer is a saved step. Elapsed request time alone does not establish one. */
export function agreementProgress(p, { status, outcomeUnknown, stage = p?.stage, delivery = null }) {
  const signed = signedDraft(p?.planned, p?.signatures);
  const signing = status === 'agreement_pending' && !outcomeUnknown && stage === 'agreement-signing';
  return {
    agreementSignatureSaved: signed,
    agreementSignatureUnknown: signing && !signed && (p?.signatures != null || delivery !== null || Boolean(p?.proposalResult || p?.walletAnchor || p?.walletAnchorClaimed)),
    agreementWaitingForSeller: signing && signed && !p.proposalResult && !p.walletAnchor && !p.walletAnchorClaimed && delivery === null,
  };
}

// The proof describes the saved begin scope, including the original expiry. A saved request carries that same proof.
function matchesBegin({ scope, requestId, proofPayload, buyerProofMessage, body, challengeScope }) {
  const { buyer, seller, jobId, listingPin, expiresAt, contextScopeHash } = scope;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)
    || Object.keys(scope).length !== 8 || !object(listingPin) || Object.keys(listingPin).length !== 3
    || ![buyer, seller, jobId, listingPin.listingId, listingPin.contentHash, contextScopeHash].every(text) || !Number.isSafeInteger(expiresAt)
    || !Number.isSafeInteger(listingPin.version) || listingPin.version < 1 || !/^[0-9a-f]{64}$/.test(listingPin.contentHash)
    || !/^[0-9a-f]{64}$/.test(contextScopeHash) || scope.agreementHash !== null || scope.route !== '/dacs/v1/sessions/begin') return false;
  const proof = { requestId, buyer, seller, jobId, listingPin, expiresAt, scopeHash: sha256Hex(canonicalize(scope)) };
  return isDeepStrictEqual(proofPayload, proof) && buyerProofMessage === `dacs-session-begin:v1:${canonicalize(proof)}`
    && (body == null || (body.requestId === requestId && isDeepStrictEqual(body.scope, scope) && isDeepStrictEqual(body.challengeScope, challengeScope)
      && isDeepStrictEqual(body.buyerProof?.payload, proof) && text(body.buyerProof.signature)));
}

/** Whether any step of the seller session is saved. */
export const stepsSaved = (p) => SAVED_STEPS.some((name) => p[name] != null);
/** Whether the delegation draft names another session key than the seller claim saved with the begin step. */
export const sessionKeyChanged = ({ sessionBegin, sessionDelegation }) => Boolean(sessionBegin?.claim && sessionDelegation?.payload)
  && sessionBegin.claim !== `did:demos:agent:${sessionDelegation.payload.sessionPublicKey}`;
/** Whether the seller's verified answer left the context request open, which only the client's plan step asks again. */
export const contextUnknown = (p) => answered(p, p.contextAcceptance)?.answerClass === 'unknown';

/**
 * Whether the seller chose this error's code and message: a refusal it just answered, or one saved with the purchase, which the
 * client throws as OperationError with the seller's numeric HTTP status. This server's and the client's own errors carry no such status.
 */
export const isSellerRefusal = (error) => error instanceof SellerRefusedError || (error instanceof OperationError && Number.isInteger(error.details?.status));

// The refusals of this server's own checks around the client's call. The seller can end its session with any of their codes.
const ownRefusals = new WeakSet();
/** Marks `error` as this server's own refusal, so that no saved end of the seller is read into it. */
export const markOwnRefusal = (error) => { if (error instanceof OperationError) ownRefusals.add(error); };

// The client throws the recorded reason when it saves the rejection and this fixed stage guidance on replay.
const BOOTSTRAP_REPLAY = 'The purchase bootstrap ended. Start a new purchase to try again, with a new job, seller challenge and wallet delegation. The earlier attempt may have done seller work.';

const reasonFor = (message, code) => text(message) && message.startsWith(`${code}: `);

function rejection(p) {
  const last = Array.isArray(p?.attempts) && p.attempts.at(-1);
  return last?.step === 'agreement-context' && last.outcome === 'rejected' && text(last.at)
    && reasonFor(last.reason, p.bootstrapEnd?.code) ? last : null;
}

// Either snapshot may be the only one available. Treat an incomplete end and the message
// portion of a saved reason as untrusted even when the error omits the code prefix.
function mayContainSellerText(p, error) {
  if (p?.stage !== 'bootstrap-failed' || p.bootstrapEnd?.local || p.bootstrapEnd?.code !== error.code) return false;
  const attempt = rejection(p);
  return !attempt || attempt.reason === `${error.code}: ${error.message}`;
}

function matchesStep(error, operation, before, attempt) {
  const p = operation.state.protocol, prior = before?.state?.protocol;
  if (!prior || prior.notSaved || !text(before.id) || before.id !== operation.id
    || !text(before.accountId) || before.accountId !== operation.accountId || !text(before.termsHash) || before.termsHash !== operation.termsHash
    || prior.sessionBegin?.requestId !== p.sessionBegin?.requestId
    || ((prior.sessionBegin || p.sessionBegin) && !text(p.sessionBegin?.requestId))) return false;
  if (prior.bootstrapEnd != null) {
    return error.message === BOOTSTRAP_REPLAY && before.status === 'agreement_rejected' && prior.stage === 'bootstrap-failed'
      && isDeepStrictEqual(prior.bootstrapEnd, p.bootstrapEnd) && isDeepStrictEqual(rejection(prior), attempt);
  }
  // The client keeps a bounded history, so a new attempt can leave its length unchanged.
  return before.status === 'agreement_pending' && error.message === attempt.reason
    && (prior.attempts == null || (Array.isArray(prior.attempts) && !prior.attempts.some(entry => isDeepStrictEqual(entry, attempt))));
}

/** Match a code-only error to the authenticated rows entering and leaving this step. */
export function sessionError(error, read, before) {
  if (!(error instanceof OperationError) || ownRefusals.has(error) || error.details !== undefined || !text(error.code)) return error;
  let operation;
  try { operation = read(); } catch { /* No saved answer is available. */ }
  const p = operation?.state?.protocol, end = p?.bootstrapEnd;
  const sameEnd = end?.kind === 'failed-bootstrap' && !end.local && end.code === error.code;
  const attempt = sameEnd && rejection(p);
  if (attempt && operation.status === 'agreement_rejected' && p.stage === 'bootstrap-failed' && !p.notSaved
    && Number.isInteger(end.status) && matchesStep(error, operation, before, attempt)) {
    return new SellerRefusedError(end.code, 'the seller refused this request', end.status);
  }
  // Keep the local code and HTTP disposition. A client reason can include seller text even when the read is unavailable.
  if (reasonFor(error.message, error.code) || error.message === BOOTSTRAP_REPLAY
    || mayContainSellerText(p, error) || mayContainSellerText(before?.state?.protocol, error)) {
    const fixed = new OperationError(error.code, 'The purchase step could not be completed.');
    if (error.httpStatus !== undefined) fixed.httpStatus = error.httpStatus;
    return fixed;
  }
  return error;
}

/**
 * What a Start resumes with: null for an unsigned delegation draft, else the `resume` member of its answer. `delivery` is the
 * purchase's CREATE delivery `{ id, state }` or null. Throws SellerRefusedError with the seller's code and a fixed sentence for a
 * saved refusal of the seller, else OperationError: session_gone_reapprove when `sessionGone`, and bootstrap_disposition_invalid
 * for steps that do not fit together.
 */
export function startPlan(p, { delivery = null, sessionGone = false } = {}) {
  const fits = (met) => { if (!met) throw new OperationError('bootstrap_disposition_invalid', 'the saved steps of this purchase do not fit together, so it cannot go on'); };
  const { bootstrapEnd: end, sessionBegin: begin, sessionDelegation: delegation, identity, challenge, buyerBundle, contextAcceptance: context, planned, signatures } = p;
  if (end != null) {
    fits(text(end.code) && ['failed-bootstrap', 'vet-non-pass'].includes(end.kind));
    return { kind: 'failed', code: sellerRefusalCode(end) ?? 'seller_refused', freshPurchase: end.kind === 'failed-bootstrap' };
  }
  if (signatures && delivery?.state === 'claimed') return { kind: 'create-recovery', delivery };
  if (sessionGone) throw new OperationError('session_gone_reapprove', 'the seller session key of this purchase changed, so the earlier approval does not cover it; prepare the purchase again');
  const definite = [p.contextChallenge, context].map((step) => answered(p, step)).find((entry) => entry?.answerClass === 'definite' && entry.refusal);
  const refusal = begin?.refusal ?? delegation?.bootstrapRefusal ?? delegation?.identityRefusal ?? definite?.refusal;
  if (refusal) throw new SellerRefusedError(refusal.error, 'the seller refused this request', refusal.status);

  // Each saved step needs the one before it, for the same buyer, seller, job, Listing and challenge.
  fits(object(begin?.scope) && text(begin.requestId) && matchesBegin(begin));
  fits(!delegation || (begin.claim && ['buyer', 'seller', 'jobId', 'listingPin'].every((name) => isDeepStrictEqual(delegation.payload?.[name], begin.scope[name]))));
  fits(p.delegationMessage == null || (delegation && text(p.delegationMessage)));
  fits(delegation?.signature == null || (text(delegation.signature) && p.delegationMessage));
  const { bundle } = identity ?? {}, sessionNonce = challenge?.sessionNonce, generatedAt = p.challengeScope?.generatedAt, accepted = p.contextChallenge?.answer;
  fits((!identity && !challenge) || (delegation?.signature && object(bundle) && !bundle.presentation && text(identity.message) && text(sessionNonce)
    && bundle.sessionNonce === sessionNonce && Number.isSafeInteger(generatedAt)));
  fits(!buyerBundle || (identity && buyerBundle.sessionNonce === sessionNonce && text(buyerBundle.presentation?.signatures?.[0]?.signature)));
  fits((!p.sessionCommandCapability && !p.contextChallenge) || buyerBundle);
  fits((!accepted || accepted.sessionNonce === sessionNonce) && (!context || accepted));
  const draft = planned?.draft, vet = (role) => draft.parties.find((party) => party?.role === role)?.vetRecordRef;
  fits(!planned || (context?.resolved && draft?.generatedAt === generatedAt && Array.isArray(draft.parties) && object(vet('buyer') ?? null) && object(vet('seller') ?? null)));
  fits((!signatures || signedDraft(planned, signatures)) && (!delivery || signatures));

  if (!delegation || !p.delegationMessage) return { kind: 'begin', message: begin.buyerProofMessage, scope: begin.scope, needsProof: !begin.body && !begin.claim };
  if (!delegation.signature) return null;
  if (!buyerBundle) return { kind: 'reuse-delegation' };
  const at = { identity: { bundle }, challenge: { sessionNonce }, challengeScope: { generatedAt } };
  if (!planned) return { kind: 'pending', next: accepted ? 'context' : 'presentation', ...at };
  Object.assign(at, { context: { vetRefs: { buyer: vet('buyer'), seller: vet('seller') } }, agreement: { draft } });
  return signatures ? { kind: 'signed', ...at, delivery } : { kind: 'accepted', ...at };
}
