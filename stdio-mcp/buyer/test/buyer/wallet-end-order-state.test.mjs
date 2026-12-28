import assert from 'node:assert/strict';
import test from 'node:test';
import { recordedOrder } from './recorded-order.mjs';

test('wallet closure checks the executed order day, history and exact retained parts before closing approval', async t => {
  const { world, id, resume } = await recordedOrder(t);
  const { journal, readers } = world, before = world.effects(), { debits } = await world.saved(id);
  const length = readers.history(id).length;
  const results = {};
  await journal.withLock(async owner => {
    for (const change of ['saved', 'earlier payment', 'later sequence', 'extra field', 'partial amounts']) {
      const view = structuredClone(journal.liveView()), rows = structuredClone(debits);
      const anchor = rows.find(row => row.stage === 'anchor'), payment = rows.find(row => row.stage === 'payment');
      const [event] = anchor.settlements, intent = view.settlementIntents.find(row => row.key === anchor.key);
      if (change === 'earlier payment') payment.day = new Date(Date.parse(anchor.day) - 86_400_000).toISOString().slice(0, 10);
      if (change === 'later sequence') {
        intent.historySeq = length + 1;
        event.id = intent.settlementId = `${id}:anchor:${intent.historySeq}:executed`;
      }
      if (change === 'extra field') intent.retained.extra = '0';
      if (change === 'partial amounts') {
        const amount = anchor.parts.networkFeeOs - 1n;
        anchor.remaining.networkFeeOs = event.retained.networkFeeOs = amount;
        intent.retained.networkFeeOs = String(amount);
      }
      const scope = { owner, id, journal: { ...journal, liveView: () => view }, ledger: { keyedAll: () => rows } };
      const guard = { closeBinding() { throw new Error('approval reached'); } };
      await assert.rejects(readers.walletEnding.end(scope, guard), error => {
        results[change] = error.message;
        return true;
      });
    }
  });
  assert.deepEqual(results, {
    saved: 'approval reached',
    'earlier payment': 'wallet_close_unproven',
    'later sequence': 'wallet_close_unproven',
    'extra field': 'wallet_close_unproven',
    'partial amounts': 'wallet_close_unproven',
  });
  assert.deepEqual((await world.saved(id)).debits, debits);
  assert.deepEqual((await world.saved(id)).held, ['payment']);
  assert.deepEqual(world.effects(), before);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal((await resume(world)).status, 'order_recorded_never_paid');
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual(world.effects(), before);
});
