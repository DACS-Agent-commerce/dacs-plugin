// File-backed test modules stand in for the seller and external proofs. The installed
// protocol owns approval checks, request records, handoffs and delivery transitions.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

const client = import.meta.resolve('@kynesyslabs/dacs-client');
const protocol = new URL('./dacs/protocol-purchases.mjs', client).href;
const readers = new Set(['./native-agreement-payment-consumer.mjs', './native-payment-evidence-consumer.mjs',
  './buyer-chain-readback.mjs', './seller-session-command-client.mjs', './dem-delivery-consumer.mjs']);

export let NATIVE_AGREEMENT_PAYMENT, usesNativeAgreementPayment, NATIVE_PAYMENT_EVIDENCE, usesNativePaymentEvidence;
export let signedCreateBytes, signedCreateFor, POINTER_MISSING;
let payment, evidence;
export async function installReaders() {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === protocol && readers.has(specifier)) return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  } });
  try {
    await import('@kynesyslabs/dacs-client');
    payment = await import(new URL('./dacs/native-agreement-payment-consumer.mjs', client));
    evidence = await import(new URL('./dacs/native-payment-evidence-consumer.mjs', client));
    ({ NATIVE_AGREEMENT_PAYMENT, usesNativeAgreementPayment } = payment);
    ({ NATIVE_PAYMENT_EVIDENCE, usesNativePaymentEvidence } = evidence);
    ({ signedCreateBytes, signedCreateFor, POINTER_MISSING } = await import(new URL('./dacs/buyer-chain-readback.mjs', client)));
    return await import(protocol);
  } finally { hooks.deregister(); }
}

export const commitment = { contentHash: 'c'.repeat(64), signer: 'fixture', committedAt: '2026-01-01T00:00:00.000Z' };
export const reports = [], deliveries = [];
export function nativeAgreementPaymentConfig(...args) {
  const config = payment.nativeAgreementPaymentConfig(...args);
  return config && { ...config, verifyAgreement: async () => {} };
}
export function createBuyerChainReadback() {
  return { readCommitment: async () => ({ status: 'verified', ...commitment }) };
}
export function createSellerSessionCommandClient({ assertNotStopped }) {
  return { async command({ body, expected }) {
    const { route, payload } = body.body;
    assert.equal(route, DACS_SELLER_HTTP_PATHS.payments);
    assertNotStopped(DACS_SELLER_SESSION_PATHS.commands, route);
    reports.push(payload.txHash);
    const answer = { status: 'payment-evidenced', delivery: { status: 'delivery-ready' } };
    const request = expected.request;
    return { status: 200, request, bodyBytes: Buffer.from(canonicalize({ request, result: { answer } })), finish() {} };
  } };
}
export function nativePaymentEvidenceConfig(value) {
  const config = evidence.nativePaymentEvidenceConfig(value);
  return config && { ...config, readEvidence: async ({ txHash }) => ({ disposition: 'present', ref: { txHash }, receipt: { txHash } }) };
}
export async function readDemDeliveryReady({ agreement }) {
  deliveries.push(agreement.jobId);
  return { disposition: 'present', delivery: { status: 'delivery-ready', payloadHash: commitment.contentHash, jobId: agreement.jobId } };
}
