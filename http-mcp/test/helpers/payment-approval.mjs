import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1, signSellerSessionDelegation } from '@kynesyslabs/dacs/wire';
import { tp1WireProfile } from '../../public/portal/tp1-profile.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { SELLER } from './admitted-session.mjs';

const digest = value => sha256Hex(canonicalize(value));

// Enroll the listing's seller before the app opens its participant reader.
export async function paymentWorld(t, start, appOptions = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'payment-approval-'));
  try {
    chmodSync(dataDir, 0o700);
    const entries = [{ claim: SELLER.claim, profile: tp1WireProfile(), modules: TESTNET_PROFILE_TP1.tuple, evidence: 'test enrollment', revoked: false }];
    writeFileSync(join(dataDir, 'participant-enrollment.json'), JSON.stringify({ format: 'dacs-participant-enrollment/v1', entries }), { mode: 0o600 });
    return await start(t, { settings: { dataDir }, appOptions });
  } finally {
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  }
}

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
