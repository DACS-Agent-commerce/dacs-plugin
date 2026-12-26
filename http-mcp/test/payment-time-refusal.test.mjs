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
    message: `Too little time is left for this payment. Nothing was paid. ${advice}`,
  });
  assert.ok(Object.isFrozen(refusal));
  const repeated = handoffRefusal('payment_terms_cancelled');
  assert.deepEqual(repeated, {
    code: 'payment_terms_cancelled', approvalValid: false, retryRead: false,
    message: 'This payment would repeat a cancelled purchase\'s payment terms, so it was not offered for signing and nothing was sent. Cancel this purchase in ChatGPT and prepare it again.',
  });
  assert.ok(Object.isFrozen(repeated));
});
