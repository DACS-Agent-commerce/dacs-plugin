// The codes of the client's own checks of what a seller sent stay in the outcome. The same words from a seller do not.
import assert from 'node:assert/strict';
import test from 'node:test';

const { OperationError, SellerRefusedError } = await import('@kynesyslabs/dacs-client');
const { WireError } = await import('@kynesyslabs/dacs/wire');
const { isOwnCheck, outcomeOf } = await import('../../src/outcomes.mjs');

const HOSTILE = 'seller-provided-text https://seller.invalid/pay';
const ORDER = ['commitment_unverified', 'agreement_unverified'];
const WIRE = ['discovery_status_invalid', 'discovery_content_type_invalid', 'discovery_json_rejected', 'discovery_invalid',
  'discovery_signer_wrong', 'discovery_signature_invalid', 'discovery_endpoint_mismatch', 'discovery_listing_missing',
  'discovery_capabilities_unsupported', 'discovery_expired', 'peer_signature_invalid'];
const CHECKS = [...ORDER, ...WIRE];
const EARLIER = [{ possibleDispatch: false, retainedWork: false }, { possibleDispatch: true, retainedWork: true }];

test('the code of an own check stays in the outcome, and the outcome claims nothing about what reached the seller', () => {
  for (const code of WIRE) for (const status of [401, 409, 500, 503]) for (const earlierAttempts of EARLIER) {
    assert.equal(isOwnCheck(new WireError(code, status)), true);
    assert.deepEqual(outcomeOf(new WireError(code, status), { earlierAttempts }), { class: 'unknown', code, retry: 'resume', transportInvoked: null }, `${code} ${status}`);
  }
  for (const code of ORDER) for (const earlierAttempts of EARLIER) {
    const error = new OperationError(code, code);
    assert.equal(isOwnCheck(error), false);
    assert.deepEqual(outcomeOf(error, { earlierAttempts }), earlierAttempts.possibleDispatch
      ? { class: 'unknown', code, retry: 'resume', transportInvoked: null }
      : { class: 'refused', code, retry: 'none', transportInvoked: false });
  }
});

test('only the listed wire checks carry their code through a wire error', () => {
  for (const code of [...ORDER, 'seller_made_this_up', 'approval_declined', 'approval_expired', 'keystore_unlock_failed',
    'writes_stopped', 'stop_check_failed', 'seller_delegation_expired', 'session_gone_reapprove', 'peer_response_mismatch', 'peer_signer_wrong']) {
    for (const status of [401, 409, 500, 503]) for (const earlierAttempts of EARLIER) {
      const error = new WireError(code, status);
      assert.equal(isOwnCheck(error), false, code);
      assert.deepEqual(outcomeOf(error, { earlierAttempts }), { class: 'unknown', code: 'buyer_operation_refused', retry: 'resume', transportInvoked: null }, code);
    }
  }
});

test('an unreadable wire error is not a local check', () => {
  const unreadable = () => { throw new Error(HOSTILE); };
  for (const field of ['answerClass', 'code']) {
    const error = Object.defineProperty(new WireError(WIRE[0], 503), field, { get: unreadable });
    assert.equal(isOwnCheck(error), false, field);
    assert.equal(outcomeOf(error).code, 'buyer_operation_refused');
  }
  assert.equal(isOwnCheck(new Proxy({}, { getPrototypeOf: unreadable })), false);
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
    assert.equal(isOwnCheck(given), false);
    const outcome = outcomeOf(given, { earlierAttempts });
    assert.equal(outcome.code, 'buyer_operation_refused', `${name}: ${code}`);
    assert.ok(!JSON.stringify(outcome).includes(code) && !JSON.stringify(outcome).includes('seller.invalid'), `${name}: ${code}`);
  }
});
