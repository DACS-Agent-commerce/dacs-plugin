// An approved order record whose request the client has taken and refuses before it calls the key, over the real purchase factory and the real
// client: the live wallet proves that the key was not called, so the order ends, its amounts stay counted and the next purchase goes through. Only the node, the Directory and the seller are doubles.
import assert from 'node:assert/strict';
import test from 'node:test';
import { accepted, createFactoryWorld, settle } from '../helpers/factory-world.mjs';

const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

/** The stages that the client saved about calls of the key. Every factory has to be closed. */
async function keyCallStages({ keystorePath }) {
  const journal = openDurableWalletJournal({ path: `${keystorePath}.wallet-journal.sqlite`, mode: 'open' });
  try {
    return (await journal.entries()).flatMap(([key, { stage, requestId }]) =>
      requestId ? [[key.startsWith('devnet/payment-key/') ? 'payment' : 'order', stage]] : []).sort();
  } finally { journal.close(); }
}

for (const [name, answer] of Object.entries({
  'the node gives no answer about its network': () => new Response('', { status: 503 }),
  'the node names another signature form': () => Response.json(accepted({ chainId: 1, nodeVersion: { version: '0.9.8' }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } })),
})) {
  test(`an order request that is taken and refused before the key because ${name} sends nothing, keeps both amounts and lets the next purchase through`, async t => {
    // The second page asks about the order record. Two permit reads and one preflight precede the read with the taken request.
    let isShown = false, reads = 0;
    const w = await createFactoryWorld(t, { answer: ({ number }) => { isShown ||= number === 2; return 'approve'; },
      chain: call => isShown && call === 'getNetworkInfo' && ++reads === 4 ? answer() : null });
    const { adapter } = await w.factory.get(), first = await settle(adapter.buy(w.request)), { purchaseId } = first.value ?? {};
    const sent = () => [w.sigs.transactions, w.node.confirms, w.node.broadcasts], reserved = () => w.reserved().map(({ stage, released, settlements }) => [stage, released, settlements.length]).sort();
    const kept = [['anchor', false, 0], ['payment', false, 0]];
    assert.deepEqual([first.code, first.value?.status, first.value?.next, reads], [null, 'agreement_rejected', 'none', 4], first.error?.message);
    assert.deepEqual([first.value.approvals, first.value.diagnostics], [{ 1: 'approved', 2: 'none' }, { ended: true, plan: 'retired', reservation: 'kept' }]);
    assert.ok(first.value.message.startsWith(`Purchase ${purchaseId} has ended. Its order record was not sent to the network. The seller was not paid.`), first.value.message);
    assert.deepEqual([sent(), reserved()], [[0, 0, 0], kept]);
    const next = await settle(adapter.buy({ ...w.request, newPurchase: true }));
    assert.deepEqual([next.code, next.value?.status, next.value?.next], [null, 'settled_verified', 'none'], next.error?.message);
    assert.notEqual(next.value.purchaseId, purchaseId);
    // One order record and one payment, both of the new purchase. The two amounts of the refused one are still counted.
    assert.deepEqual([w.links.length, sent(), reserved()], [6, [2, 2, 2], [['anchor', false, 0], ['anchor', true, 1], ['payment', false, 0], ['payment', true, 1]]]);
    await Promise.allSettled(w.visits);
    await w.factory.close();
    assert.deepEqual(await keyCallStages(w), [['order', 'key-called'], ['payment', 'key-called']]);
  });
}
