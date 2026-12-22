// With SDK purchases on, the Listing a Start response hands the wallet is only ever the one the client's listing
// verifier accepted for this purchase. Hostile Listings are seeded on the chain and directory fixtures; the node
// is a scripted double on an .invalid origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadOnlyListingVerifier } from '@kynesyslabs/dacs-client/listing/read-only';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { FIXTURE_PROFILE } from '../public/portal-intent/intent.mjs';
import { canonicalize } from '@kynesyslabs/dacs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { linkedUser, tool } from './helpers/flows.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { NODE_ORIGIN, accountOf, postJson, switchOnHarness } from './helpers/switch-on-world.mjs';

/** Puts `listing` on the chain fixture under `seller` and in the directory, as published. */
function publish(h, node, seller, listing) {
  const locator = fixtureLocator(`${seller.address}:${listing.listingId}:${listing.listingVersion}`);
  node.programs.set(locator, { data: listing, owner: seller.address });
  h.directory.add(summaryFor(listing, locator), listing);
}

// The installed display verifier checks the signed bytes independently. Its
// PA-1 display snapshot cannot authorize a purchase.
function display(h, node, seller, listingId) {
  return createReadOnlyListingVerifier({ directoryOrigin: h.directory.url, rpcUrl: NODE_ORIGIN, network: 'testnet',
    pinnedIdentity: node.chainIdentity, chainFetchImpl: node.fetch }).verify({ seller: seller.claim, listingId, version: 1 });
}

// Each hostile Listing names `seller` as its signer.
const HOSTILE = {
  unsigned: (seller) => {
    const listing = fixtureListing(seller, { listingId: 'unsigned' });
    delete listing.signature;
    return listing;
  },
  'signed by another key': (seller) => {
    const other = fixtureListing(createEphemeralWallet(), { listingId: 'other-key' });
    return { ...other, seller: fixtureListing(seller, { listingId: 'other-key' }).seller, signature: { ...other.signature, signer: seller.claim } };
  },
  'changed after signing': (seller) => {
    const listing = fixtureListing(seller, { listingId: 'price-raised' });
    return { ...listing, pricing: { kind: 'fixed', price: { amount: '250', currency: 'DEM' } } };
  },
};

test('with the switch on, a purchase whose pinned Listing is unsigned, signed by another key, or changed after signing (price raised with the old signature kept) is refused by the server before any Start response or signed request', async (t) => {
  const origins = [];
  const { h, node } = await switchOnHarness(t, { origins, env: { DACS_INTENT_APPROVAL: 'on' } });
  const user = await linkedUser(h);
  const seller = createEphemeralWallet();
  for (const [label, build] of Object.entries(HOSTILE)) {
    const listing = build(seller);
    publish(h, node, seller, listing);
    const rows = databaseRows(h.app.db);
    await assert.rejects(display(h, node, seller, listing.listingId), { code: 'listing_read_unavailable', reason: 'listing_standard_invalid' }, label);
    const prepared = await tool(h, user, 'prepare_purchase', { listingId: listing.listingId, version: 1, seller: seller.claim, idempotencyKey: `hostile-${listing.listingId}` });
    assert.equal(prepared.error, 'listing_not_transactable', `${label}: refused`);
    assert.equal(databaseRows(h.app.db), rows, `${label}: no purchase, so no Start can be issued`);
  }
  assert.deepEqual(origins.filter((origin) => ![NODE_ORIGIN, h.chain.url, h.directory.url].includes(origin)), [], 'no request left for a seller');
});

test('the real service refuses an indeterminate DEM rail, and the Start route returns exactly the display-verified Listing of a purchase the test supplies', async (t) => {
  // The host has no passive reader. The Start route gets this test's own
  // operation and purchase methods, so it shows how the route copies a
  // Listing, not that the service can prepare or start this purchase.
  let operation;
  const token = 'fixture-token';
  const routerFactories = { agreementCreate: createAgreementCreateRouter, portal: options => createPortalRouter({
    ...options, startIntents: undefined, purchases: {
      portalOperation(id, presented) { assert.deepEqual([id, presented], [operation.id, token]); return operation; },
      async agreementIdentity(args) { assert.equal(args.address, operation.terms.buyer.wallet); return { operation }; },
      portalEvidence: () => ({}),
    },
  }) };
  const { h, node } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' }, appOptions: { routerFactories } });
  const user = await linkedUser(h);
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { listingId: 'verified' });
  publish(h, node, seller, listing);
  const verified = await display(h, node, seller, listing.listingId);
  assert.equal(verified.disposition, 'verified');
  const accountId = accountOf(h, user);
  const rows = databaseRows(h.app.db);
  await assert.rejects(h.app.services.purchases.prepare({ accountId, listingId: 'verified', version: 1,
    seller: seller.claim, idempotencyKey: 'verified-start' }), error => {
    assert.equal(error.code, 'listing_not_transactable');
    assert.equal(error.details.disposition, 'indeterminate');
    const check = name => error.details.checks.find(c => c.name === name);
    assert.equal(check('chain-readback-equals-directory-detail').ok, true);
    assert.match(check('standard-reader-verified').detail, /malformed-rail-authority/);
    return true;
  });
  assert.equal(h.app.services.switchOn.listings.isRegistered(seller.claim), false);
  assert.equal(databaseRows(h.app.db), rows);
  operation = { id: 'pur_AAAAAAAAAAAAAAAA', accountId, status: 'agreement_pending', expiresAt: new Date(Date.now() + 60000).toISOString(),
    terms: { buyer: { wallet: user.wallet.address }, seller: { claim: seller.claim }, domain: { mode: 'simulated-fixture' },
      protocol: { profile: FIXTURE_PROFILE, jobId: '1'.repeat(26) } },
    state: { protocol: { listing: verified.listing, identity: { bundle: {} } } } };
  const response = await fetch(`${h.origin}/portal/api/purchase/${operation.id}/intent/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, address: user.wallet.address }) });
  assert.equal(response.status, 200);
  assert.equal(canonicalize((await response.json()).start.listing), canonicalize(listing));
});

test('an otherwise transactable result cannot create or replay an unusable approval while P19 is absent', async t => {
  const seller = createEphemeralWallet();
  const listingVerifierFactory = () => ({ verify: async args => ({ ...args, seller: seller.claim, transactable: true }) });
  const { h } = await switchOnHarness(t, { appOptions: { listingVerifierFactory } });
  const user = await linkedUser(h);
  const rows = databaseRows(h.app.db);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(h.app.services.purchases.prepare({ accountId: accountOf(h, user), listingId: 'verified', version: 1,
      seller: seller.claim, idempotencyKey: 'verified-retry' }), { code: 'not_configured', message: 'sdk_part_missing: P19' });
    assert.equal(databaseRows(h.app.db), rows);
  }
  const reply = await tool(h, user, 'prepare_purchase', { listingId: 'verified', version: 1, seller: seller.claim, idempotencyKey: 'verified-retry' });
  assert.equal(reply.error, 'not_configured');
  assert.equal(databaseRows(h.app.db), rows);
  assert.equal(h.app.services.switchOn.listings.isRegistered(seller.claim), true);
});

test('prepare replays a retained purchase and its own link before verification, while MCP and Start still require P19', async t => {
  const { h, node } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const user = await linkedUser(h), accountId = accountOf(h, user), wallet = user.wallet.address;
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { listingId: 'retained' });
  publish(h, node, seller, listing);
  const verified = await display(h, node, seller, listing.listingId);
  assert.equal(verified.disposition, 'verified');
  const request = { listingId: listing.listingId, version: 1, seller: seller.claim };
  const idempotencyKey = 'retained-start', jobId = '2'.repeat(26);
  const { ops, purchases, switchOn } = h.app.services;
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const { operation, handoffToken } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey,
    request: { ...request, wallet }, status: 'agreement_pending', expiresAt, termsHash: 'retained',
    terms: { buyer: { accountId, wallet }, seller: { claim: seller.claim }, protocol: { jobId } },
    state: { protocol: { stage: 'identity', listing: verified.listing } } });
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(expiresAt, jobId, operation.id);
  const rows = databaseRows(h.app.db);
  const args = { ...request, idempotencyKey };
  const replay = await purchases.prepare({ accountId, ...args });
  assert.equal(replay.created, false);
  assert.equal(replay.verification, null);
  assert.equal(replay.operation.id, operation.id);
  assert.equal(canonicalize(replay.operation.state.protocol.listing), canonicalize(listing));
  const link = new URL(replay.approvalUrl);
  assert.equal(link.pathname, '/portal/purchase/' + operation.id);
  const token = new URLSearchParams(link.hash.slice(1)).get('t');
  assert.equal(token, handoffToken);
  assert.equal(ops.getByHandoff(operation.id, token).accountId, accountId);
  await assert.rejects(purchases.prepare({ accountId, ...args, version: 2 }), { code: 'idempotency_conflict' });
  const reply = await tool(h, user, 'prepare_purchase', args);
  assert.equal(reply.error, 'not_configured');
  assert.equal(reply.approvalUrl, undefined);
  const answer = await postJson(h, '/portal/api/purchase/' + operation.id + '/intent/start', { token, address: wallet });
  assert.deepEqual([answer.status, answer.body.error, answer.body.message], [503, 'not_configured', 'sdk_part_missing: P19']);
  assert.equal(answer.body.start, undefined);
  assert.equal(switchOn.listings.isRegistered(seller.claim), false);
  assert.equal(databaseRows(h.app.db), rows);
});
