import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { signSellerSessionDelegation } from '@kynesyslabs/dacs/wire';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';

const digest = value => sha256Hex(canonicalize(value));

// The session fields read at approval and payment, bound to this purchase and its buyer's connection.
export async function paymentApproval({ id, terms, expiresAt: rowEnd }, wallet, { admission: { binding, currentLocal }, now }) {
  const { listing: { listingId, version, contentHash }, protocol: { jobId }, seller: { claim: seller } } = terms;
  const originalDeadline = Date.parse(terms.approvalExpiresAt), currentDeadline = Date.parse(rowEnd), notBefore = now();
  const expiresAt = Math.min(originalDeadline, currentDeadline, notBefore + 20 * 60_000);
  const scope = { buyer: wallet.claim, seller, listingPin: { listingId, version, contentHash }, jobId, expiresAt };
  const sessionDelegation = await signSellerSessionDelegation({
    version: '1', kind: 'seller-session-delegation', ...scope, sessionPublicKey: createEphemeralWallet().address.slice(2), notBefore, profile: binding.profile,
  }, { claim: wallet.claim, sign: bytes => wallet.signBytes(bytes) }, binding, currentLocal());
  const approvalSnapshot = { purchaseId: id, buyer: wallet.claim, bindingDigest: digest(binding), originalDeadline, currentDeadline,
    expiresAt, signedRev: digest(sessionDelegation), approved: null };
  return { sessionBegin: { scope, approvalSnapshot }, sessionDelegation };
}
