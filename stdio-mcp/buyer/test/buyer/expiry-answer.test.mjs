import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { endingTexts, KEPT, PAYMENT_EXPIRED_TEXT, UNSIGNED_PAYMENT_TEXT } = await import('../../src/outcomes.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');

for (const route of ['ended', 'cancel', 'close']) {
  test(`dacs_buy reports the signing deadline and reserved amount on expiry with ${route} outcome`, async t => {
    const world = await createPayWorld(t, {
      answer(page, w) {
        if (page.kind === 'payment') w.advance(page.expiresAt - w.clock.now());
        return 'approve';
      },
    });
    if (route === 'cancel') world.on('service.cancel', () => { throw new OperationError('cancel_lost', 'cancel_lost'); });
    if (route === 'close') world.on('guard.closeBinding', (run, owner, input) => {
      if (input.approval === 2) throw new OperationError('approval_binding_invalid', 'approval_binding_invalid');
      return run();
    });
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
    const op = world.newest(), ended = route === 'ended';
    assert.deepEqual([world.count('service.cancel'), world.count('guard.claimPreparedWrite')], [route === 'close' ? 0 : 1, 1]);
    assert.deepEqual([world.node.broadcasts, world.rig.counts().signatures], [1, 1]);
    assert.equal(view.status, ended ? 'order_recorded_never_paid' : 'payment_handoff');
    assert.equal(view.message, `${PAYMENT_EXPIRED_TEXT} ${ended ? endingTexts(op.id)[1] : UNSIGNED_PAYMENT_TEXT} ${KEPT}`);
    assert.equal(view.outcome.cause, 'approval_expired');
  });
}
