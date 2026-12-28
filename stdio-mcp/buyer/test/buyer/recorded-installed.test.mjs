// Use the installed client's own exports and the ordinary reconciliation gate.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, START } from '../helpers/pay-world.mjs';

const client = await import('@kynesyslabs/dacs-client');

test('the installed client holds a recorded order across expiry and restart', async t => {
  assert.equal(client.readPurchaseIssuance, undefined);
  const { world, anchored: { id } } = await openFromTemplate(t, await createAnchoredTemplate(t), {
    startAt: START + 31 * 60_000, allowAnchorHold: false,
  });
  const saved = await world.saved(id), history = world.history(id), effects = world.effects();
  for (let turn = 0; turn < 2; turn++) {
    const view = await world.buyer.resume({ purchaseId: id });
    assert.equal(view.outcome.class, 'unknown');
    assert.equal(view.outcome.code, 'purchase_reconciliation_incomplete');
    assert.equal(world.readers.operation(id).status, 'awaiting_approval');
    assert.equal(world.count('service.cancel'), 0);
    assert.deepEqual(await world.saved(id), saved);
    assert.deepEqual(world.history(id), history);
    assert.deepEqual(world.effects(), effects);
  }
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
  const effects = world.effects();
  for (let turn = 0; turn < 2; turn++) {
    const view = await world.buyer.resume({ purchaseId: id });
    assert.equal(view.outcome.class, 'unknown');
    assert.equal(world.readers.operation(id).status, 'awaiting_approval');
    assert.deepEqual(await world.saved(id), before);
    assert.deepEqual(world.effects(), effects);
    assert.equal(world.count('service.cancel'), 0);
  }
});
