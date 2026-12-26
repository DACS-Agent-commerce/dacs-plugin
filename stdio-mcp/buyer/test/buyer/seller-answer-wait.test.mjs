// Checks the exported seller-answer wait and close-drain constants against the installed client's payment route timeout.
// End-to-end silent-seller wait and close tests run against the real factory and local servers in silent-seller.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PURCHASE_CLOSE_DRAIN_MS } from '../../src/composition-close.mjs';
import { PAYMENT_READS_MS, PAYMENT_SELLER_ANSWER_MS } from '../../src/runtime.mjs';

const sellerHttpPath = fileURLToPath(new URL('./dacs/seller-http.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const sellerHttpSource = readFileSync(sellerHttpPath, 'utf8');
const paymentPolicyMatch = /\[DACS_SELLER_HTTP_PATHS\.payments,\s*true,\s*false,\s*true,\s*(\d+)\]/.exec(sellerHttpSource);
assert.ok(paymentPolicyMatch, 'expected payments route timeout in installed dacs-client');
const CLIENT_PAYMENT_TIMEOUT_MS = Number(paymentPolicyMatch[1]);

test('seller answer limit exceeds client payment route timeout while staying under a minute and close drain', () => {
  assert.ok(PAYMENT_SELLER_ANSWER_MS > CLIENT_PAYMENT_TIMEOUT_MS, `${PAYMENT_SELLER_ANSWER_MS} must exceed ${CLIENT_PAYMENT_TIMEOUT_MS}`);
  assert.ok(PAYMENT_READS_MS + PAYMENT_SELLER_ANSWER_MS <= 58_000, 'combined payment wait must stay under a minute');
  assert.ok(PAYMENT_SELLER_ANSWER_MS < PURCHASE_CLOSE_DRAIN_MS, 'seller wait must be shorter than close drain');
});
