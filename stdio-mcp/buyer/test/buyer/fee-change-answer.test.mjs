import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, DAY } from '../helpers/pay-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { FEE_CHANGED_OPEN_TEXT, FEE_CHANGED_TEXT, KEPT } = await import('../../src/outcomes.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');

for (const [route, status, message, nextDay, pending] of [
  ['page', 'order_recorded_never_paid', `${FEE_CHANGED_TEXT} ${KEPT}`],
  ['wallet', 'cancelled', `${FEE_CHANGED_TEXT} ${KEPT}`],
  ['wallet', 'cancelled', FEE_CHANGED_TEXT, true],
  ['wallet', 'cancelled', `${FEE_CHANGED_TEXT} ${KEPT}`, false, true],
  ['wallet', 'cancelled', FEE_CHANGED_TEXT, true, true],
  ['open', 'payment_handoff', `${FEE_CHANGED_OPEN_TEXT} ${KEPT}`],
]) {
  test(`dacs_buy explains three fee changes with the saved status and reservation on the ${route} route${pending ? ' with reconciliation pending' : ''}${nextDay ? ' after midnight UTC' : ''}`, async t => {
    let pages = 0;
    const change = w => { w.node.height++; w.node.networkFee++; };
    const world = await createPayWorld(t, {
      answer(page, w) {
        if (page.kind === 'payment' && (++pages > 1 || route !== 'wallet')) change(w);
        return 'approve';
      },
    });
    if (route === 'wallet') world.on('wallet.request', (run, request) => {
      if (pages && request.method === 'sendTransaction') change(world);
      return run();
    });
    if (pending) world.on('reconciliation.run', run => world.newest()?.status === 'cancelled' ? 'pending' : run());
    if (nextDay) world.on('service.cancel', async run => {
      const result = await run();
      world.advance(DAY);
      return result;
    });
    if (route === 'open') world.on('service.cancel', () => { throw new OperationError('cancel_lost', 'cancel_lost'); });
    const fail = async () => assert.fail('unexpected discovery call');
    const call = await connectTools(t, createBuyerServer({
      buyer: world.buyer, directoryClient: { search: fail }, getListing: fail, projectListing: fail,
    }), { timeout: 120_000 });
    const result = await call('dacs_buy', world.requestOf()), view = result.structuredContent;
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), view);
    const op = world.newest(), saved = await world.saved(op.id);
    assert.deepEqual([pages, world.count('service.cancel'), world.node.broadcasts, world.rig.counts().signatures], [3, 1, 1, 1]);
    assert.deepEqual([world.count('service.nativePaymentLane'), world.count('guard.withdrawPreparedWrite')], route === 'wallet' ? [1, 1] : [0, 0]);
    assert.equal(op.status, route === 'open' ? 'payment_handoff' : 'cancelled');
    if (route !== 'open') {
      const history = world.readers.history(op.id);
      const { payloadHash, nonceFence } = history.find(row => row.type === 'payment_handoff').data;
      assert.deepEqual(history.slice(-2).map(row => row.type), ['payment_close_checked', 'cancelled']);
      assert.deepEqual(history.at(-2).data, { payloadHash, nonceFence });
      assert.equal(history.at(-1).data.nonceFence, nonceFence);
    }
    if (route === 'wallet' && !pending) {
      assert.deepEqual(saved.held, ['anchor']);
      const payment = saved.debits.find(row => row.stage === 'payment');
      assert.deepEqual([payment.released, payment.settlements.map(event => event.released)], [true, [true]]);
    } else assert.deepEqual(saved.held, route === 'page' ? ['anchor'] : ['anchor', 'payment']);
    assert.deepEqual([view.purchaseId, view.status, view.outcome.cause, view.outcome.retry, view.next], [op.id, status, 'paid_approval_stale', 'none', 'none']);
    if (route !== 'open') assert.equal(view.outcome.code, status);
    assert.equal(view.message, message);
  });
}
