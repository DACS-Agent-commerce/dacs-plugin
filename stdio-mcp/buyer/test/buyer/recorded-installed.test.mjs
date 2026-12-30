// Use the installed client's own exports and the ordinary reconciliation gate.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, START } from '../helpers/pay-world.mjs';

const client = await import('@kynesyslabs/dacs-client');

test('the installed client holds a recorded order across expiry and restart', async t => {
  assert.equal(typeof client.readPurchaseIssuance, 'function');
  const { world, anchored: { id } } = await openFromTemplate(t, await createAnchoredTemplate(t), {
    startAt: START + 31 * 60_000, allowAnchorHold: false,
  });
  const before = await world.saved(id);
  assert.deepEqual(before.held, ['anchor', 'payment']);
  await checkExpiry(world, id, before);
});

test('the installed client confirms a recorded order once without authorizing its payment', async t => {
  const { world, anchored: { id } } = await openFromTemplate(t, await createAnchoredTemplate(t), {
    startAt: START + 31 * 60_000, allowAnchorHold: false, confirmOrderRead: true,
  });
  const before = await world.saved(id);
  const anchor = before.debits.find(row => row.stage === 'anchor');
  assert.equal(anchor.released, true);
  assert.equal(anchor.settlements.length, 1);
  assert.deepEqual(before.held, ['payment']);
  await checkExpiry(world, id, before);
});

async function checkExpiry(world, id, before) {
  const effects = world.effects(), history = world.history(id);
  let ended;
  for (let turn = 0; turn < 2; turn++) {
    const view = await world.buyer.resume({ purchaseId: id });
    assert.deepEqual([view.outcome.class, view.outcome.code, world.readers.operation(id).status],
      ['readback-only', 'order_recorded_never_paid', 'expired']);
    assert.equal(world.count('service.cancel'), 1);
    const events = world.history(id);
    assert.deepEqual(events.slice(0, history.length), history);
    assert.deepEqual(events.slice(history.length), ['expired']);
    const after = await world.saved(id);
    assert.deepEqual([after.entry.payment, after.approval2, after.active], ['failed', null, null]);
    assert.deepEqual(after, {...before, entry: {...before.entry, payment: 'failed'}, revision: after.revision,
      approval1: after.approval1, slots: after.slots});
    assert.equal(after.approval1.closed, true);
    assert.deepEqual(after, ended ??= after);
    assert.deepEqual(world.effects(), effects);
  }
}
