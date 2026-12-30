// Script just the two evidence reads. The client receives the seller commands and writes the purchase itself.
const source = new URL('./dacs/native-payment-evidence-consumer.mjs', import.meta.resolve('@kynesyslabs/dacs-client'));
const consumer = await import(source);
export const {NATIVE_PAYMENT_EVIDENCE, usesNativePaymentEvidence} = consumer;
export const evidence = {visible: false, reads: 0, rejectDelivery: false};

export function nativePaymentEvidenceConfig(value) {
  const config = consumer.nativePaymentEvidenceConfig(value);
  return config && {...config, readEvidence() {
    evidence.reads++;
    return evidence.visible ? {disposition: 'present', ref: {}, receipt: {}} : {disposition: 'pending', reason: 'waiting'};
  }};
}

export function readDemDeliveryReady({answer}) {
  if (evidence.rejectDelivery) return {disposition: 'rejected', reason: 'delivery does not match the agreement'};
  // Real dem-delivery-consumer.mjs sets evidenceHold client-side when delivery evidence is not yet read back.
  const hold = answer.delivery?.evidencePublication === 'held-readback-only' && !answer.delivery?.evidenceHold
    ? {evidenceHold: {status: 'pending', logicalAddress: 'report-evidence', reason: answer.delivery.reason ?? 'waiting'}}
    : {};
  return {disposition: 'present', delivery: {...answer.delivery, ...hold, fulfilmentId: '1'.repeat(64), payloadHash: '2'.repeat(64),
    deliverableRef: {anchor: {kind: 'test', locator: 'report'}}, report: {title: 'Test report'}}};
}
