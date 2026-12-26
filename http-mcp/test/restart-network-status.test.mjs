import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentStatusText } from '../src/sdk/purchase-refusals.mjs';

test('an unproven network leaves open payments unknown and keeps the warning for a verified payment', () => {
  const reason = "The server's node did not prove its network, so nothing was checked. Do not pay again.";
  const outcome = 'chain_unproven';
  for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain']) {
    assert.equal(paymentStatusText({ status, outcome }), `Payment status: unknown. ${reason}`, status);
  }
  assert.equal(paymentStatusText({ status: 'settled_verified', outcome }), reason);
});
