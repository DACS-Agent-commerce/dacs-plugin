import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, DAY } from '../helpers/pay-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { HEIGHT_REFUSED_OPEN_TEXT, HEIGHT_REFUSED_TEXT, KEPT, UNSIGNED_PAYMENT_TEXT } = await import('../../src/outcomes.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');

for (const [mode, status, message, nextDay, held] of [
  ['kept', 'cancelled', `${HEIGHT_REFUSED_TEXT} ${KEPT}`, false, ['anchor', 'payment']],
  ['payment-freed', 'cancelled', `${HEIGHT_REFUSED_TEXT} ${KEPT}`, false, ['anchor']],
  ['next-day', 'cancelled', HEIGHT_REFUSED_TEXT, true, ['anchor', 'payment']],
  ['unpaid-next-day', 'order_recorded_never_paid', UNSIGNED_PAYMENT_TEXT, true, ['anchor', 'payment']],
  ['mixed-kept', 'cancelled', `${UNSIGNED_PAYMENT_TEXT} ${KEPT}`, false, ['anchor', 'payment']],
  ['open', 'payment_handoff', `${HEIGHT_REFUSED_OPEN_TEXT} ${KEPT}`, false, ['anchor', 'payment']],
]) {
  test(`dacs_buy explains height refusals with the saved status and reservation (${mode})`, async t => {
    let pages = 0, requests = 0;
    const unpaid = mode === 'unpaid-next-day';
    const world = await createPayWorld(t, {
      answer(page) {
        if (page.kind === 'payment') pages++;
        return 'approve';
      },
    });
    if (unpaid) world.on('service.nativePaymentLane', () => { throw new OperationError('paid_approval_height', 'private wallet detail'); });
    world.on('wallet.request', (run, request) => {
      if (pages && request.method === 'sendTransaction') {
        requests++;
        if (mode === 'mixed-kept' && requests === 2) {
          world.node.networkFee++;
          return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
        }
        world.rawGuard.finalCheck({ phase: 'sign' });
        throw new OperationError('paid_approval_height', 'private wallet detail');
      }
      return run();
    });
    if (mode === 'kept' || mode === 'next-day' || mode === 'mixed-kept' || unpaid) world.on('reconciliation.run', () => {});
    if (nextDay) world.on('service.cancel', async run => {
      const result = await run();
      world.advance(DAY);
      return result;
    });
    if (mode === 'open') world.on('service.cancel', () => { throw new OperationError('cancel_lost', 'cancel_lost'); });
    const fail = async () => assert.fail('unexpected discovery call');
    const call = await connectTools(t, createBuyerServer({
      buyer: world.buyer, directoryClient: { search: fail }, getListing: fail, projectListing: fail,
    }));
    const result = await call('dacs_buy', world.requestOf()), view = result.structuredContent;
    {
      const current = world.newest();
      const id = current?.id;
      const counts = ['service.nativePaymentLane', 'guard.withdrawPreparedWrite', 'service.nativePaymentLaneRead', 'service.cancel', 'guard.claimPreparedWrite', 'reconciliation.run'].map(name => world.count(name));
      const held = world.ledger.keyedAll().filter(row => row.purchaseId === id && !row.released).map(row => row.stage);
      t.diagnostic('observed ' + JSON.stringify({ status: current?.status, counts, held, history: id && world.history(id).slice(-5), reply: [view?.status, view?.outcome?.class, view?.outcome?.code, view?.outcome?.cause, view?.outcome?.retry, view?.next, view?.message?.replaceAll(id, 'ID')] }));
    }
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), view);
    const op = world.newest(), saved = await world.saved(op.id);
    assert.deepEqual([pages, requests, world.count('service.cancel'), world.node.broadcasts, world.rig.counts().signatures], unpaid ? [1, 0, 1, 1, 1] : [3, 3, 1, 1, 1]);
    assert.deepEqual([world.count('service.nativePaymentLane'), world.count('guard.withdrawPreparedWrite')], [1, unpaid ? 1 : 3]);
    assert.equal(op.status, mode === 'open' ? 'payment_handoff' : 'cancelled');
    assert.deepEqual(saved.held, held);
    assert.deepEqual([view.purchaseId, view.status, view.outcome.cause, view.outcome.retry, view.next], [op.id, status, 'paid_approval_height', 'none', 'none']);
    if (mode !== 'open') assert.equal(view.outcome.code, status);
    assert.equal(view.message, message);
  });
}
