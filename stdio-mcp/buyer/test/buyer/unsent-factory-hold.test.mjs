// The keyless purchase source cannot retire an accepted request on the strength of the plugin's refusal alone. It needs the wallet's own record that the
// key was never called. A request that is still taken at a restart stays held: factory-order-restart.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createFactoryWorld, forget, observed, settle } from '../helpers/factory-world.mjs';

test.beforeEach(forget);

test('a failed head read after the wallet takes the CREATE closes that request unsigned, keeps both amounts held across restart and frees only the wallet', async t => {
  let durable, taken;
  const w = await createFactoryWorld(t, { async chain(name) {
    if (name !== 'getLastBlockNumber' || !durable || taken) return;
    taken = (await durable.entries()).find(([, row]) => row.stage === 'request-taken');
    if (taken) return new Response('', { status: 503 });
  } });
  const first = await w.factory.get();
  durable = observed.calls.createRecoveryReaders[0].args[0].durableJournal;
  const { purchaseId: id } = await first.adapter.buy(w.request);
  assert.ok(taken, 'the head read failed after request-taken');
  const claim = first.readers.history(id).find(row => row.type === 'protocol_wallet_anchor_claimed').data;
  assert.deepEqual([taken[1].requestHash, taken[1].nonce], [claim.requestHash, claim.nonce]);
  const amounts = () => w.reserved().filter(row => row.purchaseId === id);
  const held = amounts(), sent = () => { const { transactions, confirms, broadcasts } = w.effects(); return [transactions, confirms, broadcasts]; };
  assert.deepEqual(held.map(row => row.stage).sort(), ['anchor', 'payment']);
  for (const row of held) assert.deepEqual([row.released, row.remaining, row.settlements], [false, row.parts, []]);
  assert.deepEqual(sent(), [0, 0, 0]);
  async function check({ adapter, readers, reconciliation }, before) {
    assert.equal((await adapter.resume({ purchaseId: id })).purchaseId, id);
    const slot = JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')).useIntents[id]['1:anchor-create'];
    assert.deepEqual([readers.operation(id).status, slot.writeState, slot.closed, slot.unsigned?.purchaseId, slot.unsigned?.originalRequestHash],
      ['agreement_rejected', 'unsent', true, id, slot.originalRequestHash]);
    assert.equal(slot.clientRequestHash, claim.requestHash);
    assert.equal(reconciliation.heldStep(id), null);
    const journal = observed.calls.createRecoveryReaders.at(-1).args[0].durableJournal;
    assert.deepEqual(await journal.get(taken[0]), { stage: 'key-closed', requestHash: claim.requestHash });
    assert.deepEqual([amounts(), sent()], [held, before]);
  }
  await check(first, [0, 0, 0]);
  await w.factory.close();
  const next = w.openFactory().factory, second = await next.get();
  await check(second, [0, 0, 0]);
  // The wallet is free for one other purchase, which signs and sends only its own order record and payment.
  const other = await settle(second.adapter.buy({ ...w.request, newPurchase: true }));
  assert.deepEqual([other.code, other.value?.status], [null, 'settled_verified'], other.error?.message);
  assert.notEqual(other.value.purchaseId, id);
  await check(second, [2, 2, 2]);
});
