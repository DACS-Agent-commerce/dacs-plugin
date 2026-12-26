// Approval revision digests and message-effect descriptors for a staged Start.
import { canonicalJson, sha256Hex } from './intent.mjs';

/** Resolves the 70-character approval revision over the immutable Start scope. */
export async function approvalRevision(intent) {
  const d = intent.delegation;
  const delegationScope = d ? { version: d.version, kind: d.kind, buyer: d.buyer, seller: d.seller, listingPin: d.listingPin, jobId: d.jobId, expiresAt: d.expiresAt, profile: d.profile } : null;
  const scope = { version: intent.version, purchase: intent.purchase, account: intent.account, wallet: intent.wallet, buyer: intent.buyer, termsHash: intent.termsHash, profile: intent.profile, job: intent.job, listing: intent.listing, anchor: intent.anchor, seller: intent.seller, price: intent.price, network: intent.network, agreement: intent.agreement, delegationScope, vet: intent.vet, steps: intent.steps, writes: intent.writes, fees: intent.fees };
  return `start:${await sha256Hex(canonicalJson(scope))}`;
}

/** Resolves the 70-character revision for one checked begin proof request. */
export async function beginProofRevision({ purchase, termsHash, wallet, message }) {
  return `begin:${await sha256Hex(canonicalJson({ purchase, termsHash, wallet, message }))}`;
}

/** Builds a synchronous wallet message-effect descriptor bound to one resolved revision and liveness check. `again`: the kept signature is sent once more. */
export function effectFor(intent, purpose, { revision, submit, live, again = false }) {
  if (typeof revision !== 'string' || !revision || revision.length > 128) throw new TypeError('effectFor needs a resolved approval revision string');
  if (typeof submit !== 'function' || typeof live !== 'function') throw new TypeError('effectFor needs callable submit and live functions');
  return Object.freeze({
    operationId: intent.purchase,
    approvalRevision: revision,
    purpose,
    approval() { try { return live() === true ? true : 'approval_consumed'; } catch { return 'approval_consumed'; } },
    submit,
    ...(again && { again: true }),
  });
}
