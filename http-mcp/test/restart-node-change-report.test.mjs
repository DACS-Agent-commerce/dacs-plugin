// The hash that the page's wallet reports for a purchase that is held because the server's node address was changed on the same chain.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidPurchase, paymentNode } = await import('./helpers/paid-readback-world.mjs');
const { movableNode } = await import('./helpers/node-change-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

const settings = { intentApproval: 'on', portalAutoAdvance: 'off' };

test('a reported hash is kept for a purchase whose node was changed on the same chain, with the checks of every report', async (t) => {
  const node = paymentNode(), moved = movableNode(node, settings);
  const p = await paidPurchase(t, { node, configure: moved.configure, fetchImpl: moved.fetchImpl, reported: false, retained: false }), { h } = p.w;
  moved.move();
  await p.restart();
  const token = h.app.services.ops.handoffTokenFor(p.operationId), hash = p.signed.hash;
  const report = (given) => postJson(h, `/portal/api/purchase/${p.operationId}/report`, { token, ...given });
  const kept = () => h.app.db.prepare('SELECT tx_hash FROM purchase_wallet_reports WHERE operation_id = ? ORDER BY seq').all(p.operationId).map((row) => row.tx_hash);

  const taken = await report({ txHash: hash });
  assert.deepEqual([taken.status, taken.body.status, taken.body.nodeChanged, kept()], [200, 'payment_handoff', true, [hash]], JSON.stringify(taken.body));
  assert.equal((await report({ txHash: hash })).status, 200);
  assert.deepEqual(kept(), [hash], 'the same report is kept once');
  assert.equal(h.app.services.coordinates.get(p.operationId).reportedTxHash, null, 'a kept report moves no payment');

  assert.notEqual((await report({ txHash: hash, token: 'TEST-another-token' })).status, 200);
  assert.notEqual((await report({ txHash: 'not a hash' })).status, 200);
  assert.deepEqual(kept(), [hash]);

  // Saved terms that name another chain are read back by nobody, so their report stays refused.
  const { terms } = h.app.db.prepare('SELECT terms FROM operations WHERE id = ?').get(p.operationId), named = JSON.parse(terms);
  h.app.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify({ ...named, domain: { ...named.domain, chainIdentity: 'e'.repeat(64) } }), p.operationId);
  const refused = await report({ txHash: 'ab'.repeat(32) });
  assert.deepEqual([refused.status, refused.body.error, kept()], [409, 'recovery_held', [hash]]);
});
