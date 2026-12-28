import assert from 'node:assert/strict';
import test from 'node:test';
import { first, second, ids, messages, questions, setup } from '../helpers/order-world.mjs';

test('The client can name another order at planning or the Agreement record', async t => {
  for (const when of ['start', 'anchor']) await t.test(when, async t => {
    const { world, client } = await setup(t, when === 'start' ? [] : [first], (page, state) => {
      if (page.kind === when && page.number === 1) state.open = [first, second];
    });
    await world.buy();
    assert.deepEqual(client.calls.map(c => c.operationIds), when === 'start' ? [ids([first, second])] : [ids([first]), ids([first, second])]);
    assert.ok(questions(world).at(-1).html.includes(second.operationId));
    assert.equal(world.node.broadcasts, 2);
    assert.equal(world.rig.counts().signatures, 2);
    assert.equal(new Set(messages(world)).size, messages(world).length);
    assert.equal(world.count('service.reportWalletResult'), 1);
  });
});
