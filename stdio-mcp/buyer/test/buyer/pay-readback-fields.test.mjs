import assert from 'node:assert/strict';
import test from 'node:test';
import { noUnreadCreate } from '../../src/engine-pay.mjs';

const id = 'pur_ABCDEFGHIJKLMNOP', other = 'pur_QRSTUVWXYZabcdef';
const fields = { wallet: 'buyer', jobId: 'job', agreementHash: 'agreement', hash: 'a'.repeat(64) };
function readback({ wallet, jobId, agreementHash, hash } = fields) {
  const receipt = { state: 'finalized', nonce: '8', observationDisposition: 'established', transactionRef: { value: hash }, contentHash: agreementHash };
  const signed = { hash, content: { type: 'storageProgram', nonce: 8, from: wallet, data: [null, { operation: 'CREATE_STORAGE_PROGRAM', metadata: { artifactKind: 'Agreement' }, data: { jobId } }] } };
  const agreement = { hash: agreementHash, anchorReceipt: receipt, signedProjection: signed };
  const sellerReceipt = { agreementHash };
  const terms = { buyer: { wallet }, protocol: { jobId } };
  const operation = { id, terms, state: { protocol: { agreement, sellerReceipt } } };
  const record = { hash, operationId: id, purchaseId: id, status: 'finalized', observation: 'native-read-visible',
    wallet, jobId, nonce: 8, agreementHash };
  const issued = { status: 'readback-only', noResend: true, records: [record] };
  const protocol = { supportsMode: () => true, readIssued: async () => issued };
  return { protocol, operation, payingFor: id, issued, record, receipt, signed, sellerReceipt };
}

test('Pay accepts a single established order with both identifiers', async () => {
  assert.equal(await noUnreadCreate(readback()), true);
});

for (const [field, change] of Object.entries({
  'missing verdict': x => { x.protocol.readIssued = async () => null; },
  'legacy hash alone': x => { x.issued.records = [{ hash: fields.hash }]; },
  'missing status': x => { delete x.record.status; },
  'indeterminate status': x => { x.record.status = 'indeterminate'; },
  'pending broadcast': x => { x.record.status = 'broadcast-started'; },
  'missing observation': x => { delete x.record.observation; },
  'wrong observation': x => { x.record.observation = 'indeterminate'; },
  'missing operation': x => { delete x.record.operationId; },
  'missing purchase': x => { delete x.record.purchaseId; },
  'read wallet': x => { x.record.wallet = 'another'; },
  'read job': x => { x.record.jobId = 'another'; },
  'read Agreement': x => { x.record.agreementHash = 'another'; },
  'read nonce': x => { x.record.nonce++; },
  'receipt nonce': x => { x.receipt.nonce = '9'; },
  'signed nonce': x => { x.signed.content.nonce++; },
  'missing nonce': x => { delete x.record.nonce; delete x.signed.content.nonce; delete x.receipt.nonce; },
  'transaction type': x => { x.signed.content.type = 'native'; },
  'storage operation': x => { x.signed.content.data[1].operation = 'UPDATE_STORAGE_PROGRAM'; },
  'artifact kind': x => { x.signed.content.data[1].metadata.artifactKind = 'Commitment'; },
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
