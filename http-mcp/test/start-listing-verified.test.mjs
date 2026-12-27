// With SDK purchases on, the Listing a Start response hands the wallet is only ever the one the client's listing
// verifier accepted for this purchase. Hostile Listings are seeded on the chain and directory fixtures; the node
// is a scripted double on an .invalid origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { createReadOnlyListingVerifier } from '@kynesyslabs/dacs-client/listing/read-only';
import { canonicalize } from '@kynesyslabs/dacs';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { createStartIntents } = await import('../src/portal/start-intent.mjs');
const { DEVNET_SOURCE } = await import('../public/portal-intent/intent.mjs');
const { tp1WireProfile } = await import('../public/portal/tp1-profile.mjs');
const { PURCHASE_SERVICE_PASSIVE } = await import('../src/sdk/activation-seams.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { linkedUser, tool } = await import('./helpers/flows.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { agreementModeServer } = await import('./helpers/installed-purchases.mjs');
const { DEM_AND_UNKNOWN_RAIL, noncedNode } = await import('./helpers/purchase-hold-world.mjs');
const { NODE_ORIGIN, accountOf, capturedClient, clientAction, outsideRecovery, postJson, publishListing: publish, purchaseArgs, saveRow, switchOnHarness, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { LISTING, SELLER, admittedSessionWorld, sellerVerifier } = await import('./helpers/admitted-session.mjs');

const BUYER_NONCE = 7;
const AGREEMENT_MODE = 'dacs-sr2-wallet-agreement';

/** The scripted node, which also answers the buyer's nonce. Listings are read from its `programs`. */
function readingNode() {
  const node = tp1Node();
  const answer = node.fetch;
  node.fetch = async (input, init) => {
    if (!init?.body || JSON.parse(init.body).params?.[0]?.message !== 'getAddressNonce') return answer(input, init);
    node.reads.push('getAddressNonce');
    return Response.json({ result: 200, response: BUYER_NONCE });
  };
  return node;
}

function rethrowUnreachableSeller(error) {
  if (error instanceof OperationError && error.code === 'seller_agent_unavailable' &&
      error.message === 'no public seller agent endpoint is known for this Listing; nothing was prepared' &&
      error.cause === undefined && error.details === undefined) {
    throw new Error('seller_agent_unavailable at prepare from @kynesyslabs/dacs-client@0.1.0-alpha.3', { cause: error });
  }
  throw error;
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
  'correctly signed, but also accepting an unknown rail': (seller) => fixtureListing(seller, { listingId: 'unknown-rail', acceptedRails: DEM_AND_UNKNOWN_RAIL }),
};

test('with the switch on, a purchase whose pinned Listing is unsigned, signed by another key, or changed after signing (price raised with the old signature kept) is refused by the server before any Start response or signed request', async (t) => {
  const origins = [];
  // This session's client gets its protocol inputs from the test, so its Listing check is the only thing left to refuse.
  const { h, node, user, service } = await agreementModeServer(t, { node: readingNode(), origins, env: { DACS_INTENT_APPROVAL: 'on' } });
  const seller = createEphemeralWallet();
  assert.equal(await h.app.services.chain.getAddressNonce(user.wallet.address), BUYER_NONCE);
  for (const [label, build] of Object.entries(HOSTILE)) {
    const listing = build(seller);
    const locator = publish(h, node, seller, listing);
    const rows = databaseRows(h.app.db);
    await assert.rejects(display(h, node, seller, listing.listingId), { code: 'listing_read_unavailable', reason: 'listing_standard_invalid' }, label);
    const refused = await service.prepare({ accountId: accountOf(h, user), listingId: listing.listingId, version: 1, seller: seller.claim, idempotencyKey: `hostile-${listing.listingId}`, protocol: AGREEMENT_MODE })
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
  const { h, node } = await switchOnHarness(t, { node: readingNode(), env: { DACS_INTENT_APPROVAL: 'on' } });
  const user = await linkedUser(h);
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { listingId: 'verified', publicEndpoint: 'https://seller.example' });
  publish(h, node, seller, listing);
  const { operation, approvalUrl } = await clientAction(() => h.app.services.purchases.prepare({ accountId: accountOf(h, user), listingId: 'verified', version: 1,
    seller: seller.claim, idempotencyKey: 'verified-start', protocol: 'dacs-sr2-wallet-agreement' }).catch(rethrowUnreachableSeller));
  const token = new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
  const response = await fetch(`${h.origin}/portal/api/purchase/${operation.id}/intent/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, address: user.wallet.address }) });
  assert.equal(response.status, 200);
  assert.equal(canonicalize((await response.json()).start.listing), canonicalize(listing));
});

test('the real service refuses an indeterminate DEM rail, and the Start route returns exactly the display-verified Listing of a purchase the test supplies', async (t) => {
  // The node names another network once the Listing is read, so the DEM rail
  // is indeterminate and nothing can be prepared. The Start route gets this test's own
  // operation, whose begin has ended, so it shows how the route copies a
  // Listing, not that the service can prepare or start this purchase.
  let operation;
  const token = 'fixture-token', unused = () => assert.fail('a Start of an ended begin calls no client step');
  const started = { portalOperation(id, presented) { assert.deepEqual([id, presented], [operation.id, token]); return operation; },
    ...Object.fromEntries(['agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit'].map(name => [name, unused])) };
  const routerFactories = { agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter, portal: options => createPortalRouter({
    // The purchase below is not in the store, where the shown status is looked up.
    ...options, shownPurchase: undefined, startIntents: createStartIntents({ ...options, purchases: started, readPurchase: started.portalOperation, admittedBindingFor: unused, paidWriteFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS }), purchases: started,
  }) };
  const { h, node, user, service } = await agreementModeServer(t, { node: readingNode(), env: { DACS_INTENT_APPROVAL: 'on' }, appOptions: { routerFactories } });
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { listingId: 'verified' });
  publish(h, node, seller, listing);
  const verified = await display(h, node, seller, listing.listingId);
  assert.equal(verified.disposition, 'verified');
  const accountId = accountOf(h, user);
  const rows = databaseRows(h.app.db);
  const approved = node.chainIdentity;
  node.identityAfterListing = 'c'.repeat(64);
  await assert.rejects(service.prepare({ accountId, listingId: 'verified', version: 1,
    seller: seller.claim, idempotencyKey: 'verified-start', protocol: AGREEMENT_MODE }), error => {
    assert.equal(error.code, 'listing_not_transactable');
    assert.equal(error.details.disposition, 'indeterminate');
    const check = name => error.details.checks.find(c => c.name === name);
    assert.equal(check('chain-readback-equals-directory-detail').ok, true);
    assert.match(check('standard-reader-verified').detail, /malformed-rail-authority/);
    return true;
  });
  assert.equal(h.app.services.switchOn.listings.isRegistered(seller.claim), false);
  assert.equal(databaseRows(h.app.db), rows);
  Object.assign(node, { chainIdentity: approved, identityAfterListing: undefined });
  const open = new Date(Date.now() + 60000).toISOString();
  operation = { id: 'pur_AAAAAAAAAAAAAAAA', accountId, kind: 'purchase', status: 'agreement_rejected', expiresAt: open, handoffExpiresAt: open,
    terms: { buyer: { wallet: user.wallet.address }, seller: { claim: seller.claim }, protocol: { jobId: '1'.repeat(26), wireProfile: tp1WireProfile(), sellerTransport: { delegation: 'TEST' } } },
    state: { protocol: { listing: verified.listing, bootstrapEnd: { kind: 'failed-bootstrap', code: 'seller_rate_limited' } } } };
  const response = await fetch(`${h.origin}/portal/api/purchase/${operation.id}/intent/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, address: user.wallet.address }) });
  assert.equal(response.status, 200);
  const { start } = await response.json();
  assert.equal(JSON.stringify(start.listing), JSON.stringify(verified.listing));
  assert.equal(canonicalize(start.listing), canonicalize(listing));
});

/** The captured client whose process reader is built by `reader(service)`; buyer sessions keep the installed service. */
function clientWithReader(reader) {
  const { services, purchaseClientNamespace } = capturedClient();
  const { createPurchaseService } = purchaseClientNamespace;
  return { services, purchaseClientNamespace: { ...purchaseClientNamespace,
    createPurchaseService: options => (options.passiveOnly ? reader(createPurchaseService(options)) : createPurchaseService(options)) } };
}

const without = name => service => { const rest = { ...service }; delete rest[name]; return rest; };
const missingReader = 'sdk_part_missing: P19';
const READER_MISSING = {
  'cannot be built': () => { throw new TypeError('no passive reader'); },
  ...Object.fromEntries(PURCHASE_SERVICE_PASSIVE.map(name => [`has no ${name}`, without(name)])),
};

for (const [label, reader] of Object.entries(READER_MISSING)) test(`an otherwise transactable result cannot create or replay an unusable approval without a complete passive service: the reader ${label}`, async t => {
  const seller = createEphemeralWallet();
  const listingVerifierFactory = () => ({ verify: async args => ({ ...args, seller: seller.claim, transactable: true }) });
  const notConfigured = { code: 'not_configured', message: missingReader };
  const { h, user, service } = await agreementModeServer(t, { captured: clientWithReader(reader), appOptions: { listingVerifierFactory }, refused: error => error.code === notConfigured.code && error.message === notConfigured.message });
  const rows = databaseRows(h.app.db);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(service.prepare({ accountId: accountOf(h, user), listingId: 'verified', version: 1,
      seller: seller.claim, idempotencyKey: 'verified-retry', protocol: AGREEMENT_MODE }), notConfigured);
    assert.equal(databaseRows(h.app.db), rows);
  }
  assert.equal(h.app.services.switchOn.listings.isRegistered(seller.claim), true);
  // The client as the server composes it asks the same verifier, whose answer carries no Listing the client can sell from.
  const { h: shipped } = await switchOnHarness(t, { appOptions: { listingVerifierFactory } }), buyer = await linkedUser(shipped), before = databaseRows(shipped.app.db);
  const reply = await tool(shipped, buyer, 'prepare_purchase', { listingId: 'verified', version: 1, seller: seller.claim, idempotencyKey: 'verified-retry', protocol: AGREEMENT_MODE });
  assert.equal(reply.error, 'listing_not_dacs_protocol');
  assert.equal(databaseRows(shipped.app.db), before);
  assert.equal(shipped.app.services.switchOn.listings.isRegistered(seller.claim), true);
});

/** The client's prepare arguments for the fixture seller's Listing. */
const newPurchase = (h, user, idempotencyKey) => ({ accountId: accountOf(h, user), listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, idempotencyKey, protocol: AGREEMENT_MODE });

test('with the passive reader there, a verified new purchase passes the reader check once the hold is lifted: it is saved with its Agreement pending and its link opens', async t => {
  const { h, user, service } = await agreementModeServer(t, { node: noncedNode(), appOptions: { listingVerifierFactory: sellerVerifier } });
  const { operation, approvalUrl } = await service.prepare(newPurchase(h, user, 'reader-there'));
  assert.equal(operation.status, 'agreement_pending');
  const token = new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
  const { purchases } = h.app.services;
  const opened = purchases.portalOperation(operation.id, token);
  assert.equal(opened.id, operation.id);
  assert.equal(typeof purchases.portalEvidence(opened), 'object');
  assert.deepEqual(h.app.db.prepare('SELECT operation_id AS id, state, revision FROM purchase_session_recovery').all().map((row) => ({ ...row })), [{ id: operation.id, state: 'active', revision: 1 }],
    'preparing saves the one recovery row of this purchase');
});

for (const present of [true, false]) test(`prepare replays a retained purchase and its own link before verification, while MCP ${present ? 'shows it through the passive reader' : 'refuses without the passive reader'}`, async t => {
  const { purchaseClientNamespace } = clientWithReader(present ? service => service : without('portalEvidence'));
  const { h, node } = await switchOnHarness(t, { node: readingNode(), env: { DACS_INTENT_APPROVAL: 'on' }, appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h), accountId = accountOf(h, user), wallet = user.wallet.address;
  const seller = createEphemeralWallet();
  const listing = fixtureListing(seller, { listingId: 'retained' });
  publish(h, node, seller, listing);
  const verified = await display(h, node, seller, listing.listingId);
  assert.equal(verified.disposition, 'verified');
  const request = { listingId: listing.listingId, version: 1, seller: seller.claim, protocol: AGREEMENT_MODE };
  const idempotencyKey = 'retained-start', jobId = '2'.repeat(26);
  const { ops, purchases, switchOn } = h.app.services;
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const { terms } = purchaseArgs(h, user, { jobId });
  const { operation, handoffToken } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey,
    request: { ...request, wallet }, status: 'agreement_pending', expiresAt, termsHash: 'retained',
    terms: { ...terms, seller: { ...terms.seller, claim: seller.claim }, protocol: { ...terms.protocol, transportBinding: { source: DEVNET_SOURCE } } },
    state: { protocol: { stage: 'identity', listing: verified.listing } } });
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(expiresAt, jobId, operation.id);
  saveRow(h, { operationId: operation.id, accountId, wallet });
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
  if (present) assert.deepEqual([reply.error, reply.created, reply.operationId, reply.approvalUrl], [undefined, false, operation.id, replay.approvalUrl]);
  else {
    assert.deepEqual([reply.error, reply.approvalUrl], ['not_configured', undefined]);
    assert.match(reply.message, /"sdk_part_missing: P19"/);
  }
  assert.equal(switchOn.listings.isRegistered(seller.claim), false);
  assert.equal(databaseRows(h.app.db), rows);
  // This purchase has another protocol profile, so a Start refuses it before any order step: nothing is saved.
  const answer = await postJson(h, '/portal/api/purchase/' + operation.id + '/intent/start', { token, address: wallet });
  assert.deepEqual([answer.status, answer.body.error], [409, 'intent_unsupported']);
  assert.equal(answer.body.start, undefined);
  assert.equal(databaseRows(h.app.db), rows);
  // The identity step is a new order step: the seller gate's fresh check of the saved Listing refuses it before the client. Its recovery row was saved with it, so nothing is saved.
  const others = outsideRecovery(h);
  await assert.rejects(purchases.agreementIdentity({ operationId: operation.id, token, address: wallet }), { code: 'listing_not_transactable' });
  assert.deepEqual(outsideRecovery(h), others);
  assert.equal(databaseRows(h.app.db), rows);
});

// This session's client gets its protocol inputs from the test. Its Listing check is the session's own.
test('with the passive reader present one new purchase is created with its approval link and the same request returns the same purchase and link, and without the reader that request is refused and changes no row', async t => {
  for (const missing of [undefined, 'portalEvidence']) {
    const { h, user, service } = await agreementModeServer(t, { node: noncedNode(), captured: clientWithReader(missing ? without(missing) : reader => reader),
      appOptions: { listingVerifierFactory: sellerVerifier } });
    const args = newPurchase(h, user, 'new-purchase');
    const saved = () => h.app.db.prepare("SELECT id FROM operations WHERE kind = 'purchase'").all().map(({ id }) => id);
    const before = databaseRows(h.app.db);
    if (missing) {
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(service.prepare(args), { code: 'not_configured', message: missingReader });
        assert.equal(databaseRows(h.app.db), before);
      }
      continue;
    }
    const first = await service.prepare(args), { id } = first.operation;
    assert.equal(first.created, true);
    assert.deepEqual(saved(), [id]);
    const { purchases } = h.app.services, link = new URL(first.approvalUrl);
    assert.equal(link.pathname, '/portal/purchase/' + id);
    const opened = purchases.portalOperation(id, new URLSearchParams(link.hash.slice(1)).get('t'));
    assert.deepEqual([opened.id, opened.status], [id, 'agreement_pending'], 'the link opens the purchase');
    assert.equal(purchases.portalEvidence(opened).actionable, true);
    const rows = databaseRows(h.app.db), again = await service.prepare(args);
    assert.deepEqual([again.created, again.operation.id, again.approvalUrl], [false, id, first.approvalUrl]);
    assert.deepEqual(saved(), [id]);
    assert.equal(databaseRows(h.app.db), rows);
  }
});

/** Asks the facade for one new Agreement purchase; resolves its answer, or its refusal and the unchanged rows. The request signs and sends nothing. */
async function newAgreement(t, missing) {
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: clientWithReader(missing ? without(missing) : service => service).purchaseClientNamespace } });
  const buyer = await world.linkBuyer(), rows = databaseRows(world.h.app.db);
  const outcome = await world.h.app.services.purchases.prepare(world.prepareArgs(buyer)).catch(error => error);
  assert.equal(world.verifierCalls.length, 1, 'the Listing was verified once for the new purchase');
  assert.equal(world.captured.passive.length, 1, 'the check built the one passive reader');
  assert.deepEqual([world.counters.walletRequests, world.counters.sellerRequests, world.counters.writes], [0, 0, {}]);
  return { outcome, saved: databaseRows(world.h.app.db) !== rows };
}

test("with the passive reader present a new purchase passes the passive service check and is prepared by the server's own session", async t => {
  const { outcome, saved } = await newAgreement(t);
  assert.deepEqual([outcome.created, outcome.operation?.status, saved], [true, 'agreement_pending', true]);
});

test("without the passive reader the same new purchase is refused before the client's next check", async t => {
  const { outcome, saved } = await newAgreement(t, 'portalEvidence');
  assert.deepEqual([outcome.code, outcome.message, saved], ['not_configured', missingReader, false]);
});

test("the client's refusal to prepare a purchase from a seller with no public address is rethrown as one fixed line with the refusal as its cause, and every other failure is rethrown unchanged", () => {
  const code = 'seller_agent_unavailable', message = 'no public seller agent endpoint is known for this Listing; nothing was prepared';
  const refusal = new OperationError(code, message);
  assert.throws(() => rethrowUnreachableSeller(refusal), error => error.cause === refusal &&
    error.message === 'seller_agent_unavailable at prepare from @kynesyslabs/dacs-client@0.1.0-alpha.3');
  for (const other of [
    new OperationError(code, 'the seller agent endpoint needs a declared seller transport to authenticate requests; nothing was prepared'),
    new OperationError(code, 'no seller agent endpoint is known for this seller; nothing was signed or paid'),
    new OperationError('different', message), new OperationError(code, message + ' again'),
    new OperationError(code, message, {}), new OperationError(code, message, undefined, { cause: refusal }),
    Object.assign(new Error(message), { code }), undefined,
  ]) {
    assert.throws(() => rethrowUnreachableSeller(other), error => error === other);
  }
});
