import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';

const { FEE_CHANGED_TEXT } = await import('../../src/outcomes.mjs');

test('a payment released today adds no reservation notice to the fee change answer', async t => {
  let pages = 0, shown;
  const world = await createPayWorld(t, {
    answer(page, w) {
      if (page.kind === 'payment') { pages++; w.node.height++; w.node.networkFee++; }
      return 'approve';
    },
    ports({ ledger }) {
      // Isolate the payment in the adapter's read view. Reconciliation uses the full ledger.
      return { ledger: {
        checkPurchase: (...args) => ledger.checkPurchase(...args),
        keyedAll() {
          const rows = ledger.keyedAll();
          if (!rows.some(row => row.stage === 'payment' && row.released)) return rows;
          shown = rows.filter(row => row.stage === 'payment');
          return shown;
        },
      } };
    },
  });
  const view = await world.buyer.buy(world.requestOf());
  const day = new Date(world.clock.now()).toISOString().slice(0, 10);
  assert.deepEqual(shown.map(row => [row.purchaseId, row.day, row.released]), [[view.purchaseId, day, true]]);
  assert.deepEqual((await world.saved(view.purchaseId)).held, ['anchor']);
  assert.deepEqual([pages, world.node.broadcasts, world.rig.counts().signatures], [3, 1, 1]);
  assert.deepEqual([view.outcome.cause, view.message], ['paid_approval_stale', FEE_CHANGED_TEXT]);
});
