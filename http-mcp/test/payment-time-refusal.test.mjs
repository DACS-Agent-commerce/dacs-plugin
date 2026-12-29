import assert from 'node:assert/strict';
import test from 'node:test';
import { handoffRefusal } from '../src/portal/handoff-refusal.mjs';
import { PAYMENT_WINDOW_ENDED_MESSAGE } from '../src/wallet/signed-relay-admission.mjs';

test('a short payment window calls for cancellation in ChatGPT before a new purchase and no retry', () => {
  const code = 'payment_time_too_short';
  const advice = 'Cancel this purchase in ChatGPT and prepare a new one if you still want to buy.';
  assert.ok(PAYMENT_WINDOW_ENDED_MESSAGE.endsWith(advice));
  const refusal = handoffRefusal(code);
  assert.deepEqual(refusal, {
    code, approvalValid: false, retryRead: false,
    message: `Too little time is left for this payment. No payment was signed or sent. Cancel this purchase in ChatGPT before starting a new one.`,
  });
  assert.ok(Object.isFrozen(refusal));
  const repeated = handoffRefusal('payment_terms_cancelled');
  assert.deepEqual(repeated, {
    code: 'payment_terms_cancelled', approvalValid: false, retryRead: false,
    message: 'This payment would repeat a cancelled purchase\'s payment terms, so it was not offered for signing. No payment was sent. Cancel this purchase in ChatGPT.',
  });
  assert.ok(Object.isFrozen(repeated));
});

test('refusal text follows order and payment evidence even when approval status is stale', () => {
  const receipt = { transactionRef: { value: 'a'.repeat(64) } };
  const order = 'The signed order (Agreement) was submitted. ';
  const code = 'listing_recheck_unavailable';
  const view = (status, protocol) => handoffRefusal(code, { status, state: { protocol } });
  for (const protocol of [{ walletAnchorReceipt: receipt }, { agreement: { anchorReceipt: receipt } }]) {
    assert.equal(view('awaiting_approval', protocol).message, order + 'Payment approval is pending. No payment was signed or sent.');
    assert.equal(view('approved', protocol).message, order + 'The listing could not be checked again just now. Your payment approval stays valid. No payment was signed or sent. Check the listing again shortly.');
    for (const [status, patch] of [['payment_handoff', {}], ['approved', { nativePaymentLaneIssued: true }], ['payment_uncertain', {}]]) {
      const refusal = view(status, { ...protocol, ...patch });
      assert.deepEqual(refusal, { code, approvalValid: true, retryRead: true,
        message: order + 'This payment was already given to a wallet and may have been sent. Do not pay again. Check the status.' });
    }
    assert.equal(view('settled_verified', { ...protocol, transfer: { txHash: 'test' } }).message,
      order + 'Payment verified on the chain. Do not pay again.');
    for (const key of [code, 'native_payment_already_issued', 'payment_time_too_short', 'payment_terms_cancelled', 'node_build_unreviewed', 'other']) {
      const result = handoffRefusal(key, { status: 'approved', state: { protocol } });
      assert.ok(result.message.startsWith(order) && result.message.length <= 240);
      assert.doesNotMatch(result.message, /nothing was (signed|sent|paid)/i);
    }
  }
  assert.equal(view('agreement_pending', { signatures: { agreement: 'test' } }).message,
    'The Agreement signature is saved. Order submission is unconfirmed. Do not sign again. No payment was offered in this attempt. Check the saved payment status before continuing.');
});
