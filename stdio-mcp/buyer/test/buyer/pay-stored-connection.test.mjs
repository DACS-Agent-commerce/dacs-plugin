import assert from 'node:assert/strict';
import test from 'node:test';
import { keptRequest } from '../../src/approval-records.mjs';
import { createWorld, makePurchase, paidStep, refuses, serveRows, startRows } from './signer-world.mjs';

async function checkStored(t) {
  const w = await createWorld(t), purchase = makePurchase(), slot = '2:payment';
  await paidStep(w, 'payment', async ({ owner, input }) => {
    await w.record(owner, w.decide(await w.preview(input)));
  }, { purchase });
  await w.journal.withLock(owner => w.step(owner, purchase, 2, async () => {
    const input = await w.paidInput(owner, purchase, 'payment'), { shown } = await w.preview(input);
    assert.ok(shown.content.content.networkBinding.connectionId);
    const section = structuredClone(w.journal.approvalView(owner)), stored = section.useIntents[purchase.id][slot];
    const request = JSON.parse(stored.request), originalRequest = JSON.parse(stored.originalRequest);
    const material = Object.fromEntries(Object.entries(stored.material).map(([name, text]) => [name, JSON.parse(text)]));
    delete request.content.content.networkBinding.connectionId;
    delete material.transactionSummary.networkBinding.connectionId;
    const { slot: name, ...encoded } = keptRequest({ slot, request, material, originalRequest });
    assert.equal(name, slot);
    Object.assign(stored, encoded);
    w.onView = () => section;
    const kept = await w.guard.retained(input);
    assert.equal(kept.writeState, 'approved');
    assert.equal(kept.content.content.networkBinding.connectionId, undefined);
    await refuses(w, 'approval_write_spent', () => w.refresh(owner, shown));
  }));
}

if (process.argv[2] === 'rows') serveRows([{ run: checkStored }]);
else test('payment takeover requires a connection ID on the stored approval', async t => {
  const child = await startRows(import.meta.url, 'testnet-tp1');
  t.after(() => child.stop());
  await child.run(0);
});
