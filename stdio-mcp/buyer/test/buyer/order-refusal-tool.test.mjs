import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';

test('The purchase tool returns the fixed sentence for an unreadable order store', async t => {
  const { connectTools, expectResult } = await import('../helpers/tool-client.mjs');
  const { createBuyerServer } = await import('../../src/server.mjs');
  const { OperationError } = await import('@kynesyslabs/dacs-client');
  const world = await createPayWorld(t, { serviceMethods: { acknowledgePaidOrders: assert.fail } });
  world.on('service.prepare', () => { throw new OperationError('open_paid_order_unknown', 'private store detail'); });
  const call = await connectTools(t, createBuyerServer({
    buyer: world.buyer, directoryClient: { search: () => assert.fail('search') },
    getListing: () => assert.fail('getListing'), projectListing: () => assert.fail('projectListing'),
  }));
  expectResult(await call('dacs_buy', world.requestOf()), {
    code: 'open_paid_order_unknown', message: 'Open orders could not be read. The purchase cannot continue.',
  }, true);
  assert.deepEqual([world.newest(), world.pages.length, world.ledger.keyedAll(), world.count('wallet.request'), world.node.broadcasts], [null, 0, [], 0, 0]);
});
