// Where a purchase stands in its seller session, read from its saved protocol state alone. Nothing here signs, sends or writes.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, contentHash, fixedPriceAgreementSignedBytes, isFixedPriceAgreementProposalEnvelope, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { SellerRefusedError } from '@kynesyslabs/dacs-client';
import { decodeSignature } from '../wallet/demos-signature.mjs';
import { OperationError } from '../operations.mjs';
import { sellerRefusalCode } from '../util/allowlisted-cause.mjs';

const SAVED_STEPS = ['sessionBegin', 'sessionDelegation', 'delegationMessage', 'challenge', 'identity', 'buyerBundle', 'sessionCommandCapability', 'contextChallenge', 'contextAcceptance', 'planned', 'signatures'];
const text = (value) => typeof value === 'string' && value.trim() !== '';
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const answered = (p, step) => { const entry = p.delegatedCommandHandoffs?.[step?.requestId]; return entry?.stage === 'answered' ? entry : null; };

const signedDraft = (planned, signatures) => object(planned?.draft) && text(signatures?.agreement);
const { proposals: PROPOSALS, state: STATE, commitmentSignature: COMMITMENT_SIGNATURE } = DACS_SELLER_HTTP_PATHS;
const signingRoutes = new Set([PROPOSALS, STATE, COMMITMENT_SIGNATURE]);
const laterSteps = ['proposalResult', 'agreementBinding', 'walletAnchor', 'walletAnchorClaimed', 'walletAnchorReceipt',
  'walletAnchorDelivery', 'agreement', 'commitment', 'claim', 'transfer', 'paymentEvidence', 'nativeEvidence'];
export const AGREEMENT_SIGNATURE_UNKNOWN = 'The Agreement signature status is unknown. This purchase stays on hold. Check the saved purchase. Do not sign again.';

// The SDK validates the plan hash, the draft and the actual bytes the wallet would sign.
function validSigningPlan(p, jobId) {
  const { draft, plan, agreementMessage } = p.planned ?? {};
  try {
    return Number.isSafeInteger(p.revision) && p.revision > 0 && text(jobId) && draft?.jobId === jobId
      && (!p.sessionBegin || (p.sessionBegin.scope?.jobId === jobId && text(p.sessionBegin.requestId) && text(p.sessionBegin.claim)
        && text(p.contextAcceptance?.requestId) && (p.contextChallenge?.requestId === undefined || text(p.contextChallenge.requestId))))
      && text(plan?.agreementHash) && isDeepStrictEqual(plan.draft, draft) && text(agreementMessage)
      && Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString() === agreementMessage;
  } catch { return false; }
}

// The client saves the command before its handoff. Only a first, unanswered admission can have stopped between those writes.
function matchesCommand(p, record, id, handoff, command) {
  const { bodyHash, ...material } = command, { body, scope, capability, delegation } = material;
  const { jobId, buyer, seller } = p.sessionBegin.scope, { agreementHash } = p.planned.plan;
  const { payload, signature } = p.sessionDelegation;
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || id !== command.requestId || !signingRoutes.has(body.route) || body.jobId !== jobId
    || !text(p.signatures?.agreement) || !text(capability) || capability !== p.sessionCommandCapability.token
    || !isDeepStrictEqual(delegation, { payload, signature }) || bodyHash !== sha256Hex(canonicalize(material))
    || ![null, agreementHash].includes(scope.agreementHash)
    || !isDeepStrictEqual(scope, { ...p.sessionBegin.scope, route: body.route, agreementHash: scope.agreementHash })) return false;
  if (handoff === undefined) return record.attempts === 1 && record.clearAttempts === 0 && record.lastClass === 'unknown'
    && Number.isSafeInteger(record.sentAt) && !Object.hasOwn(record, 'answer') && !record.undecided
    && record.bodyB64 === Buffer.from(canonicalize(command)).toString('base64url');
  return handoff.route === body.route && handoff.bodyB64 === record.bodyB64 && handoff.bodyHash === bodyHash
    && handoff.jobId === jobId && handoff.buyer === buyer && handoff.seller === seller
    && handoff.capabilityRef === sha256Hex(capability) && ['pending', 'answered'].includes(handoff.stage);
}

// Read the original request, including the proposal inside a delegated command. A corrupt record is not an absent one.
function matchesRequest(p, record, id, handoff) {
  try {
    const bytes = Buffer.from(record.bodyB64, 'base64url'), body = JSON.parse(bytes.toString());
    if (!Number.isSafeInteger(record.attempts) || record.attempts < 1 || !Number.isSafeInteger(record.clearAttempts)
      || record.clearAttempts < 0 || record.clearAttempts > record.attempts || !text(record.attemptId) || record.bodyB64 !== bytes.toString('base64url') || record.bodyHash !== sha256Hex(bytes)
      || record.path !== (id ? DACS_SELLER_SESSION_PATHS.commands : PROPOSALS)) return false;
    if (id && !matchesCommand(p, record, id, handoff, body)) return false;
    const { proposal, transportIdentity } = id ? body.body.payload : body;
    if (id && body.body.route === STATE) {
      // The first read precedes publication. Bind its proposal hash to the signature already on file.
      const { plan } = p.planned, party = body.scope.buyer, value = decodeSignature(p.signatures.agreement).toString('base64url');
      const contribution = { contributionVersion: '1', planHash: plan.planHash, role: 'buyer', party, signature: { party, algorithm: 'ed25519', value } };
      const buyerContribution = { ...contribution, contributionHash: sha256Hex(canonicalize(contribution)) };
      return isDeepStrictEqual(body.body.payload, { transportIdentity: p.agreementTransportIdentity })
        && transportIdentity.seller === body.scope.seller && isFixedPriceAgreementProposalEnvelope({
          proposal: { proposalVersion: '1', plan, buyerContribution, proposalHash: transportIdentity.proposalHash }, transportIdentity });
    }
    if (id && body.body.route === COMMITMENT_SIGNATURE) {
      const { jobId, agreement, signedProjectionText } = body.body.payload, { agreementHash } = p.planned.plan;
      return jobId === body.scope.jobId && body.scope.agreementHash === agreementHash && text(signedProjectionText)
        && p.agreementBinding?.agreementHash === agreementHash && contentHash(agreement) === agreementHash;
    }
    if (proposal.plan === undefined) return !id && !transportIdentity && !p.agreementTransportIdentity
      && text(proposal.agreementHash) && proposal.agreementHash === p.planned.plan.agreementHash;
    return isFixedPriceAgreementProposalEnvelope({ proposal, transportIdentity })
      && isDeepStrictEqual(proposal.plan, p.planned.plan) && isDeepStrictEqual(transportIdentity, p.agreementTransportIdentity)
      && proposal.buyerContribution.signature.value === decodeSignature(p.signatures.agreement).toString('base64url');
  } catch { return false; }
}

function proposalRequests(p) {
  const { sellerRequests: requests = {}, delegatedCommandHandoffs: handoffs = {} } = p;
  if (!object(requests) || !object(handoffs)) return false;
  let found = false;
  for (const [id, entry] of Object.entries(handoffs)) {
    if (!text(id) || !object(entry) || !text(entry.route)) return false;
    if (!signingRoutes.has(entry.route)) continue;
    if (!matchesRequest(p, requests['session:' + id], id, entry)) return false;
    found = true;
  }
  for (const [key, record] of Object.entries(requests)) {
    if (!text(key) || !object(record) || !text(record.attemptId) || !text(record.path)
      || (key.startsWith('session:') && !text(key.slice(8)))) return false;
    if (key === PROPOSALS) {
      if (!matchesRequest(p, record)) return false;
      found = true;
    } else if (record.path === PROPOSALS) return false;
    else if (record.stage === 'agreement-signing') {
      const id = key.slice(8);
      if (!key.startsWith('session:') || (Object.hasOwn(handoffs, id)
        ? !signingRoutes.has(handoffs[id].route) : !matchesRequest(p, record, id))) return false;
      found = true;
    }
  }
  return found ? 'requested' : 'absent';
}

/** Only an intact unsigned plan can open a wallet. A saved signature is progress even before a seller request exists. */
export function agreementProgress(p = {}, { status, outcomeUnknown, stage = p.stage, revision = p.revision ?? 0,
  jobId = p.planned?.draft?.jobId, delivery = null, history }) {
  const pending = status === 'agreement_pending' && !outcomeUnknown;
  const signing = pending && stage === 'agreement-signing';
  const signed = signedDraft(p.planned, p.signatures);
  const later = delivery !== null || laterSteps.some(key => Object.hasOwn(p, key) && !(signed && key === 'walletAnchor' && p[key] === null));
  const requests = pending ? proposalRequests(p) : 'absent';
  const identity = stage === 'identity' && !Object.hasOwn(p, 'planned') && !Object.hasOwn(p, 'signatures');
  const clear = !later && requests === 'absent' && !Object.hasOwn(p, 'agreementTransportIdentity');
  const validPlan = pending && validSigningPlan(p, jobId);
  const unsigned = signing && validPlan && clear && !Object.hasOwn(p, 'signatures');
  // A later event still counts if the corresponding state field was lost.
  let recorded = false;
  if (pending && !signed && history) {
    try { recorded = history().some(event => ['protocol_agreement_signed', 'protocol_wallet_anchor_claimed'].includes(event.type)); }
    catch { recorded = true; }
  }
  const conflict = recorded || stage !== p.stage || revision !== (p.revision ?? 0) || !requests || (p.notSaved && !signed) || p.bootstrapEnd
    || (delivery !== null && !['waiting', 'fetched', 'retired'].includes(delivery)
      && !(text(delivery?.id) && ['issued', 'claimed', 'retired'].includes(delivery.state)))
    || (signing && Object.hasOwn(p, 'claim'))
    || (p.planned?.plan && !text(p.planned.plan.agreementHash))
    || (signed && !validPlan)
    || (Object.hasOwn(p, 'walletAnchorClaimed') && p.walletAnchorClaimed !== true)
    || (Object.hasOwn(p, 'agreementTransportIdentity') && (!text(p.agreementTransportIdentity?.agreementHash)
      || p.agreementTransportIdentity.agreementHash !== p.planned?.plan?.agreementHash))
    || (p.walletAnchor?.receiptContentHash !== undefined && p.walletAnchor.receiptContentHash !== p.planned?.plan?.agreementHash)
    || (p.planned?.draft?.jobId !== undefined && (!text(jobId) || jobId !== p.planned.draft.jobId));
  const unknown = pending && (conflict || !(unsigned || (identity && clear) || (signed && stage !== 'identity')));
  const waiting = signing && !unknown && signed && !later;
  return {
    agreementSignatureSaved: signed && !unknown,
    agreementSignatureUnknown: Boolean(unknown),
    agreementWaitingForSeller: waiting,
    advice: unknown ? AGREEMENT_SIGNATURE_UNKNOWN
      : waiting ? 'Your Agreement signature is saved. The seller has not answered yet. Nothing was paid. Check the saved purchase again. Do not sign again.'
      : pending && signed ? 'Your Agreement signature is saved. Check the saved order status on the purchase page. Do not sign again.' : null,
    ...(unsigned && !unknown ? { agreementSigningRevision: revision } : {}),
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
export function startPlan(p, { delivery = null, sessionGone = false, history } = {}) {
  const fits = (met) => { if (!met) throw new OperationError('bootstrap_disposition_invalid', 'the saved steps of this purchase do not fit together, so it cannot go on'); };
  const { bootstrapEnd: end, sessionBegin: begin, sessionDelegation: delegation, identity, challenge, buyerBundle, contextAcceptance: context, planned } = p;
  if (end != null) {
    fits(text(end.code) && ['failed-bootstrap', 'vet-non-pass'].includes(end.kind));
    return { kind: 'failed', code: sellerRefusalCode(end) ?? 'seller_refused', freshPurchase: end.kind === 'failed-bootstrap' };
  }
  const progress = agreementProgress(p, { status: 'agreement_pending', delivery, history, jobId: begin?.scope?.jobId });
  if (progress.agreementSignatureUnknown) throw new OperationError('bootstrap_disposition_invalid', AGREEMENT_SIGNATURE_UNKNOWN);
  if (progress.agreementSignatureSaved && delivery?.state === 'claimed') return { kind: 'create-recovery', delivery };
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
  fits((!p.signatures || signedDraft(planned, p.signatures)) && (!delivery || p.signatures));
  fits(!planned || (text(planned.plan?.agreementHash) && (progress.agreementSignatureSaved || progress.agreementSigningRevision !== undefined)));

  if (!delegation || !p.delegationMessage) return { kind: 'begin', message: begin.buyerProofMessage, scope: begin.scope, needsProof: !begin.body && !begin.claim };
  if (!delegation.signature) return null;
  if (!buyerBundle) return { kind: 'reuse-delegation' };
  const at = { identity: { bundle }, challenge: { sessionNonce }, challengeScope: { generatedAt } };
  if (!planned) return { kind: 'pending', next: accepted ? 'context' : 'presentation', ...at };
  Object.assign(at, { context: { vetRefs: { buyer: vet('buyer'), seller: vet('seller') } }, agreement: { draft } });
  return progress.agreementSignatureSaved ? { kind: 'signed', ...at, delivery } : { kind: 'accepted', ...at };
}
