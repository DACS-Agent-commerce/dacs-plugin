// The node advances after each preview. A new process must account for the original claim before allowing any other write.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createFactoryWorld, observed } from '../helpers/factory-world.mjs';

// After the page of the order record the client reads the height once before the wallet takes the request, and then twice at each of its two tries:
// for the bytes to sign and right before the key. A block before each second read of a try makes both heights too old.
const TOO_OLD_AT = [3, 5];
for (const moved of [false, true]) test(moved ? 'a changed nonce at retirement frees no amount, and only the record that the key was never called clears the claim at restart'
  : 'two stale heights leave both amounts charged and only a checked never-signed record can clear the claim at restart', async t => {
  let heights = 0, changed = false;
  const w = await createFactoryWorld(t, { onRead(name, world) {
    if (name !== 'getLastBlockNumber' || world?.links.length !== 2 || !TOO_OLD_AT.includes(++heights)) return;
    world.node.height++;
    // Another transaction uses the number of the refused order record before the client retires its plan.
    if (moved && heights === TOO_OLD_AT.at(-1)) { world.node.nonce++; changed = true; }
  } });
  const { adapter } = await w.factory.get(), first = await adapter.buy(w.request), { purchaseId } = first;
  assert.deepEqual([first.status, w.sigs.transactions, w.node.confirms, w.node.broadcasts], ['agreement_rejected', 0, 0, 0]);
  assert.deepEqual([changed, first.diagnostics], [moved, { ended: true, plan: 'retired', reservation: 'kept' }]);
  await w.factory.close();
  const journal = JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')), slot = journal.useIntents[purchaseId]['1:anchor-create'];
  const { reconciliation } = await w.openFactory().factory.get();
  assert.deepEqual([heights, w.links.length], [5, 2]);
  assert.equal(slot.writeState, 'unsent');
  assert.deepEqual([slot.closed, slot.unsigned?.purchaseId, slot.unsigned?.originalRequestHash], [true, purchaseId, slot.originalRequestHash]);
  // The wallet's own row for exactly this request is the proof. The number of the account is not.
  const rows = (await observed.calls.createRecoveryReaders.at(-1).args[0].durableJournal.entries()).map(([, row]) => row);
  assert.deepEqual(rows.filter(row => ['request-taken', 'key-called', 'key-closed'].includes(row?.stage)), [{ stage: 'key-closed', requestHash: slot.clientRequestHash }]);
  assert.equal(reconciliation.heldStep(purchaseId), null);
  assert.deepEqual(w.reserved().map(row => [row.stage, row.released, row.settlements]).sort(), [['anchor', false, []], ['payment', false, []]]);
  assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);
});
