// A purchase whose Agreement CREATE is on the chain goes on to its payment, whichever way the server is asked about the CREATE again.
// The purchase client is the installed one behind the mounted routes.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { ACTIONS, STATES, nextPurchase, runCell } = await import('./helpers/sign-repeat-matrix.mjs');

for (const state of ['awaiting approval', 'approved', 'handed out for payment', 'paid, nothing reported', 'paid and reported']) {
  for (const action of Object.keys(ACTIONS)) test(`${state}: ${action}`, async t => {
    const { w, before, answer, after, calls } = await runCell(t, state, action), recheck = action.endsWith('re-check');
    // The re-check finds a payment that the wallet did not report, and no action hands out another.
    const status = recheck && state === 'paid, nothing reported' ? 'broadcast_reported' : before.status;
    assert.deepEqual([answer.http, answer.error ?? answer.status], action === 'sign step' ? [409, 'intent_refused'] : [200, status]);
    assert.deepEqual(after, { ...before, status });
    assert.deepEqual([after.plan, after.requests, after.payouts], ['verified', 1, ['awaiting approval', 'approved'].includes(state) ? 0 : 1]);
    assert.deepEqual([calls.client, Boolean(answer.payload)], [recheck ? 1 : 0, false]);
    assert.equal(await nextPurchase(w), STATES[state].next);
  });
}
