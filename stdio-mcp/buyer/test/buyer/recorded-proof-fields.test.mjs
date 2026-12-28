import assert from 'node:assert/strict';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';

const { mayCancelRecorded, recordedEnd } = await import('../../src/purchase-store.mjs');
const history = [{ seq: 1, type: 'approved' }], ended = [...history, { seq: 2, type: 'cancelled' }];

function order() {
  const hash = 'a'.repeat(64), wallet = 'buyer', jobId = 'job', agreementHash = 'b'.repeat(64);
  const agreement = {
    hash: agreementHash,
    anchorReceipt: { state: 'finalized', observationDisposition: 'established', transactionRef: { value: hash }, contentHash: agreementHash },
    signedProjection: { hash, content: { from: wallet, nonce: 1, data: [null, { data: { jobId } }] } },
  };
  return { id: 'purchase', accountId: 'account', status: 'approved', terms: { buyer: { wallet }, protocol: { jobId } }, state: { protocol: { agreement } } };
}

async function check(operation, expected) {
  let reads = 0;
  issuance.read = () => { reads++; return snapshot(operation); };
  const allowed = await mayCancelRecorded({}, operation, history);
  const complete = recordedEnd({ ...operation, status: 'cancelled' }, ended);
  assert.deepEqual([allowed, complete, reads], [expected, expected, Number(expected)]);
}

test('a recorded order ties its finalized receipt to the signed content and unpaid history', async () => {
  await check(order(), true);
  const changed = order();
  changed.state.protocol.agreement.signedProjection.content.from = 'another buyer';
  await check(changed, false);
  const issued = order();
  issued.state.protocol.nativePaymentLaneIssued = true;
  await check(issued, false);
});

for (const [field, set] of [
  ['agreement hash', (terms, agreement, value) => { agreement.hash = agreement.anchorReceipt.contentHash = value; }],
  ['buyer wallet', (terms, agreement, value) => { terms.buyer.wallet = agreement.signedProjection.content.from = value; }],
  ['job ID', (terms, agreement, value) => { terms.protocol.jobId = agreement.signedProjection.content.data[1].data.jobId = value; }],
]) test(`a recorded order needs a nonblank string for the ${field} on both sides`, async () => {
  for (const value of [undefined, null, '', '  ', 7]) {
    const operation = order();
    set(operation.terms, operation.state.protocol.agreement, value);
    await check(operation, false);
  }
});

test('a recorded order needs the saved buyer and protocol terms', async () => {
  for (const terms of [undefined, {}, { buyer: { wallet: 'buyer' } }]) await check({ ...order(), terms }, false);
});
