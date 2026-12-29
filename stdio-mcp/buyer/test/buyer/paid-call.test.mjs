import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, DAY } from '../helpers/pay-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');

test('a local interruption after verified payment keeps the paid message and the saved debits', async t => {
  const world = await createPayWorld(t, { sellerPaymentAnswer() { throw new Error('no reply'); } });
  world.on('reconciliation.run', run => {
    if (world.newest()?.status !== 'settled_verified') return run();
    world.advance(31 * DAY);
    throw new OperationError('journal_locked', 'journal locked');
  });
  const call = await connectTools(t, createBuyerServer({
    buyer: world.buyer, directoryClient: { search: assert.fail }, getListing: assert.fail, projectListing: assert.fail,
  }), { timeout: 120_000 });
  const result = await call('dacs_buy', world.requestOf()), view = result.structuredContent;
  assert.equal(result.isError, false);
  assert.deepEqual(JSON.parse(result.content[0].text), view);
  assert.equal(view.status, 'settled_verified');
  assert.equal(world.readers.linkEnded(view.purchaseId), true);
  assert.deepEqual((await world.saved(view.purchaseId)).held, ['anchor', 'payment']);
  assert.deepEqual([world.count('service.nativePaymentLane'), world.node.broadcasts], [1, 2]);
  assert.equal(view.message, 'This order is paid. This call could not finish. Do not pay again.');
});
