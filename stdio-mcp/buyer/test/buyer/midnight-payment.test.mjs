// A day that changes after the payment was signed and before it was sent, through the real purchase factory. The bytes are not sent, not in that process
// and not after a restart. Both purchase switches are open in this file.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

process.env.NODE_ENV = 'test';
const { dayChangeTests, READ, SAVED, SIGNED } = await import('../helpers/day-change.mjs');
const { journalOf } = await import('../helpers/purchase-rows.mjs');

/** Match the saved order to the one broadcast and its full charge on the reservation day. */
function checkOrder(w, purchaseId, before, day) {
  const [order, payment] = before;
  assert.deepEqual(before.map(row => [row.purchaseId, row.stage, row.day, row.released, row.settlements]),
    [[purchaseId, 'anchor', day, false, []], [purchaseId, 'payment', day, false, []]]);
  for (const row of before) assert.deepEqual(row.remaining, row.parts);

  const { entries, reservations, settlementIntents } = journalOf(w), { blocks } = w.saved();
  assert.equal(blocks.length, 1);
  const { signed: tx } = blocks[0];
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try {
    const { state } = db.prepare('SELECT state FROM operations WHERE id = ?').get(purchaseId);
    const { anchorWrite, agreement: { anchorReceipt: receipt } } = JSON.parse(state).protocol;
    assert.match(anchorWrite.reservedWriteId, /\S/);
    assert.deepEqual(reservations.filter(row => row.key === order.key).map(row => row.binding),
      [{ operationId: purchaseId, reservedWriteId: anchorWrite.reservedWriteId }]);
    assert.match(tx.hash, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(tx.content.nonce));
    assert.deepEqual([receipt.state, receipt.transactionRef.value, receipt.nonce], ['finalized', tx.hash, String(tx.content.nonce)]);
  } finally { db.close(); }

  assert.equal(entries[purchaseId].agreementAnchor, 'done');
  assert.equal(settlementIntents.length, 1);
  const [intent] = settlementIntents, id = `${purchaseId}:anchor:${intent.historySeq}:executed`;
  assert.deepEqual([intent.purchaseId, intent.stage, intent.key, intent.settlementId, intent.state, intent.release],
    [purchaseId, 'anchor', order.key, id, 'done', true]);
  assert.deepEqual(intent.retained, Object.fromEntries(Object.entries(order.parts).map(([name, amount]) => [name, String(amount)])));
  const revision = order.revision + 1, event = { id, revision, prior: order.parts, retained: order.parts, released: true };
  assert.deepEqual(w.reserved(), [{ ...order, revision, released: true, settlements: [event] }, payment]);
  const { days } = JSON.parse(readFileSync(`${w.keystorePath}.purchase-budget/spend-ledger.json`, 'utf8'));
  const total = before.flatMap(row => Object.values(row.parts)).reduce((sum, amount) => sum + amount, 0n);
  assert.deepEqual(days, { [day]: String(total) });
}

dayChangeTests('the payment', { page: 4, number: 2, kind: 'native',
  stage: 'payment', checkOrder,
  ends: { [SIGNED]: ['payment_uncertain', [4, 12, 2, 1, 1]], [READ]: ['broadcast_reported', [4, 13, 2, 2, 1]], [SAVED]: ['broadcast_reported', [4, 13, 2, 2, 1]] } });
