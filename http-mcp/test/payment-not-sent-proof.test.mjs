import assert from 'node:assert/strict';
import test from 'node:test';
import { createPaymentNotSent } from '../src/sdk/payment-not-sent.mjs';

const purchase = { accountId: 'buyer', id: 'order' };
const handoff = { type: 'payment_handoff' };
const error = { type: 'wallet_error' };

function proof({ history = [handoff, error], grant = true, lane = 'unsigned', kept = false } = {}) {
  const calls = {};
  const check = createPaymentNotSent({
    db: { prepare: () => ({ get(id) { calls.report = id; return kept; } }) },
    statusOf(account, id) {
      calls.read = [account, id];
      return { operation: { status: 'payment_uncertain' }, protocol: { nativePayment: true }, coordinates: {}, history };
    },
    hasPaymentGrant(id) { calls.grant = id; return grant; },
    signedLane(request) { calls.lane = request; return lane; },
  });
  return { notSent: check(purchase), calls };
}

test('only a wallet error following the latest payment handoff supports the unsent message', () => {
  assert.equal(proof({ history: [handoff, error, handoff, error] }).notSent, true);
  assert.equal(proof({ history: [handoff, error, handoff] }).notSent, false);
  assert.equal(proof({ history: [error] }).notSent, false);
});

test('the unsent message requires a grant and an unsigned payment lane for this purchase', () => {
  const { notSent, calls } = proof();
  assert.equal(notSent, true);
  assert.equal(proof({ grant: false }).notSent, false, 'unsigned without a grant');
  assert.equal(proof({ lane: 'signed' }).notSent, false, 'admitted bind');
  assert.equal(proof({ lane: 'unknown' }).notSent, false, 'inconclusive lane');
  assert.equal(proof({ kept: true }).notSent, false, 'hash retained outside the client history');
  assert.deepEqual(calls, {
    read: [purchase.accountId, purchase.id],
    report: purchase.id,
    grant: purchase.id,
    lane: { operationId: purchase.id, kind: 'pay' },
  });
});
