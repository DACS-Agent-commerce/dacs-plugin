import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { endingTexts, KEPT, PAYMENT_EXPIRED_TEXT, UNSIGNED_PAYMENT_TEXT } = await import('../../src/outcomes.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');

for (const route of ['ended', 'cancel', 'close']) {
  test(`dacs_buy reports the signing deadline and reserved amount on expiry with ${route} outcome`, async t => {
    let statusAtClose;
    const world = await createPayWorld(t, {
      answer(page, w) {
        if (page.kind === 'payment') w.advance(page.expiresAt - w.clock.now());
        return 'approve';
      },
    });
    if (route === 'cancel') world.on('service.cancel', () => { throw new OperationError('cancel_lost', 'cancel_lost'); });
    if (route === 'close') world.on('guard.closeBinding', (run, owner, input) => {
      if (input.approval === 2) {
        statusAtClose ??= world.newest().status;
        throw new OperationError('approval_binding_invalid', 'approval_binding_invalid');
      }
      return run();
    });
    const fail = async () => assert.fail('unexpected discovery call');
    const call = await connectTools(t, createBuyerServer({
      buyer: world.buyer, directoryClient: { search: fail }, getListing: fail, projectListing: fail,
    }));
    const result = await call('dacs_buy', world.requestOf()), view = result.structuredContent;
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), view);
    const op = world.newest(), ended = route !== 'cancel';
    assert.deepEqual([world.count('service.cancel'), world.count('guard.claimPreparedWrite')], [1, 1]);
    if (route === 'close') assert.equal(statusAtClose, 'cancelled');
    if (ended) assert.deepEqual(world.history(op.id).slice(-2), ['payment_close_checked', 'cancelled']);
    assert.deepEqual([world.node.broadcasts, world.rig.counts().signatures], [1, 1]);
    if (route === 'close') {
      assert.equal(view.status, 'cancelled');
      assert.deepEqual([view.outcome.class, view.outcome.code], ['unknown', 'purchase_release_unproven']);
      assert.equal(view.message, 'This call paid nothing. The purchase has already ended, but closing it is not finished yet. Try again with its purchase ID.');
    } else {
      assert.equal(view.status, ended ? 'order_recorded_never_paid' : 'payment_handoff');
      assert.equal(view.message, `${PAYMENT_EXPIRED_TEXT} ${ended ? endingTexts(op.id)[1] + ' Ask again for a new link.' : UNSIGNED_PAYMENT_TEXT} ${KEPT}`);
      assert.equal(view.outcome.cause, 'approval_expired');
    }
  });
}

test('an expired payment still held at handoff offers no new approval link', async t => {
  const world = await createPayWorld(t, { answer(page, w) {
    if (page.kind === 'payment') w.advance(page.expiresAt - w.clock.now());
    return 'approve';
  } });
  world.on('service.cancel', () => { throw new OperationError('cancel_lost', 'cancel_lost'); });
  const { value } = await world.buy();
  assert.equal(value.status, 'payment_handoff');
  assert.equal(value.outcome.cause, 'approval_expired');
  assert.doesNotMatch(value.message, /Ask again for a new link\./);
  const links = world.links.length;
  await world.buy();
  assert.equal(world.links.length, links);
});
