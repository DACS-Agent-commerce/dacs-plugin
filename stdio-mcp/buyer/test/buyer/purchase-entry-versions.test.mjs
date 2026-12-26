// Node versions that pass the buyer's own floor and lie outside the client's range, through dacs_buy of the real server over the real factory.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFactoryWorld, observed } from '../helpers/factory-world.mjs';

const { requirePurchaseRuntime } = await import('../../src/runtime-floor.mjs');
const { filesOf, GATES, watchPurchaseFiles, withFaults } = await import('../helpers/entry-gates.mjs');

test("a Node version that passes the floor and is outside the client's range is refused in both forms of dacs_buy before a factory part, a file or a request", async t => {
  const w = await createFactoryWorld(t, { answer: () => 'deny' }), seen = watchPurchaseFiles(t, w.keystorePath), asked = [], running = [process.version, process.versions.node];
  const world = { env: w.env, stateDir: w.stateDir, options: { clock: w.clock.now, terminal: { acquire: () => assert.fail('no page is asked for') },
    runtimeDeps: { ...w.runtimeDeps, async fetchImpl(url) { asked.push(String(url)); throw new TypeError('fetch failed'); } } } };
  const before = filesOf(w.dir);
  assert.deepEqual(observed.calls, {});
  for (const version of ['22.13.0', '23.4.0', '24.0.0']) await t.test(version, async () => {
    assert.equal(requirePurchaseRuntime(version), undefined);
    await withFaults([], { ...world, version: 'v' + version }, async call => {
      assert.deepEqual([process.version, process.versions.node], ['v' + version, running[1]]);
      seen.take();
      for (const args of [w.request, { purchaseId: 'pur_' + 'a'.repeat(16) }]) {
        const { isError, structuredContent } = await call('dacs_buy', args);
        assert.deepEqual([isError, structuredContent.code, typeof structuredContent.message], [true, GATES.runtime.code, 'string']);
      }
    });
    assert.deepEqual([seen.take(), asked, observed.calls, filesOf(w.dir)], [{ opened: [], databases: [] }, [], {}, before]);
  });

  await t.test('the running version reaches the first page, which is declined', async () => {
    assert.deepEqual([process.version, process.versions.node], running);
    const answer = await (await w.serverTools())('dacs_buy', w.request);
    await Promise.allSettled(w.visits);
    assert.equal(answer.structuredContent.outcome?.code ?? answer.structuredContent.code, 'approval_declined');
    assert.deepEqual([w.links.length, observed.calls.createBuyerAdapter.length, seen.take().databases.length > 0], [1, 1, true]);
    assert.deepEqual(w.effects(), { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 });
  });
});
