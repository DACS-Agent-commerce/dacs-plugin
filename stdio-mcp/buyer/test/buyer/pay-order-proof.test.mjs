import assert from 'node:assert/strict';
import test from 'node:test';
import { noUnreadCreate } from '../../src/engine-pay.mjs';

const id = 'pur_ABCDEFGHIJKLMNOP', hash = 'a'.repeat(64), agreementHash = 'b'.repeat(64);
const otherHash = 'c'.repeat(64);
function order() {
  const wallet = '0x' + 'd'.repeat(64), jobId = 'order';
  const agreement = {
    hash: agreementHash,
    anchorReceipt: { state: 'finalized', nonce: '8', observationDisposition: 'established', transactionRef: { value: hash }, contentHash: agreementHash },
    signedProjection: { hash, content: { type: 'storageProgram', nonce: 8, from: wallet, data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', metadata: { artifactKind: 'Agreement' }, data: { jobId } }] } },
  };
  const sellerReceipt = { agreementHash };
  const operation = { id, terms: { buyer: { wallet }, protocol: { jobId } }, state: { protocol: { agreement, sellerReceipt } } };
  const record = { hash, operationId: id, purchaseId: id, status: 'finalized', observation: 'native-read-visible',
    wallet, jobId, nonce: 8, agreementHash };
  const protocol = {
    supportsMode: () => true,
    readIssued: async () => ({ status: 'readback-only', noResend: true, records: [record] }),
  };
  return { record, receipt: agreement.anchorReceipt, sellerReceipt, check: () => noUnreadCreate({ protocol, operation, payingFor: id }) };
}

for (const [field, change] of Object.entries({
  'wallet purchase ID': ({ record }) => { record.purchaseId = 'pur_QRSTUVWXYZabcdef'; },
  'anchor content hash': ({ receipt }) => { receipt.contentHash = otherHash; },
  'seller agreement hash': ({ sellerReceipt }) => { sellerReceipt.agreementHash = otherHash; },
})) {
  test(`the finalized order must match the ${field}`, async () => {
    const saved = order();
    assert.equal(await saved.check(), true);
    change(saved);
    assert.equal(await saved.check(), false);
  });
}
