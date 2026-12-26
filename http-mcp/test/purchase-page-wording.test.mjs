import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { suspendedPurchaseText, withdrawnFetchedText, withdrawnUnfetchedText } from '../src/sdk/purchase-refusals.mjs';

test('the purchase page names the busy wallet and the uncertain payment separately', () => {
  const page = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
  assert.ok(page.includes('Your wallet was busy, so it was not asked to sign this payment.'));
  assert.ok(page.includes('Your wallet stopped with an error. This payment may have been sent. Do not pay again.'));
  assert.doesNotMatch(page, /was refused before it was sent/i);
});

test('the withdrawal text names the page action or cancellation in the chat', () => {
  assert.match(withdrawnUnfetchedText({ pathHeld: false, held: false }), /Say No on its page/);
  assert.match(withdrawnFetchedText({ recordMayCome: true }), /cancel the purchase in the chat/);
  assert.doesNotMatch(withdrawnFetchedText({ recordMayCome: false }), /cancel the purchase/);
});

test('a paused purchase mentions writes resuming only during a stop', () => {
  const saved = { requestFetched: false, paymentHandedOut: false };
  assert.match(suspendedPurchaseText({ ...saved, stopped: true }), /When writes resume, check the purchase page again\.$/);
  assert.doesNotMatch(suspendedPurchaseText({ ...saved, stopped: false }), /When writes resume/);
  assert.doesNotMatch(suspendedPurchaseText({ ...saved, held: true, stopped: true }), /When writes resume/);
});
