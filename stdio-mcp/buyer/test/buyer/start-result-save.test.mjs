// The recorded order and its payment terms in the two local stores.
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertReadOnly, reopenAfterWrite } from './result-save-child.mjs';

const held = 'The order was recorded. The seller was not paid. After the deadline, a request for the same Listing can end this purchase. The reserved amount still counts toward the daily limit of the day it is counted for.';

test('Start keeps an unverified order held and finishes a matching saved copy after restart', async t => {
  const { world, id, before } = await reopenAfterWrite(t, 'start');
  const operation = world.readers.operation(id), { agreement, sellerReceipt } = operation.state.protocol;
  assert.ok(sellerReceipt);
  assert.equal(agreement.anchorReceipt.transactionRef.value, world.node.included[0].signed.hash);
  assert.deepEqual([before.entry.agreementAnchor, before.entry.payment, before.record, before.approval1.closed, before.approval2],
    ['done', 'approved', null, false, null]);

  const resume = () => world.buyer.resume({ purchaseId: id });
  world.node.onCall = () => { throw new Error('no node answer'); };
  const unknown = await resume();
  assert.equal(unknown.outcome.class, 'unknown');
  assert.deepEqual(await world.saved(id), before);
  assertReadOnly(world, 1);

  // The other durable boundary is a committed copy with the first approval still open.
  await world.journal.withLock(owner => world.savedPurchases.savePurchase(id, before.entry, { owner }));
  const view = await resume(), after = await world.saved(id);
  assertReadOnly(world, 1);
  assert.deepEqual([view.purchaseId, view.status, view.next, world.effects().sellerRequests], [id, 'awaiting_approval', 'none', 0]);
  assert.deepEqual([after.entry, after.approval2, after.debits], [before.entry, null, before.debits]);
  assert.deepEqual([after.record, after.approval1.closed], [before.entry, true], view.outcome.code);
  assert.equal(view.outcome.code, 'purchase_reconciliation_incomplete');
  assert.equal(view.message, held);

  assert.deepEqual(await resume(), view);
  const again = await world.saved(id);
  assert.deepEqual([again.record, again.debits, world.count('savedPurchases.savePurchase')], [before.entry, before.debits, 1]);
  assert.deepEqual(again, after);
  assert.deepEqual([world.count('guard.closeBinding'), world.count('lane.reserveForPurchase')], [1, 0]);
  assertReadOnly(world, 1);
});
