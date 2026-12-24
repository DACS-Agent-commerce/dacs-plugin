// While the purchase path is held, the check after a restart still reads a payment that is out and saves what the client verified.
// It starts no delivery, and every purchase action stays refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { paidPurchase } from './helpers/paid-readback-world.mjs';

test('while the path is held, a restart saves the verified payment and ends its restart hold, and starts no delivery', async (t) => {
  const p = await paidPurchase(t), sessions = p.w.captured.protocols.length;
  assert.equal(await p.restart(), 'verified');
  const { status, verified, lane, blocked } = await p.state(), { purchases, ops } = p.services(), args = { accountId: p.accountId, operationId: p.operationId };
  assert.deepEqual({ status, verified, lane, blocked }, { status: 'settled_verified', verified: true, lane: 'broadcast-accepted', blocked: false });
  assert.equal((await purchases.status(p.accountId, p.operationId)).recoveryHeld, false);
  assert.equal(ops.history(p.operationId).some(({ type }) => type === 'restart_delivery_started'), false, 'a later start with the path open still has its one delivery');
  assert.deepEqual([p.deliveries, p.node.sent, p.w.captured.walletRequests, p.w.captured.protocols.length], [[], [], [], sessions]);
  await assert.rejects(purchases.completionRequest(args), { code: 'purchase_path_held' });
  await assert.rejects(purchases.protocolRecheck(args), { code: 'purchase_path_held' });
});
