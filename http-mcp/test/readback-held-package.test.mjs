// When the whole client package is held, no buyer session opens and the client only offers passive diagnostics.
// Open payments report an unknown outcome and instruct not to pay again on both the purchase page and the chat,
// and every active action is refused with profile_not_admitted without changing saved rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const { setAdmission } = await import('./helpers/purchase-admission-double.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { paymentOutcomeUnknownText } = await import('../src/sdk/purchase-refusals.mjs');
const { recordSignedPayment } = await import('./fixtures/payment-record.mjs');

async function postJson(origin, path, body) {
  const res = await fetch(`${origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('with the whole client package held, open payment status says outcome unknown and do not pay again on page and chat, and active actions refuse profile_not_admitted', async (t) => {
  const p = await paidPurchase(t);
  const { db, services } = p.w.h.app;
  const { accountId, operationId, wallet } = p;
  const token = services.ops.handoffTokenFor(operationId);
  const expectedText = paymentOutcomeUnknownText(operationId);

  // Record the signed pay grant and its handout so the lane state is 'signed' (not 'unknown') for this broadcast_reported purchase.
  recordSignedPayment(p.w.h.app, p);
  assert.equal(services.switchOn.signedLane({ operationId, kind: 'pay' }), 'signed');

  // Hold the whole client package directly against the live purchase and its open payment.
  setAdmission('held');
  const rowsBefore = databaseRows(db);
  const askedBefore = p.node.asked.length;
  const sentBefore = p.node.sent.length;

  // Page view says outcome unknown and do not pay again.
  const viewRes = await postJson(p.w.h.origin, `/portal/api/purchase/${operationId}/view`, { token });
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.body.status, 'broadcast_reported');
  assert.equal(viewRes.body.evidence.outcomeUnknown, true);
  assert.equal(viewRes.body.evidence.next, expectedText);
  assert.match(viewRes.body.evidence.next, /not known/i);
  assert.match(viewRes.body.evidence.next, /Do not start or pay it a second time/i);

  // Chat status and verify_deal say outcome unknown and do not pay again.
  const chatStatus = await toolRaw(p.w.h, p.buyer.user, 'get_purchase_status', { operationId });
  assert.equal(chatStatus.structuredContent.status, 'broadcast_reported');
  assert.equal(chatStatus.structuredContent.next, expectedText);

  const chatVerify = await toolRaw(p.w.h, p.buyer.user, 'verify_deal', { operationId });
  assert.equal(chatVerify.structuredContent.status, 'broadcast_reported');
  assert.equal(chatVerify.structuredContent.next, expectedText);
  assert.equal(chatVerify.structuredContent.verification.outcome, 'readback_only');

  // Every action that prepares, approves, hands out, cancels, reports or rechecks is refused with profile_not_admitted.
  const args = { accountId, operationId, token, address: wallet };
  await assert.rejects(services.purchases.prepare(p.w.prepareArgs(p.buyer)), { code: 'profile_not_admitted' });
  for (const action of ['issueApprovalChallenge', 'approve', 'prepareHandoff', 'reportWalletResult', 'cancel', 'protocolRecheck']) {
    await assert.rejects(services.purchases[action](args), { code: 'profile_not_admitted' }, action);
  }

  // No row changed and nothing was sent to the node.
  assert.equal(databaseRows(db), rowsBefore);
  assert.equal(p.node.asked.length, askedBefore);
  assert.equal(p.node.sent.length, sentBefore);
  assert.deepEqual(p.deliveries, []);
});
