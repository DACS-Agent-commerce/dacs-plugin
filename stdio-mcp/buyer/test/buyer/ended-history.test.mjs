import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, DAY, openFromTemplate } from '../helpers/pay-world.mjs';

const writes = w => [w.effects().signatures, w.node.confirms, w.node.broadcasts];

test('a later wallet dispatch holds both reservations when the purchase files predate payment', async t => {
  const template = await createAnchoredTemplate(t);
  const { world, anchored } = await openFromTemplate(t, template);
  const { id, deadlineAt } = anchored;
  const before = await world.saved(id);
  assert.deepEqual(before.held, ['anchor', 'payment']);
  world.on('guard.claimPreparedWrite', async run => {
    const result = await run();
    world.node.mode = 'lost';
    return result;
  });
  world.on('service.protocolRecheck', () => { throw new Error('answer unavailable'); });
  const result = await world.pay(anchored);
  assert.equal(result.value.outcome.class, 'unknown');
  assert.deepEqual(writes(world), [1, 1, 1]);
  assert.equal((await world.saved(id)).entry.payment, 'issued');
  const native = async w => (await w.durableJournal.entries()).map(([, row]) => row).filter(row => row?.kind === 'native');
  const records = await native(world);
  assert.ok(records.some(row => row.state === 'dispatch-unknown'));
  assert.ok(records.every(row => row.operationId !== id));
  await world.close();

  for (const file of [world.journalFile, world.keystorePath + '.purchases.sqlite']) {
    copyFileSync(join(template.dir, relative(world.home, file)), file);
  }
  const next = await createPayWorld(t, { home: world.home, startAt: deadlineAt + DAY });
  assert.equal(next.readers.operation(id).status, 'awaiting_approval');
  const { createPurchaseGates } = await import('../../src/purchase-gates.mjs');
  const gates = createPurchaseGates({ journal: next.journal, lane: next.lane, service: next.service, assertPayeeAllowed: assert.fail });
  for (let attempt = 0; attempt < 2; attempt++) {
    const resumed = await next.buyer.resume({ purchaseId: id });
    const repeat = await next.buy();
    const after = await next.saved(id);
    assert.deepEqual(after.debits, before.debits);
    assert.deepEqual(after.reservations, before.reservations);
    assert.deepEqual(after.held, ['anchor', 'payment']);
    await assert.rejects(gates.beforeNew(), { code: 'purchase_wallet_blocked', details: { stage: 'payment', blockingPurchaseId: id, paying: false } });
    assert.equal(next.reconciliation.heldStep(id), 'payment-readback-unavailable');
    assert.deepEqual(await native(next), records);
    assert.deepEqual(writes(next), [0, 0, 0]);
    assert.deepEqual(next.pages, []);
    for (const shown of [resumed, repeat.value, await next.buyer.status(id)]) {
      assert.equal(shown.outcome.class, 'unknown', shown.message);
      assert.equal(shown.outcome.code, 'purchase_release_unproven');
      assert.notEqual(shown.status, 'order_recorded_never_paid');
      assert.equal(shown.next, 'none');
      assert.match(shown.message, /payment.*unknown/i);
      assert.doesNotMatch(shown.message, /seller was not paid|nothing was paid/i);
    }
  }
});

test('the same earlier purchase files without a wallet dispatch keep the payment lane clear', async t => {
  const template = await createAnchoredTemplate(t);
  const { world, anchored } = await openFromTemplate(t, template, { startAt: template.deadlineAt + DAY });
  await world.buy();
  const { createPurchaseGates } = await import('../../src/purchase-gates.mjs');
  const gates = createPurchaseGates({ journal: world.journal, lane: world.lane, service: world.service, assertPayeeAllowed: assert.fail });
  await gates.beforeNew();
  assert.equal(world.readers.operation(anchored.id).status, 'expired');
  const view = await world.buyer.status(anchored.id);
  assert.equal(view.outcome.code, 'order_recorded_never_paid');
  assert.match(view.message, /seller was not paid/);
  assert.deepEqual(writes(world), [0, 0, 0]);
});
