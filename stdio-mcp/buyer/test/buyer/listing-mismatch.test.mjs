import assert from 'node:assert/strict';
import test from 'node:test';
import { createFactoryWorld } from '../helpers/factory-world.mjs';
import { expectResult } from '../helpers/tool-client.mjs';

const { createShownListing } = await import('../helpers/shown-listing.mjs');

test('two directory rows of one Listing give the buyer a next step before approval when they differ, and count as one when they are identical', async t => {
  const market = createShownListing();
  const world = await createFactoryWorld(t, { directory: market.directory, chain: market.chain, answer: () => 'deny' });
  market.attach(world);
  const call = await world.serverTools();
  market.show({ rows: [{}, { title: 'Another title' }] });
  const before = world.effects();
  expectResult(await call('dacs_buy', world.request), {
    code: 'listing_mismatch',
    message: 'The Listing appears twice in the directory, nothing was bought, try again later.',
  }, true);
  assert.deepEqual([world.effects(), world.links.length, world.reserved()], [before, 0, []]);
  market.show({ rows: [{}, {}] });
  assert.equal((await call('dacs_buy', world.request)).structuredContent.outcome.code, 'approval_declined');
  assert.equal(world.links.length, 1);
});
