import assert from 'node:assert/strict';
import test from 'node:test';
import { noUnreadCreate } from '../../src/engine-pay.mjs';

const id = 'pur_ABCDEFGHIJKLMNOP', other = 'pur_QRSTUVWXYZabcdef';
const fields = { wallet: 'buyer', jobId: 'job', agreementHash: 'agreement', hash: 'a'.repeat(64) };
function readback({ wallet, jobId, agreementHash, hash } = fields) {
  const receipt = { state: 'finalized', observationDisposition: 'established', transactionRef: { value: hash }, contentHash: agreementHash };
  const signed = { hash, content: { from: wallet, data: [null, { data: { jobId } }] } };
  const agreement = { hash: agreementHash, anchorReceipt: receipt, signedProjection: signed };
  const sellerReceipt = { agreementHash };
  const terms = { buyer: { wallet }, protocol: { jobId } };
  const operation = { id, terms, state: { protocol: { agreement, sellerReceipt } } };
  const record = { hash, operationId: id, purchaseId: id };
  const issued = { status: 'readback-only', noResend: true, records: [record] };
  const protocol = { supportsMode: () => true, readIssued: async () => issued };
  return { protocol, operation, payingFor: id, issued, record, receipt, signed, sellerReceipt };
}

test('Pay accepts a single established order with both identifiers', async () => {
  assert.equal(await noUnreadCreate(readback()), true);
});

for (const [field, change] of Object.entries({
  mode: x => { x.protocol.supportsMode = () => false; },
  operation: x => { x.operation.id = other; },
  status: x => { x.issued.status = 'pending'; },
  noResend: x => { x.issued.noResend = false; },
  records: x => { x.issued.records = { ...x.issued.records, length: 1, [Symbol.iterator]: Array.prototype.values }; },
  state: x => { x.receipt.state = 'pending'; },
  observation: x => { x.receipt.observationDisposition = 'indeterminate'; },
  'signed hash': x => { x.signed.hash = 'b'.repeat(64); },
  wallet: x => { x.signed.content.from = 'another'; },
  job: x => { x.signed.content.data[1].data.jobId = 'another'; },
  'receipt hash': x => { x.receipt.contentHash = 'another'; },
  'seller receipt hash': x => { x.sellerReceipt.agreementHash = 'another'; },
  'record hash': x => { x.record.hash = 'b'.repeat(64); },
  operationId: x => { x.record.operationId = other; },
  purchaseId: x => { x.record.purchaseId = other; },
})) {
  test(`Pay checks the order readback field for ${field}`, async () => {
    const input = readback();
    change(input);
    assert.equal(await noUnreadCreate(input), false);
  });
}

test('Pay checks the format of the order transaction hash', async () => {
  assert.equal(await noUnreadCreate(readback({ ...fields, hash: 'short' })), false);
});

for (const field of ['wallet', 'jobId', 'agreementHash']) {
  for (const value of [undefined, '', ' ', 1]) {
    test(`Pay requires a nonempty ${field} when the saved value is ${JSON.stringify(value)}`, async () => {
      const input = readback({ ...fields, [field]: value });
      assert.equal(await noUnreadCreate(input), false);
    });
  }
}
