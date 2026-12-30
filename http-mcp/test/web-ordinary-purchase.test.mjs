import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/web-purchase-world.mjs';

test('one ordinary purchase settles with two signatures and two sends, and so does the next one', async t => {
  const w = await setup(t);
  const { nativeAgreementPayment, walletAgreement } = w.opened.session.protocol;
  assert.equal(nativeAgreementPayment, walletAgreement.sourceCapability);
  await w.settle(w.purchase);
  // This world settles the payment but delivers nothing, so the client first asks for a review of the open paid order.
  await w.reviewPrior();
  await w.settle(w.second);
  assert.equal(new Set(w.node.sent).size, 4);
  assert.deepEqual([w.node.signatures.length, w.node.confirmations.length, w.node.sent.length], [4, 4, 4]);
});
