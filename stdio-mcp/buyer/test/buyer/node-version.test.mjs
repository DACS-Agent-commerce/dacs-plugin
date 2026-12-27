// A purchase at a node whose version the client has no block height rule for, over the real purchase factory and the real client. Only the node,
// the Directory and the seller are doubles.
import assert from 'node:assert/strict';
import test from 'node:test';
import { accepted, createFactoryWorld, settle } from '../helpers/factory-world.mjs';

const forks = { osDenomination: { activated: true }, signatureDomain: { activated: false } };

for (const [name, info] of Object.entries({
  'without a version': { chainId: 1, forks },
  'with a version that the client does not know': { chainId: 1, nodeVersion: { version: '9.9.9' }, forks },
})) {
  test(`a purchase at a node ${name} answers node_window_unknown and signs no transaction`, async t => {
    const w = await createFactoryWorld(t, { chain: call => call === 'getNetworkInfo' ? Response.json(accepted(info)) : null });
    const { adapter } = await w.factory.get(), { code, value: view, error } = await settle(adapter.buy(w.request));
    assert.deepEqual([code, view?.outcome.class, view?.outcome.code, view?.status, view?.next], [null, 'refused', 'node_window_unknown', 'cancelled', 'none'], error?.message);
    assert.match(view.message, /Its order record was not sent to the network\. Nothing was paid\.$/);
    // Only the page of the purchase was shown, and not the one of the order record.
    assert.equal(w.links.length, 1);
    assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);
    // Both amounts are freed once, on the saved proof that nothing was claimed.
    assert.deepEqual(w.reserved().map(({ stage, released, settlements }) => [stage, released, settlements.length]).sort(), [['anchor', true, 1], ['payment', true, 1]]);
    await Promise.allSettled(w.visits);
  });
}
