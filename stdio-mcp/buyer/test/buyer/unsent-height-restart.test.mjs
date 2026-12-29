// The node advances after each preview. A new process must account for the original claim before allowing any other write.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createFactoryWorld } from '../helpers/factory-world.mjs';

test('two stale heights leave both amounts charged and only a checked never-signed record can clear the claim at restart', async t => {
  let heights = 0;
  const w = await createFactoryWorld(t, { onRead(name, world) {
    if (name === 'getLastBlockNumber' && world?.links.length === 2 && [2, 4].includes(++heights)) world.node.height++;
  } });
  const { adapter } = await w.factory.get(), first = await adapter.buy(w.request), { purchaseId } = first;
  assert.deepEqual([first.status, w.sigs.transactions, w.node.confirms, w.node.broadcasts], ['cancelled', 0, 0, 0]);
  await w.factory.close();
  const journal = JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')), slot = journal.useIntents[purchaseId]['1:anchor-create'];
  const { reconciliation } = await w.openFactory().factory.get();
  assert.equal(heights, 4);
  assert.equal(slot.writeState, 'unsent');
  if (!first.diagnostics.ended) assert.deepEqual([slot.closed, slot.unsigned], [false, undefined]);
  assert.equal(reconciliation.heldStep(purchaseId), slot.closed && slot.unsigned ? null : 'anchor-readback-unavailable');
  assert.deepEqual(w.reserved().map(row => [row.stage, row.released]).sort(), [['anchor', false], ['payment', false]]);
  assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);
});
