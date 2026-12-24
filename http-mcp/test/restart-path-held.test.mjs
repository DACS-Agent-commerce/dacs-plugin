// After a restart on the shipped server, whose purchase path is held: a hash reported late for a payment that may be out is
// saved once as unproven, and the texts of a purchase from an earlier version name no step that the hold refuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LISTING, SELLER, admittedSessionWorld } from './helpers/admitted-session.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { toolRaw } from './helpers/flows.mjs';
import { paidPurchase } from './helpers/paid-readback-world.mjs';
import { postJson } from './helpers/switch-on-world.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';

const SERVED = { intentApproval: 'on', portalAutoAdvance: 'off' };

test('a hash reported after a restart while purchases are held is saved once as unproven, and the purchase stays as it was', async (t) => {
  assert.equal(purchasePathHeld(), true);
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

test('while purchases are held, the chat and the page do not point the buyer of a purchase from an earlier version to a No', async (t) => {
  const world = await admittedSessionWorld(t, { settings: SERVED }), { h } = world, buyer = await world.linkBuyer();
  const { operation: { id: operationId }, approvalUrl } = await h.app.services.purchases.prepare(world.prepareArgs(buyer, 'earlier-purchase'));
  const token = new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
  h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(operationId);
  await world.restart();
  const rows = databaseRows(h.app.db);

  const { structuredContent: status } = await toolRaw(h, buyer.user, 'get_purchase_status', { operationId });
  const again = await toolRaw(h, buyer.user, 'prepare_purchase', { listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, idempotencyKey: 'earlier-purchase', protocol: 'dacs-sr2-wallet-agreement' });
  const { body: view } = await postJson(h, `/portal/api/purchase/${operationId}/view`, { token });
  const refused = await postJson(h, `/portal/api/purchase/${operationId}/decline`, { token, page: 'start' });
  assert.deepEqual([refused.status, refused.body.error], [409, 'purchase_path_held'], 'the No is refused');
  const told = 'This purchase was started with an earlier version of this server. It is held. It cannot go on, and it cannot be cancelled from the chat. The server does not know whether something was signed or paid for it. Do not pay again.';
  assert.deepEqual([status.protocol.next, view.evidence.protocol.next], [told, told]);
  for (const answer of [status, again, view]) assert.doesNotMatch(JSON.stringify(answer), /with No on its page/);
  assert.equal(databaseRows(h.app.db), rows);
});
