// An approved order record whose request the client has taken and refuses before it calls the key, over the real purchase factory and the real
// client: what stays reserved and what the next purchase answers. Only the node, the Directory and the seller are doubles.
import assert from 'node:assert/strict';
import test from 'node:test';
import { accepted, createFactoryWorld, settle } from '../helpers/factory-world.mjs';

const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

/** The stages that the client saved about calls of the key. Every factory has to be closed. */
async function keyCallStages({ keystorePath }) {
  const journal = openDurableWalletJournal({ path: `${keystorePath}.wallet-journal.sqlite`, mode: 'open' });
  try { return (await journal.entries()).flatMap(([, { stage, requestId }]) => requestId ? [stage] : []); } finally { journal.close(); }
}

for (const [name, answer] of Object.entries({
  'the node gives no answer about its network': () => new Response('', { status: 503 }),
  'the node names another signature form': () => Response.json(accepted({ chainId: 1, nodeVersion: { version: '0.9.8' }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } })),
})) {
  test(`an order request that is taken and refused before the key because ${name} sends nothing, keeps both amounts and refuses the next purchase`, async t => {
    // The second page asks about the order record. After it the client reads the network twice for its permit's checks and once with the taken request.
    let isShown = false, reads = 0;
    const w = await createFactoryWorld(t, { answer: ({ number }) => { isShown ||= number === 2; return 'approve'; },
      chain: call => isShown && call === 'getNetworkInfo' && ++reads === 3 ? answer() : null });
    const { adapter } = await w.factory.get(), first = await settle(adapter.buy(w.request)), { purchaseId } = first.value ?? {};
    const sent = () => [w.sigs.transactions, w.node.confirms, w.node.broadcasts], reserved = () => w.reserved().map(({ stage, released, settlements }) => [stage, released, settlements.length]).sort();
    const kept = [['anchor', false, 0], ['payment', false, 0]];
    assert.deepEqual([first.code, first.value?.status, first.value?.next, reads], [null, 'cancelled', 'none', 3], first.error?.message);
    assert.deepEqual([sent(), reserved()], [[0, 0, 0], kept]);
    const next = await settle(adapter.buy({ ...w.request, newPurchase: true }));
    assert.deepEqual([next.code, next.error?.details?.blockingPurchaseId], ['purchase_wallet_blocked', purchaseId]);
    assert.ok(next.error.message.includes(purchaseId) && next.error.message.endsWith('Nothing was signed or paid for this new request.'), next.error.message);
    assert.deepEqual([w.links.length, sent(), reserved()], [2, [0, 0, 0], kept]);
    await Promise.allSettled(w.visits);
    await w.factory.close();
    assert.deepEqual(await keyCallStages(w), ['request-taken']);
  });
}
