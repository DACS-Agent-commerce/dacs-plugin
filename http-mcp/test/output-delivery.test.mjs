import test from 'node:test';
import assert from 'node:assert/strict';

await import('./helpers/staged-start-world.mjs');
const { classify, purchasePath, worlds } = await import('./helpers/output-surfaces.mjs');

test('the purchase view identifies when an unused delivery can be proven', async () => {
  await worlds(async world => {
    const { fixture, delivery, operation } = world;
    fixture.delivery = delivery;
    const id = 'portal:POST ' + purchasePath + '/view';
    assert.throws(() => classify([], id, { delivery: { canProveUnused: 'true' } }, 'answer'), /expected a boolean/);
    const read = async () => {
      const view = await world.post('view');
      classify([], id, view, 'answer');
      return view.delivery;
    };
    assert.equal(Object.hasOwn(await read(), 'canProveUnused'), false);
    for (const result of [{}, null, new Error('unavailable')]) {
      const calls = [];
      fixture.unsignedRequest = operationId => {
        calls.push(operationId);
        if (result instanceof Error) throw result;
        return result;
      };
      fixture.useRouter({}, false);
      assert.equal((await read()).canProveUnused, result !== null && !(result instanceof Error));
      assert.deepEqual(calls, [operation.id]);
    }
  }, ['default']);
});
