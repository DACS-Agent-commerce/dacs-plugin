import { createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, fixedPriceAgreementSignedBytes } from '@kynesyslabs/dacs';
import fixture from '../fixtures/c0-agreement.json' with { type: 'json' };

// Build the same three copies the client saves and the request it projects from them.
export function savedAgreement({ jobId, generatedAt = Date.now(), parties } = {}) {
  const draft = structuredClone(deriveFixedPriceAgreement(fixture.input));
  if (jobId) draft.jobId = jobId;
  draft.generatedAt = generatedAt;
  draft.terms.deadline = generatedAt + 3_600_000;
  if (parties) for (const party of draft.parties) Object.assign(party, parties[party.role]);
  return planFor(draft);
}

export function planFor(draft) {
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const agreementMessage = Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString();
  return { draft, plan, agreementMessage, anchorMessage: null };
}

export const requestFor = ({ plan, agreementMessage, anchorMessage }) => ({
  kind: 'agreement', agreementHash: plan.agreementHash, agreementMessage, anchorMessage,
});

const planRevision = 7;

// Keep the TP-1 draft (including its Vet references) when the purchase already has one.
// As in the client, the signatures member is absent until the next save.
export function signingProtocol({ draft, wallet, signature, ...options } = {}) {
  const planned = draft ? planFor(draft) : savedAgreement(options);
  if (wallet) signature = wallet.signHex(planned.agreementMessage);
  return {
    stage: 'agreement-signing', revision: signature === undefined ? planRevision : planRevision + 1, planned,
    ...(signature === undefined ? {} : { signatures: { agreement: signature } }),
  };
}

// A page may review identity before a plan exists. Only the saved plan has a signing revision.
export function unsignedAgreement(stage = 'agreement-signing', extra = {}) {
  const planned = stage === 'agreement-signing';
  return {
    status: 'agreement_pending', delivery: null, agreementSignatureSaved: false, agreementWaitingForSeller: false,
    ...(planned && { agreementSigningRevision: planRevision }),
    evidence: { protocol: { stage, ...(planned && { revision: planRevision }), ...extra } },
  };
}
