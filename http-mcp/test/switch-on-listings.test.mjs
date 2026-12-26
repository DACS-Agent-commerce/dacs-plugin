// SDK purchases on: the process's registry of verified sellers, which the client's authority reader asks. A seller is
// registered only by a transactable listing verifier result for that exact seller, read through get_listing; nothing
// is registered from a request alone, and nothing is saved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { linkedUser, tool } from './helpers/flows.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { switchOnHarness } from './helpers/switch-on-world.mjs';

const listingRequest = (seller) => ({ listingId: 'verified', version: 1, seller });

test('with the switch on and the pinned client, get_listing keeps the seller unregistered on mismatched bytes or indeterminate payment authority, and registers it once both verify', async (t) => {
  const { h, node } = await switchOnHarness(t);
  const user = await linkedUser(h);
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { listingId: 'verified' });
  const locator = fixtureLocator(`${seller.address}:${listing.listingId}:${listing.listingVersion}`);
  node.programs.set(locator, { data: { ...listing, listingVersion: 2 }, owner: seller.address });
  h.directory.add(summaryFor(listing, locator), listing);
  const { listings } = h.app.services.switchOn;
  assert.equal(listings.isRegistered(seller.claim), false, 'empty at start');
  const refused = await tool(h, user, 'get_listing', listingRequest(seller.claim));
  assert.equal(refused.transactable, false);
  assert.equal(refused.checks.find(c => c.name === 'chain-readback-equals-directory-detail').ok, false);
  assert.equal(listings.isRegistered(seller.claim), false);
  node.programs.set(locator, { data: listing, owner: seller.address });
  // The client takes the DEM rail only while the node names the approved testnet; this one names another once the Listing is read.
  const approved = node.chainIdentity;
  node.identityAfterListing = 'c'.repeat(64);
  const open = await tool(h, user, 'get_listing', listingRequest(seller.claim));
  assert.equal(open.standardReaderInput, 'chain-readback');
  assert.equal(open.checks.find(c => c.name === 'chain-readback-equals-directory-detail').ok, true);
  assert.deepEqual([open.transactable, open.disposition, open.eligibility], [false, 'indeterminate', 'not-transactable']);
  assert.match(open.checks.find(c => c.name === 'standard-reader-verified').detail, /malformed-rail-authority/);
  assert.equal(listings.isRegistered(seller.claim), false);
  Object.assign(node, { chainIdentity: approved, identityAfterListing: undefined });
  const verified = await tool(h, user, 'get_listing', listingRequest(seller.claim));
  assert.deepEqual([verified.transactable, verified.disposition, verified.eligibility], [true, 'verified', 'transactable']);
  assert.deepEqual(verified.checks.filter(c => !c.ok), []);
  assert.equal(listings.isRegistered(seller.claim), true);
});

test('a listing verifier given to createApp registers only the seller whose transactable result get_listing asked for: a result for another seller, a refused result and the request alone register nothing, and nothing is saved', async (t) => {
  const results = new Map();
  const asked = [];
  const listingVerifierFactory = () => ({
    async verify(args) {
      asked.push(args.seller);
      return results.get(args.seller);
    },
  });
  const { h } = await switchOnHarness(t, { appOptions: { listingVerifierFactory } });
  const user = await linkedUser(h);
  const [seller, other] = [createEphemeralWallet().claim, createEphemeralWallet().claim];
  const result = (named, transactable) => ({ ...listingRequest(named), transactable, disposition: 'valid', checks: [], price: { amount: '1', currency: 'DEM', amountOs: '1' },
    evidence: { chainMode: 'public-chain-read' } });
  const { listings } = h.app.services.switchOn;
  const rows = databaseRows(h.app.db);
  results.set(other, result(seller, true));
  results.set(seller, result(seller, false));
  await tool(h, user, 'get_listing', listingRequest(other));
  await tool(h, user, 'get_listing', listingRequest(seller));
  assert.deepEqual([listings.isRegistered(seller), listings.isRegistered(other)], [false, false], 'a result for another seller or a refused one registers nothing');
  results.set(seller, result(seller, true));
  await tool(h, user, 'get_listing', listingRequest(seller));
  assert.deepEqual([listings.isRegistered(seller), listings.isRegistered(other)], [true, false]);
  assert.deepEqual(asked, [other, seller, seller], 'get_listing asked the verifier given to createApp');
  assert.equal(databaseRows(h.app.db), rows, 'the registry is not saved');
});
