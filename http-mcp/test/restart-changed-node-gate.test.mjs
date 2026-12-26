import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidPurchase, paymentNode, until } = await import('./helpers/paid-readback-world.mjs');
const { keepRelayCopy, movableNode, recheckClick } = await import('./helpers/node-change-world.mjs');
const { recoveryRow } = await import('./helpers/switch-on-world.mjs');
const { createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');

async function purchaseAtNewNode(t, client) {
  const node = paymentNode();
  const moved = movableNode(node, { intentApproval: 'on', portalAutoAdvance: 'off' });
  const p = await paidPurchase(t, { node, client, retained: false, configure: moved.configure, fetchImpl: moved.fetchImpl });
  keepRelayCopy(p);
  moved.move();
  return p;
}

test('linking the same wallet again after startup keeps the paid purchase at the new node on hold', async (t) => {
  const p = await purchaseAtNewNode(t), { h } = p.w;
  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.length === 1);
  const saved = recoveryRow(h, p.operationId);
  const allowed = () => h.app.services.switchOn.mayRecheckBindingChanged(p);
  assert.equal(allowed(), true);
  assert.equal(h.app.db.prepare("UPDATE wallets SET link_challenge_id = 'next' WHERE address = ?").run(p.wallet).changes, 1);
  const click = await recheckClick(h, p.operationId);
  assert.deepEqual([click.status, click.body.error], [409, 'recovery_held']);
  assert.equal(allowed(), false);
  assert.deepEqual(recoveryRow(h, p.operationId), saved);
  assert.deepEqual([p.deliveries, p.node.sent, p.w.captured.walletRequests], [[p.operationId], [], []]);
});

function beginRecovery({ w: { h }, operationId }) {
  const rows = createRecoveryRows({ db: h.app.db, now: Date.now });
  rows.advance(operationId, 'recovering', rows.get(operationId).revision);
  return recoveryRow(h, operationId);
}

test('a saved verified payment permits a delivery check while its row is recovering at a changed node', async (t) => {
  const p = await purchaseAtNewNode(t), { h } = p.w;
  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.length === 1);
  const proof = p.services().coordinates.get(p.operationId).verifiedAt;
  assert.ok(proof);
  const saved = beginRecovery(p);
  const read = await p.restart();
  const click = await recheckClick(h, p.operationId);
  assert.deepEqual([read, click.status, click.body.status], ['verified', 200, 'settled_verified']);
  assert.deepEqual(p.deliveries, [p.operationId, p.operationId]);
  assert.equal(p.services().ops.history(p.operationId).filter(entry => entry.type === 'restart_delivery_started').length, 1);
  assert.equal(p.services().coordinates.get(p.operationId).verifiedAt, proof);
  assert.deepEqual(recoveryRow(h, p.operationId), saved);
  assert.equal(p.services().purchases.status(p.accountId, p.operationId).recoveryHeld, true);
  assert.deepEqual([p.node.sent, p.w.captured.walletRequests], [[], []]);
});

test('a recovering row needs the saved payment proof even when the reader reports verification', async (t) => {
  const p = await purchaseAtNewNode(t, { verifyDeal: async () => ({ verification: { outcome: 'verified' } }) });
  const saved = beginRecovery(p), { h } = p.w;
  assert.equal(await p.restart(), 'hold_changed');
  const services = p.services();
  assert.equal(services.purchases.status(p.accountId, p.operationId).recoveryHeld, true);
  assert.equal((await p.state()).verified, false);
  assert.equal(services.switchOn.mayRecheckBindingChanged(p), false);
  h.app.db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(p.operationId);
  assert.equal(services.switchOn.mayRecheckBindingChanged(p), false);
  assert.equal(services.ops.history(p.operationId).some(entry => entry.type === 'restart_delivery_started'), false);
  assert.deepEqual(recoveryRow(h, p.operationId), saved);
  assert.deepEqual([p.deliveries, p.node.sent, p.w.captured.walletRequests], [[], [], []]);
});
