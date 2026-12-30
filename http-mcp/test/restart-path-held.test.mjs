// After a restart a hash reported late for a payment that may be out is saved once as unproven.
import test from 'node:test';
import assert from 'node:assert/strict';
import { paidPurchase } from './helpers/paid-readback-world.mjs';
import { postJson } from './helpers/switch-on-world.mjs';

const SERVED = { intentApproval: 'on', portalAutoAdvance: 'off' };

test('a hash reported after a restart is saved once as unproven, and the purchase stays as it was', async (t) => {
  const p = await paidPurchase(t, { reported: false, settings: SERVED });
  p.node.status = { state: 'not_found' };
  p.node.tx = null;
  assert.notEqual(await p.restart(), 'verified');
  const token = p.services().ops.handoffTokenFor(p.operationId), purchase = () => p.services().ops.get(p.accountId, p.operationId), before = purchase();
  for (let report = 0; report < 2; report += 1) {
    const { status, body } = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/report`, { token, txHash: p.signed.hash });
    assert.deepEqual([status, body.status, body.verification, body.walletReports?.map(({ seq, txHash }) => [seq, txHash])], [200, 'payment_handoff', null, [[1, p.signed.hash]]]);
  }
  assert.deepEqual(p.w.h.app.db.prepare('SELECT seq, tx_hash FROM purchase_wallet_reports WHERE operation_id = ?').all(p.operationId).map((row) => ({ ...row })), [{ seq: 1, tx_hash: p.signed.hash }]);
  assert.deepEqual([purchase(), p.services().coordinates.get(p.operationId).reportedTxHash, p.node.sent, p.deliveries], [before, null, [], []]);
});

