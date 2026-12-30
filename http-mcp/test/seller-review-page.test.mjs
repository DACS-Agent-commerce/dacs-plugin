import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

test('auto-advance only reads seller review while a plain buyer check still reports on an expired link', async t => {
  const realNow = Date.now, reports = [];
  let elapsed = 0;
  t.mock.method(Date, 'now', () => realNow() + elapsed);
  const p = await paidPurchase(t, { settings: { intentApproval: 'off', portalAutoAdvance: 'on' },
    async delivery(operation) {
      reports.push([operation.id, p.services().coordinates.get(operation.id).reportedTxHash]);
      const { state } = p.services().ops.get(operation.accountId, operation.id);
      const protocol = { ...state.protocol, stage: 'native-payment-evidence-held', delivery: null,
        attempts: [{ step: 'native-evidence', outcome: 'held', retryLateReport: 'seller-review' }] };
      p.w.h.app.db.prepare('UPDATE operations SET state = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify({ ...state, protocol }), new Date(Date.now()).toISOString(), operation.id);
    } });
  const { operationId: id, accountId } = p, { ops, coordinates } = p.services();
  const token = ops.handoffTokenFor(id), request = [id, p.signed.hash];
  const post = (route, args) => postJson(p.w.h, `/portal/api/purchase/${id}/${route}`, { token, ...args });
  await p.verify();
  const payment = coordinates.get(id);
  assert.deepEqual(reports, [request]);
  const live = await post('auto/recheck');
  assert.equal(live.status, 200);
  assert.match(live.body.evidence.next, /The seller has to check this payment\. Do not pay again\./);
  assert.deepEqual(reports, [request]);

  elapsed += 8 * 24 * 3_600_000;
  const expired = await post('auto/recheck');
  assert.deepEqual([expired.status, expired.body.linkReadbackOnly], [200, true]);
  assert.equal((await post('protocol/recheck', { resume: true })).status, 404);
  assert.deepEqual(reports, [request]);
  const check = await post('protocol/recheck');
  assert.deepEqual([check.status, check.body.status], [200, 'settled_verified']);
  assert.deepEqual(reports, [request, request]);
  const timer = p.services().switchOn.routeInputs.portal.restartCheck;
  elapsed += 3_600_000;
  await timer.retryPaid(new AbortController().signal, 20);
  await timer.drain();
  assert.equal((await post('auto/recheck')).status, 200);
  assert.deepEqual(reports, [request, request]);
  assert.equal(ops.get(accountId, id).status, 'settled_verified');
  assert.equal(ops.history(id).filter(e => e.type === 'settled_verified').length, 1);
  assert.deepEqual([payment.handoffs, payment.reportedTxHash], [1, p.signed.hash]);
  assert.deepEqual(coordinates.get(id), payment);
  assert.deepEqual([p.node.sent, p.w.captured.walletRequests], [[], []]);
});
