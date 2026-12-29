// The keyless purchase source cannot retire an accepted request on the strength of the plugin's refusal alone.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createFactoryWorld, forget, observed, settle } from '../helpers/factory-world.mjs';

test.beforeEach(forget);

test('a failed head read after the wallet takes the CREATE keeps the wallet and both amounts held across restart', async t => {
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
  const held = amounts(), sent = w.effects();
  assert.deepEqual(held.map(row => row.stage).sort(), ['anchor', 'payment']);
  for (const row of held) assert.deepEqual([row.released, row.remaining, row.settlements], [false, row.parts, []]);
  assert.deepEqual([sent.transactions, sent.confirms, sent.broadcasts], [0, 0, 0]);
  async function check({ adapter, readers }) {
    assert.equal((await adapter.resume({ purchaseId: id })).purchaseId, id);
    const other = await settle(adapter.buy({ ...w.request, newPurchase: true }));
    assert.deepEqual([other.code, other.error?.details?.blockingPurchaseId], ['purchase_wallet_blocked', id]);
    const slot = JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')).useIntents[id]['1:anchor-create'];
    assert.deepEqual([readers.operation(id).status, slot.writeState, slot.closed, slot.unsigned], ['cancelled', 'unsent', false, undefined]);
    assert.deepEqual([amounts(), w.effects()], [held, sent]);
    const journal = observed.calls.createRecoveryReaders.at(-1).args[0].durableJournal;
    assert.deepEqual(await journal.get(taken[0]), taken[1]);
  }
  await check(first);
  await w.factory.close();
  await check(await w.openFactory().factory.get());
});
