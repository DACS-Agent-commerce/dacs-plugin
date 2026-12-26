// The codes of the client's own checks of what a seller sent stay in the outcome. The same words from a seller do not.
import assert from 'node:assert/strict';
import test from 'node:test';

const { SellerRefusedError } = await import('@kynesyslabs/dacs-client');
const { WireError } = await import('@kynesyslabs/dacs/wire');
const { outcomeOf } = await import('../../src/outcomes.mjs');

const HOSTILE = 'seller-provided-text https://seller.invalid/pay';
const CHECKS = ['commitment_unverified', 'agreement_unverified', 'discovery_status_invalid', 'discovery_content_type_invalid', 'discovery_signature_invalid', 'discovery_expired', 'peer_signature_invalid'];
const EARLIER = [{ possibleDispatch: false, retainedWork: false }, { possibleDispatch: true, retainedWork: true }];

test('the code of an own check stays in the outcome, and the outcome claims nothing about what reached the seller', () => {
  for (const code of CHECKS) for (const status of [401, 409, 500, 503]) for (const earlierAttempts of EARLIER)
    assert.deepEqual(outcomeOf(new WireError(code, status), { earlierAttempts }), { class: 'unknown', code, retry: 'resume', transportInvoked: null }, `${code} ${status}`);
});

test('a code that a seller made up never stays in the outcome, also when it is spelled like an own one', () => {
  for (const code of [...CHECKS, 'seller_made_this_up', 'writes_stopped', 'purchase_held_unmatched']) for (const earlierAttempts of EARLIER) for (const [name, given] of [
    ['a refusal', new SellerRefusedError(code, HOSTILE, 409)],
    ['a failed first request', new SellerRefusedError(code, HOSTILE, 503, 'failed-bootstrap')],
    ['a status and a code', { status: 503, code }],
    ['a status in the details', { details: { status: 503 }, code }],
    ['the name of the own error', Object.assign(new Error(HOSTILE), { name: 'WireError', status: 503, code })],
    ['the own error with an answer class', Object.assign(new WireError(code, 503), { answerClass: 'definite' })],
    ['the own error with an unknown answer class', Object.assign(new WireError(code, 503), { answerClass: 'settled' })],
  ]) {
    const outcome = outcomeOf(given, { earlierAttempts });
    assert.equal(outcome.code, 'buyer_operation_refused', `${name}: ${code}`);
    assert.ok(!JSON.stringify(outcome).includes(code) && !JSON.stringify(outcome).includes('seller.invalid'), `${name}: ${code}`);
  }
});
