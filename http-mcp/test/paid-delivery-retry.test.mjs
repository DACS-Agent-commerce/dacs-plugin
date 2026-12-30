// The app, client, payment proof and restart are real. The seller step models what the SDK saves
// for an unsigned 408, then a confirmed delivery. No page is opened to drive the next check.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');

for (const restart of [false, true]) test(`an unsigned 408 leaves a paid delivery due without a page${restart ? ', across a restart' : ''}`, async t => {
  const realNow = Date.now, reports = [];
  let elapsed = 0;
  t.mock.method(Date, 'now', () => realNow() + elapsed);
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' },
    delivery(operation) {
      const { db, services } = p.w.h.app, { id, accountId } = operation;
      const { state } = services.ops.get(accountId, id), slow = reports.length === 0;
      reports.push({ id, hash: services.coordinates.get(id).reportedTxHash });
      const protocol = slow ? { ...state.protocol, stage: 'payment-observed', delivery: null,
        attempts: [{ step: 'native-evidence', outcome: 'held', reason: 'the seller command answer does not match the saved command' }] }
        : { ...state.protocol, stage: 'delivered', delivery: { status: 'delivered' } };
      db.prepare('UPDATE operations SET state = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify({ ...state, protocol }), new Date(Date.now()).toISOString(), id);
    } });
  const stage = () => p.services().ops.get(p.accountId, p.operationId).state.protocol.stage;
  if (restart) {
    assert.equal(await p.restart(), 'verified');
    await until(() => stage() === 'payment-observed');
    assert.equal(await p.restart(), 'verified');
  } else assert.equal((await p.verify()).verification.outcome, 'verified');
  assert.equal(stage(), 'payment-observed');
  const sent = { id: p.operationId, hash: p.signed.hash };
  assert.deepEqual(reports, [sent], 'startup respects the gap');
  elapsed += 15_000;
  await until(() => stage() === 'delivered');
  elapsed += 600_000;
  await p.services().switchOn.routeInputs.portal.restartCheck.retryPaid(new AbortController().signal, 20);
  assert.deepEqual(reports, [sent, sent]);
  const { coordinates, ops } = p.services();
  assert.equal(coordinates.get(p.operationId).handoffs, 1);
  assert.equal(ops.history(p.operationId).filter(({ type }) => type === 'settled_verified').length, 1);
  assert.deepEqual([p.node.sent, p.w.captured.walletRequests], [[], []]);
});
