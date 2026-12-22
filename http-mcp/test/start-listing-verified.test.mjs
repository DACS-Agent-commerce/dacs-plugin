// With SDK purchases on, the Listing a Start response hands the wallet is only ever the one the client's listing
// verifier accepted for this purchase. Hostile Listings are seeded on the chain and directory fixtures; the node
// is a scripted double on an .invalid origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError } from '@kynesyslabs/dacs-client';
import { canonicalize } from '@kynesyslabs/dacs';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { fixtureListing, fixtureLocator, summaryFor } = await import('./fixtures/listings.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { NODE_ORIGIN, accountOf, capturedClient, clientAction, openClientService, switchOnHarness, tp1Node } = await import('./helpers/switch-on-world.mjs');

const BUYER_NONCE = 7;

function readingNode(programs) {
  const node = tp1Node();
  const fetchBlock = node.fetch;
  node.fetch = async (input, init) => {
    const locator = /^\/storage-program\/(stor-[0-9a-f]{40})$/.exec(new URL(String(input)).pathname)?.[1];
    if (locator) {
      if (!programs.has(locator)) throw new Error('Unknown storage program: ' + locator);
      node.reads.push(`storage-program ${locator}`);
      return Response.json({ success: true, ...programs.get(locator) });
    }
    if (JSON.parse(init.body).params?.[0]?.message !== 'getAddressNonce') return fetchBlock(input, init);
    node.reads.push('getAddressNonce');
    return Response.json({ result: 200, response: BUYER_NONCE });
  };
  return node;
}

function rethrowUnconfiguredPrepare(error) {
  if (error instanceof OperationError && error.code === 'dacs_protocol_unavailable' &&
      error.message === 'DACS protocol purchases are not configured on this server; nothing was prepared' &&
      error.cause === undefined && error.details === undefined) {
    throw new Error('dacs_protocol_unavailable at prepare from @kynesyslabs/dacs-client@0.1.0-alpha.1', { cause: error });
  }
  throw error;
}

/** Puts `listing` on the chain fixture under `seller` and in the directory, as published. */
function publish(h, programs, seller, listing) {
  const locator = fixtureLocator(`${seller.address}:${listing.listingId}:${listing.listingVersion}`);
  h.chain.seedStorage(locator, { data: listing, owner: seller.address });
  programs.set(locator, { data: listing, owner: seller.address, programName: 'fixture' });
  h.directory.add(summaryFor(listing, locator), listing);
  return locator;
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
  const programs = new Map();
  const { services, purchaseClientNamespace } = capturedClient();
  const { h, node } = await switchOnHarness(t, { node: readingNode(programs), origins, env: { DACS_INTENT_APPROVAL: 'on' }, appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h);
  // Without a wallet context the server refuses an Agreement purchase before it reads the Listing, so the Listing check
  // is asked of the client service the server composed.
  const service = await openClientService(h, user, services);
  const seller = createEphemeralWallet();
  assert.equal(await h.app.services.chain.getAddressNonce(user.wallet.address), BUYER_NONCE);
  for (const [label, build] of Object.entries(HOSTILE)) {
    const listing = build(seller);
    const locator = publish(h, programs, seller, listing);
    const rows = databaseRows(h.app.db);
    const refused = await service.prepare({ accountId: accountOf(h, user), listingId: listing.listingId, version: 1, seller: seller.claim, idempotencyKey: `hostile-${listing.listingId}` })
      .then(() => assert.fail(`${label}: prepared`), (error) => error);
    assert.equal(refused.code, 'listing_not_transactable', label);
    assert.ok(node.reads.includes(`storage-program ${locator}`), label);
    const { checks } = refused.details;
    assert.ok(checks.some(check => check.name === 'chain-readback-equals-directory-detail' && check.ok), label);
    assert.deepEqual(checks.filter(check => !check.ok).map(check => check.name), ['standard-reader-verified'], label);
    assert.equal(databaseRows(h.app.db), rows, `${label}: no purchase, so no Start can be issued`);
  }
  assert.deepEqual(origins.filter((origin) => ![NODE_ORIGIN, h.chain.url, h.directory.url].includes(origin)), [], 'no request left for a seller');
});

test('with the switch on, the Start response for a verified Listing carries exactly the verified bytes', async (t) => {
  const programs = new Map();
  const { h } = await switchOnHarness(t, { node: readingNode(programs), env: { DACS_INTENT_APPROVAL: 'on' } });
  const user = await linkedUser(h);
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { listingId: 'verified' });
  publish(h, programs, seller, listing);
  const { operation, approvalUrl } = await clientAction(() => h.app.services.purchases.prepare({ accountId: accountOf(h, user), listingId: 'verified', version: 1,
    seller: seller.claim, idempotencyKey: 'verified-start', protocol: 'dacs-sr2-wallet-agreement' }).catch(rethrowUnconfiguredPrepare));
  const token = new URL(approvalUrl).hash.slice(1);
  const response = await fetch(`${h.origin}/portal/api/purchase/${operation.id}/intent/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, address: user.wallet.address }) });
  assert.equal(canonicalize((await response.json()).start.listing), canonicalize(listing));
});

test("the client's refusal to prepare a DACS purchase it is not configured for is rethrown as one fixed line with the refusal as its cause, and every other failure is rethrown unchanged", () => {
  const code = 'dacs_protocol_unavailable', message = 'DACS protocol purchases are not configured on this server; nothing was prepared';
  const refusal = new OperationError(code, message);
  assert.throws(() => rethrowUnconfiguredPrepare(refusal), error => error.cause === refusal &&
    error.message === 'dacs_protocol_unavailable at prepare from @kynesyslabs/dacs-client@0.1.0-alpha.1');
  for (const other of [
    new OperationError(code, 'source-bound ' + message),
    new OperationError(code, 'DACS protocol purchases are not configured on this server; nothing was signed or sent'),
    new OperationError('different', message), new OperationError(code, message + ' again'),
    new OperationError(code, message, {}), new OperationError(code, message, undefined, { cause: refusal }),
    Object.assign(new Error(message), { code }), undefined,
  ]) {
    assert.throws(() => rethrowUnconfiguredPrepare(other), error => error === other);
  }
});
