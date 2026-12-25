// Where a purchase stands in its seller session, read from its saved protocol state alone. Nothing here signs, sends or writes.
import { isDeepStrictEqual } from 'node:util';
import { SellerRefusedError } from '@kynesyslabs/dacs-client';
import { OperationError } from '../operations.mjs';

const SAVED_STEPS = ['sessionBegin', 'sessionDelegation', 'challenge', 'identity', 'buyerBundle', 'sessionCommandCapability', 'contextChallenge', 'contextAcceptance', 'planned', 'signatures'];
const text = (value) => typeof value === 'string' && value !== '';
const object = (value) => value !== null && typeof value === 'object';
const answered = (p, step) => { const entry = p.delegatedCommandHandoffs?.[step?.requestId]; return entry?.stage === 'answered' ? entry : null; };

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
    return { kind: 'failed', code: end.code, freshPurchase: end.kind === 'failed-bootstrap' };
  }
  if (signatures && delivery?.state === 'claimed') return { kind: 'create-recovery', delivery };
  if (sessionGone) throw new OperationError('session_gone_reapprove', 'the seller session key of this purchase changed, so the earlier approval does not cover it; prepare the purchase again');
  const definite = [p.contextChallenge, context].map((step) => answered(p, step)).find((entry) => entry?.answerClass === 'definite' && entry.refusal);
  const refusal = begin?.refusal ?? delegation?.bootstrapRefusal ?? delegation?.identityRefusal ?? definite?.refusal;
  if (refusal) throw new SellerRefusedError(refusal.error, 'the seller refused this request', refusal.status);

  // Each saved step needs the one before it, for the same buyer, seller, job, Listing and challenge.
  fits(object(begin?.scope) && text(begin.requestId) && text(begin.buyerProofMessage) && begin.proofPayload?.requestId === begin.requestId);
  fits(!delegation || (begin.claim && ['buyer', 'seller', 'jobId', 'listingPin'].every((name) => isDeepStrictEqual(delegation.payload?.[name], begin.scope[name]))));
  fits(!delegation?.signature || p.delegationMessage);
  const { bundle } = identity ?? {}, sessionNonce = challenge?.sessionNonce, generatedAt = p.challengeScope?.generatedAt, accepted = p.contextChallenge?.answer;
  fits((!identity && !challenge) || (delegation?.signature && object(bundle) && !bundle.presentation && text(identity.message) && text(sessionNonce)
    && bundle.sessionNonce === sessionNonce && Number.isSafeInteger(generatedAt)));
  fits((!buyerBundle || identity) && (!accepted || (buyerBundle && accepted.sessionNonce === sessionNonce)) && (!context || accepted));
  const draft = planned?.draft, vet = (role) => draft.parties?.find((party) => party.role === role)?.vetRecordRef;
  fits(!planned || (context?.resolved && draft?.generatedAt === generatedAt && object(vet('buyer') ?? null) && object(vet('seller') ?? null)));
  fits((!signatures || planned) && (!delivery || signatures));

  if (!delegation || !p.delegationMessage) return { kind: 'begin', message: begin.buyerProofMessage, scope: begin.scope, needsProof: !begin.body && !begin.claim };
  if (!delegation.signature) return null;
  if (!buyerBundle) return { kind: 'reuse-delegation' };
  const at = { identity: { bundle }, challenge: { sessionNonce }, challengeScope: { generatedAt } };
  if (!planned) return { kind: 'pending', next: accepted ? 'context' : 'presentation', ...at };
  Object.assign(at, { context: { vetRefs: { buyer: vet('buyer'), seller: vet('seller') } }, agreement: { draft } });
  return signatures ? { kind: 'signed', ...at, delivery } : { kind: 'accepted', ...at };
}
