// Real tool answers for three fee changes, three height refusals, and both mixtures through the server output filter.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { sellerData } = await import('../../src/seller-output.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');
const {
  FEE_CHANGED_OPEN_TEXT,
  FEE_CHANGED_TEXT,
  HEIGHT_REFUSED_OPEN_TEXT,
  HEIGHT_REFUSED_TEXT,
  KEPT,
  UNSIGNED_PAYMENT_TEXT,
} = await import('../../src/outcomes.mjs');

const SEQUENCES = [
  { name: 'three fee changes', seq: ['fee', 'fee', 'fee'], cause: 'paid_approval_stale', endedText: FEE_CHANGED_TEXT, openText: FEE_CHANGED_OPEN_TEXT },
  { name: 'three height refusals', seq: ['height', 'height', 'height'], cause: 'paid_approval_height', endedText: HEIGHT_REFUSED_TEXT, openText: HEIGHT_REFUSED_OPEN_TEXT },
  { name: 'one fee change then two height refusals', seq: ['fee', 'height', 'height'], cause: 'paid_approval_height', endedText: UNSIGNED_PAYMENT_TEXT, openText: UNSIGNED_PAYMENT_TEXT },
  { name: 'two height refusals then one fee change', seq: ['height', 'height', 'fee'], cause: 'paid_approval_stale', endedText: UNSIGNED_PAYMENT_TEXT, openText: UNSIGNED_PAYMENT_TEXT },
];

for (const { name, seq, cause, endedText, openText } of SEQUENCES) {
  for (const state of ['ended', 'open']) {
    for (const debit of ['kept', 'released']) {
      test(`dacs_buy keeps the matching refusal text through server filter (${name}, ${state}, ${debit})`, async t => {
        let pages = 0, sent = 0, releasedRow = null;
        const world = await createPayWorld(t, {
          answer(page) {
            if (page.kind === 'payment') pages++;
            return 'approve';
          },
          ports({ ledger }) {
            if (debit !== 'released') return {};
            // Isolate the payment row in the adapter read view once released (or report released rows when cancel stayed open).
            return {
              ledger: {
                checkPurchase: (...args) => ledger.checkPurchase(...args),
                keyedAll() {
                  const rows = ledger.keyedAll();
                  if (state === 'ended') {
                    if (!rows.some(row => row.stage === 'payment' && row.released)) return rows;
                    releasedRow = rows.filter(row => row.stage === 'payment');
                    return releasedRow;
                  }
                  if (sent < seq.length) return rows;
                  return rows.map(row => ({ ...row, released: true }));
                },
              },
            };
          },
        });
        world.on('wallet.request', (run, request) => {
          if (pages && request.method === 'sendTransaction' && sent < seq.length) {
            const kind = seq[sent++];
            if (kind === 'fee') {
              world.node.height++;
              world.node.networkFee++;
              return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
            }
            world.rawGuard.finalCheck({ phase: 'sign' });
            throw new OperationError('paid_approval_height', 'private wallet detail');
          }
          return run();
        });
        if (state === 'ended' && debit === 'kept') world.on('reconciliation.run', () => {});
        if (state === 'open') world.on('service.cancel', () => { throw new OperationError('cancel_lost', 'cancel_lost'); });

        const fail = async () => assert.fail('unexpected discovery call');
        const call = await connectTools(t, createBuyerServer({
          buyer: world.buyer, directoryClient: { search: fail }, getListing: fail, projectListing: fail,
        }));
        const result = await call('dacs_buy', world.requestOf());
        const view = result.structuredContent;
        const op = world.newest(), saved = await world.saved(op.id);
        assert.equal(result.isError, false);
        assert.deepEqual(JSON.parse(result.content[0].text), view);
        assert.equal(pages, 3);
        assert.equal(sent, 3);
        assert.equal(world.count('guard.claimPreparedWrite'), 4);
        assert.equal(world.count('guard.withdrawPreparedWrite'), 3);
        assert.equal(world.count('service.nativePaymentLane'), 1);
        assert.equal(world.node.broadcasts, 1);
        assert.equal(world.rig.counts().signatures, 1);

        const expectedBase = state === 'ended' ? endedText : openText;
        const expectedMessage = debit === 'kept' ? `${expectedBase} ${KEPT}` : expectedBase;
        assert.equal(view.purchaseId, op.id);
        assert.equal(view.status, state === 'ended' ? 'cancelled' : 'payment_handoff');
        assert.deepEqual(view.outcome.code, state === 'ended' ? 'cancelled' : sellerData('cancel_lost'));
        assert.equal(view.outcome.cause, cause);
        assert.equal(view.message, expectedMessage);
        assert.equal(saved.entry.payment, state === 'ended' ? 'failed' : 'approved');
        if (state === 'ended' && debit === 'released') {
          const day = new Date(world.clock.now()).toISOString().slice(0, 10);
          assert.deepEqual(releasedRow.map(row => [row.purchaseId, row.day, row.released]), [[op.id, day, true]]);
          assert.deepEqual(saved.held, ['anchor']);
        } else {
          assert.deepEqual(saved.held, ['anchor', 'payment']);
        }
      });
    }
  }
}
