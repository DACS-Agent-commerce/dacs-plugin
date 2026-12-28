// Settlement of a sent transfer from its saved wallet history and the node's inclusion record.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertReadOnly, reopenAfterWrite } from './result-save-child.mjs';

test('Pay reads the issued transfer and settles it once after an interrupted result write', async t => {
  const { world, id, before } = await reopenAfterWrite(t, 'pay');
  const transfer = world.node.included.find(row => row.signed.content.type === 'native');
  assert.ok(transfer);
  const report = world.db.prepare('SELECT reported_tx_hash AS hash FROM write_coordinates WHERE operation_id = ?');
  assert.deepEqual([report.get(id).hash, before.active, before.entry.payment, before.slots['2:payment'].writeState], [null, id, 'issued', 'issued']);
  const checkWallet = () => world.payDriverPorts.gates.beforeNew();
  await assert.rejects(checkWallet(), error => error.code === 'purchase_wallet_blocked' && error.details.blockingPurchaseId === id && error.details.stage === 'payment');
  const view = await world.buyer.resume({ purchaseId: id }), after = await world.saved(id);
  assertReadOnly(world, 2);
  assert.deepEqual([world.count('reconciliation.recheckPayments'), world.count('service.protocolRecheck')], [1, 1]);
  assert.deepEqual([view.purchaseId, view.status, report.get(id).hash], [id, 'settled_verified', transfer.signed.hash]);
  assert.deepEqual([after.active, after.entry.payment, after.held], [id, 'done', ['anchor']]);
  await checkWallet();
  assert.equal(after.debits.find(row => row.stage === 'payment').settlements.length, 1);

  const again = await world.buyer.resume({ purchaseId: id });
  assert.deepEqual([again.status, (await world.saved(id)).debits], ['settled_verified', after.debits]);
  assertReadOnly(world, 2);
});
