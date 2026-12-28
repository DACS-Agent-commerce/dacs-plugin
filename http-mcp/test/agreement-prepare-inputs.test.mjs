import test from 'node:test';
import assert from 'node:assert/strict';
import { linkedUser } from './helpers/flows.mjs';
import { call, isInputRejection, ok } from './helpers/overnight-acceptance-flows.mjs';
import { assertListingPayable, verifiedListingWorld } from './helpers/purchase-hold-world.mjs';
import { publishListing } from './helpers/switch-on-world.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';

test('OA-N5b prepare_purchase: short key, unknown listing, reused key and self-purchase are refused; the valid control prepares', async t => {
  const world = await verifiedListingWorld(t), { h, node, listing } = world;
  const buyer = await linkedUser(h);
  const own = fixtureListing(buyer.wallet, { listingId: 'own-listing', publicEndpoint: 'https://seller.example' });
  publishListing(h, node, buyer.wallet, own);
  const self = { listingId: own.listingId, version: 1, seller: buyer.wallet.claim };
  await assertListingPayable(world);
  await assertListingPayable({ h, listing: self });
  const args = { ...listing, idempotencyKey: 'prepare-control', protocol: 'dacs-sr2-wallet-agreement' };
  const prepare = changes => call(h, buyer, 'prepare_purchase', { ...args, ...changes });
  const saved = () => h.app.db.prepare("SELECT id FROM operations WHERE kind = 'purchase'").all().map(row => row.id);
  const recovery = () => h.app.db.prepare('SELECT operation_id FROM purchase_session_recovery').all().map(row => row.operation_id);
  assert.equal(purchasePathHeld(), true);
  assert.ok(isInputRejection(await prepare({ idempotencyKey: 'short' })));
  assert.equal((await prepare({ listingId: 'absent' })).code, 'listing_not_transactable');
  assert.equal((await prepare({ version: 2 })).code, 'listing_not_transactable');
  assert.equal((await prepare(self)).code, 'self_purchase');
  assert.deepEqual([saved(), recovery()], [[], []]);

  const first = await ok(h, buyer, 'prepare_purchase', args);
  assert.deepEqual([first.status, first.created], ['agreement_pending', true]);
  assert.equal((await prepare(self)).code, 'idempotency_conflict');
  const again = await ok(h, buyer, 'prepare_purchase', args);
  assert.deepEqual([again.operationId, again.approvalUrl, again.created], [first.operationId, first.approvalUrl, false]);
  assert.deepEqual([saved(), recovery()], [[first.operationId], [first.operationId]]);
  assert.deepEqual(node.reads.filter(name => /write|send|broadcast|confirm/i.test(name)), []);
});
