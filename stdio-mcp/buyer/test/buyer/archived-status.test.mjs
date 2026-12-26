import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { awaitingApproval, createWorld } from './purchase-world.mjs';

const { createColdStatus } = await import('../../src/cold-status.mjs');
const { resolvePurchase } = await import('../../src/resolve-purchase.mjs');

test('status and the repair command read a separate purchase while an archived order is contested', async t => {
  const w = await (await createWorld(t)).open();
  writeFileSync(w.keystorePath, JSON.stringify({ version: 1, address: w.wallet.address }));
  const { id } = await awaitingApproval(w, 'one');
  const config = { keystorePath: w.keystorePath, chainRpcUrl: 'https://node.example.invalid/' };
  const status = createColdStatus(config, () => null), before = await status(id);
  await w.journal.update(doc => {
    doc.withheldOrders = [{ purchaseId: 'pur_0000000000000002', originalRequestHash: 'a'.repeat(64), artifactHash: 'b'.repeat(64),
      closedRevision: doc.revision, contested: true }];
  });
  assert.deepEqual(await status(id), before);
  let opened = false;
  await resolvePurchase({
    args: [id], loadSettings: () => config, createColdStatus,
    terminal: { acquire: () => ({ write() {}, close() {} }) },
    openPorts() { opened = true; throw new Error('stop after status'); },
  });
  assert.equal(opened, true);
  assert.deepEqual(await status(id), before);
});
