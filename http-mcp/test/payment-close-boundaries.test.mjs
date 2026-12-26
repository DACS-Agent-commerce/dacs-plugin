import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { pageWallet } = await import('./helpers/page-wallet.mjs');
const { Demos } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');
const { openInstalledPurchases } = await import('./helpers/installed-purchases.mjs');

test('a cancel during payment signing keeps the lease and the wallet held', async t => {
  const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), p = await pageWallet(w);
  const grant = () => w.h.app.db.prepare("SELECT lane_stage, lease_hash, expires_at FROM signed_relay_grants WHERE kind='pay' AND operation_id=?").get(order.id);
  const sign = Demos.prototype.sign, during = [];
  assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], [1, 1]);
  t.mock.method(Demos.prototype, 'sign', async function (...args) {
    const before = grant(), answer = await w.cancelTool(order);
    during.push({ before, answer, after: grant(), calls: p.nodeCalls() });
    return sign.apply(this, args);
  });
  const result = await p.pay(order);
  assert.equal(during.length, 1, JSON.stringify([result.error, p.requests()]));
  const [{ before, answer, after, calls }] = during;
  assert.equal(before.lane_stage, 'signed');
  assert.match(before.lease_hash, /^[a-f0-9]{64}$/);
  assert.ok(before.expires_at > 0);
  assert.deepEqual(after, before);
  assert.equal(answer.cancelled, false, JSON.stringify(answer));
  assert.deepEqual(calls, { confirmTx: 0, broadcastTx: 0 });
  assert.equal(p.signatures(), 1);
  assert.deepEqual(w.events(order, 'cancelled'), []);
  await assert.rejects(w.prepare('next'), error => error.code === 'unresolved_payment' && error.details.operationId === order.id);
  assert.deepEqual([result.success, result.error?.code, result.data?.state], [false, 'outcome_unknown', 'unknown']);
  assert.deepEqual(p.nodeCalls(), { confirmTx: 0, broadcastTx: 0 });
  assert.deepEqual(w.ledger(), []);
  assert.equal((await w.cancelTool(order)).cancelled, false);
  assert.deepEqual(grant(), before);
  assert.deepEqual([p.signatures(), p.nodeCalls()], [1, calls]);
  await assert.rejects(w.prepare('next'), error => error.code === 'unresolved_payment' && error.details.operationId === order.id);
});

test('a second purchase at the cancelled nonce and price receives no payment handoff', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { purchase, second, opened, clock } = await openInstalledPurchases(t);
  for (const order of [purchase, second]) {
    await order.submit();
    assert.equal(order.status(), 'awaiting_approval', JSON.stringify(opened.ops.history(order.id).slice(-3).map(({ type, data }) => [type, data.reason])));
  }
  assert.notEqual(purchase.id, second.id);
  const { payload } = await purchase.approve();
  assert.equal((await purchase.cancel()).cancelled, true);
  clock.at += 1000;
  const answer = await second.approve();
  assert.equal(answer.refused, 'payment_terms_cancelled');
  assert.equal(answer.payload, null);
  assert.equal(answer.relay, undefined);
  assert.equal(second.status(), 'approved');
  assert.deepEqual(second.history('handoff_refused'), [{ reason: 'payment_terms_cancelled', expectedNonce: payload.content.nonce }]);
  assert.equal(opened.db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind='pay' AND operation_id=?").get(second.id).n, 0);
  assert.equal(purchase.status(), 'cancelled');
});
