import assert from 'node:assert/strict';
import test from 'node:test';
import { first, second, ids, messages, questions, setup } from '../helpers/order-world.mjs';

test('Open orders at Pay after a recorded Start', async t => {
  const { world: start, client: initial } = await setup(t, [first]);
  const { id, priceOs, deadlineAt, operation } = await start.startAnchored();
  assert.equal(operation.status, 'awaiting_approval');
  assert.equal(start.node.broadcasts, 1);
  assert.equal(start.rig.counts().signatures, 1);
  const template = { dir: start.home, id, priceOs, deadlineAt, startAt: start.clock.now() };
  const copy = (t, answer) => setup(t, [first], answer, { template, client: structuredClone(initial) });
  await start.close();

  await t.test('The client can name another order at the payment handoff', async t => {
    const { world, client, anchored } = await copy(t);
    world.on('guard.recordApproval2', async run => {
      const saved = await run();
      client.open = [first, second];
      return saved;
    });
    await world.pay(anchored);
    assert.deepEqual(client.calls.map(c => c.operationIds), [ids([first]), ids([first, second])]);
    assert.ok(questions(world).at(-1).html.includes(second.operationId));
    assert.equal(start.node.broadcasts + world.node.broadcasts, 2);
    assert.equal(start.rig.counts().signatures + world.rig.counts().signatures, 2);
    const signed = [...messages(start), ...messages(world)];
    assert.equal(new Set(signed).size, signed.length);
    assert.equal(world.count('service.reportWalletResult'), 1);
    const calls = world.argsOf('service.approve');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1]);
  });

  await t.test('A new order at Pay can be declined, and reading or reopening keeps the saved decision and holds', async t => {
    const { world, client, anchored } = await copy(t, (page, state) => {
      if (page.kind === 'pay-approval') state.open = [first, second];
      if (page.html.includes(second.operationId)) return 'deny';
    });
    await world.pay(anchored);
    const { id } = world.newest();
    assert.equal(questions(start).length + questions(world).length, 2);
    assert.deepEqual(client.calls.map(c => c.operationIds), [[first.operationId]]);
    assert.equal(start.node.broadcasts + world.node.broadcasts, 1);
    const { held: kept, debits } = await world.saved(id);
    assert.deepEqual(kept, ['anchor', 'payment']);
    assert.deepEqual([world.readers.operation(id).status, world.count('service.cancel')], ['cancelled', 1]);
    assert.deepEqual([world.count('service.approve'), world.count('guard.recordApproval2'), start.rig.counts().signatures + world.rig.counts().signatures], [0, 0, 1]);
    await world.close();
    const again = await setup(t, null, () => 'deny', { home: world.home, startAt: world.clock.now(), client });
    const read = await again.tools.status({ purchaseId: id });
    assert.equal(read.isError, false);
    await again.tools.buy({ purchaseId: id });
    await again.world.buy();
    assert.deepEqual([again.world.pages.length, messages(again.world), again.world.node.broadcasts], [0, [], 0]);
    assert.deepEqual(again.client.saved.get(id), [first.operationId]);
    const saved = await again.world.saved(id);
    assert.deepEqual(saved.held, kept);
    assert.deepEqual(saved.debits, debits);
    assert.equal(again.world.count('service.cancel'), 0);
  });

  await t.test('A list changed during a restart leaves the saved Pay approval held', async t => {
    const { world, client, anchored } = await copy(t);
    world.on('guard.recordApproval2', async run => {
      const saved = await run();
      world.stop('kill');
      return saved;
    });
    await world.pay(anchored);
    const { id, status } = world.newest(), before = await world.saved(id);
    assert.equal(status, 'awaiting_approval');
    assert.equal(before.approval2.closed, false);
    assert.equal(start.node.broadcasts + world.node.broadcasts, 1);
    await world.close();
    client.open = [first, second];
    const again = await setup(t, null, () => 'deny', { home: world.home, startAt: world.clock.now(), client });
    await again.world.buy();
    await again.tools.buy({ purchaseId: id });
    assert.deepEqual(again.client.calls.map(c => c.operationIds), [[first.operationId]]);
    assert.deepEqual([again.world.pages.length, messages(again.world), again.world.node.broadcasts], [0, [], 0]);
    assert.deepEqual((await again.world.saved(id)).held, before.held);
  });
});
