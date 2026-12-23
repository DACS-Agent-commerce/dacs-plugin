// Isolated child test for signed-offer prepare, internal connector scoping and
// pre-dispatch resolver isolation with the purchase hold lifted. Positive begin
// dispatch through invokeBuyerBegin is left out here because purchase-recovery
// omits the two private begin actions from GATED_EFFECTS (reported separately).
// No static app, test-world or client-root imports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { installSellerConnectorHooks } from './seller-connector-scope.mjs';

const connectorScope = await installSellerConnectorHooks();
await import('./lift-purchase-hold.mjs');

const SWITCH_ON_URL = new URL('../../src/sdk/switch-on.mjs', import.meta.url).href;
const observerKey = '__sellerOfferObserver';
const capturedResolvers = [];
let endpointProofCalls = 0;

const observerHooks = registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url !== SWITCH_ON_URL) return loaded;
    let source = String(loaded.source);
    const resolverLine = 'const delegatedCommandsFor = createDelegatedCommandsFor({ record, ops, accounts, isCurrent: key.current, readVerifiedSeller, isBuyerRecovery });';
    const proofLine = 'endpointProofFor,';
    assert.equal(source.split(resolverLine).length, 2, 'one resolver construction site');
    assert.equal(source.split(proofLine).length, 2, 'one endpointProofFor site');
    source = source.replace(
      resolverLine,
      () => `const delegatedCommandsFor = globalThis.${observerKey}.recordResolver(createDelegatedCommandsFor({ record, ops, accounts, isCurrent: key.current, readVerifiedSeller, isBuyerRecovery }));`,
    );
    source = source.replace(
      proofLine,
      () => `endpointProofFor: globalThis.${observerKey}.wrapEndpointProof(endpointProofFor),`,
    );
    return { ...loaded, source };
  },
});

globalThis[observerKey] = {
  recordResolver(resolver) {
    capturedResolvers.push(resolver);
    return resolver;
  },
  wrapEndpointProof(fn) {
    return function observedEndpointProof(...args) {
      endpointProofCalls += 1;
      return fn(...args);
    };
  },
};

const { contentHash } = await import('@kynesyslabs/dacs');
const installedClient = await import('@kynesyslabs/dacs-client');
const { CREATE_STORAGE_RESERVE_OS, OFFLINE_AGREEMENT_MODE, PAID_WRITE_FEE_CEILING_OS } = installedClient;
const { purchasePathHeld } = await import('../../src/sdk/purchase-hold.mjs');
const { DECLARATIONS, admittedSessionWorld } = await import('./admitted-session.mjs');
const { startDelegatedSellerFixture } = await import('./delegated-seller-fixture.mjs');
const { DEFAULT_NODE_BALANCE_OS, DEFAULT_NODE_FEES, tp1Node } = await import('./switch-on-world.mjs');
const { createEphemeralWallet } = await import('../fixtures/wallet.mjs');

test('a paid prepare with a signed fixture offer pins that seller and keeps the resolver empty before begin dispatch', async (t) => {
  assert.equal(purchasePathHeld(), false, 'child process lifts the purchase hold');
  let world = null;
  let fixture = null;
  const cleanupErrors = [];
  try {
    // Fund node double beyond price + both quoted fees + CREATE_STORAGE_RESERVE_OS, within the fee ceiling.
    const quotedFeeOs = BigInt(DEFAULT_NODE_FEES.networkFee + DEFAULT_NODE_FEES.rpcFee) * 1_000_000_000n;
    const expectedFeesOs = 2n * quotedFeeOs + BigInt(CREATE_STORAGE_RESERVE_OS);
    assert.ok(expectedFeesOs <= BigInt(PAID_WRITE_FEE_CEILING_OS), 'quoted fees plus storage reserve fit the fee ceiling');
    const node = tp1Node({ balanceOs: DEFAULT_NODE_BALANCE_OS, fees: DEFAULT_NODE_FEES });

    world = await admittedSessionWorld(t, { node });
    const buyer = await world.linkBuyer();
    const { accountId, wallet } = buyer;

    fixture = await startDelegatedSellerFixture(t, {
      clock: () => Date.now(),
      signBuyerMessage: buyer.signBuyerMessage,
    });
    const priceOs = BigInt(Math.round(Number(fixture.listing.pricing.price.amount) * 1e9));
    assert.ok(BigInt(DEFAULT_NODE_BALANCE_OS) > priceOs + expectedFeesOs, 'fake node balance exceeds price plus fees and reserve');

    // Bind the connector hook once before prepare; a second bind must fail.
    connectorScope.bind({ resolveHost: fixture.resolveHost, request: fixture.request });
    assert.throws(
      () => connectorScope.bind({ resolveHost: fixture.resolveHost, request: fixture.request }),
      /already bound/,
      'second bind on the connector scope must fail',
    );

    const baseline = {
      nodeWrites: node.writes.length,
      walletRequests: world.counters.walletRequests,
      sellerRequests: world.counters.sellerRequests,
      fixtureCounts: fixture.counts(),
    };
    assert.deepEqual(baseline.fixtureCounts, {
      authenticatedRequests: 0,
      otherRequests: 0,
      firstBytes: 0,
      buyerProofSignatures: 0,
      sellerAnswerSignatures: 0,
    });

    // Reject a mismatched signer before registering the real offer.
    const stranger = createEphemeralWallet();
    await assert.rejects(
      world.openSession(buyer, { offer: { listing: fixture.listing, seller: stranger.claim, payee: stranger.address } }),
      TypeError,
      'mismatched offer signer must be rejected',
    );

    // Prepare with the fixture's freshly signed Listing offer.
    const offer = { listing: fixture.listing, seller: fixture.sellerClaim, payee: fixture.sellerWallet };
    const { prepared, approvalUrl } = await world.openSession(buyer, { offer });

    assert.equal(prepared.status, 'agreement_pending');
    assert.deepEqual(DECLARATIONS.filter((name) => !prepared.terms.protocol[name]), [], 'all native declarations present');
    assert.equal(prepared.terms.seller.claim, fixture.sellerClaim);
    assert.equal(prepared.terms.seller.payee, fixture.sellerWallet);
    assert.equal(prepared.terms.listing.listingId, fixture.listing.listingId);
    assert.equal(prepared.terms.listing.version, fixture.listing.listingVersion);
    assert.equal(prepared.terms.listing.contentHash, contentHash(fixture.listing));
    assert.equal(prepared.terms.protocol.sellerAgent, fixture.origin);

    const parsedUrl = new URL(approvalUrl);
    assert.equal(parsedUrl.pathname, `/portal/purchase/${prepared.id}`);
    const token = new URLSearchParams(parsedUrl.hash.slice(1)).get('t');
    assert.ok(token && token.length > 0, 'approval URL fragment carries handoff token');

    // Verify captured service identity, empty pre-dispatch resolver, and zero seller/wallet/write effects.
    const service = world.sessionService(accountId, wallet);
    assert.ok(service, 'captured session service exists for the prepared buyer');
    assert.equal(world.verifierCalls.some((call) => call.fresh === true), false, 'no fresh verify before dispatch');
    assert.equal(capturedResolvers.length, 1, 'one buyer resolver created');
    assert.equal(capturedResolvers[0](prepared), undefined, 'resolver returns undefined before gate dispatch');
    assert.equal(connectorScope.calls().other, 0, 'zero connector constructions outside protocol-purchases');
    assert.equal(world.captured.protocols.length, 1, 'one active session protocol constructed');
    assert.equal(connectorScope.calls().protocol, world.captured.protocols.length + world.captured.passive.length);
    assert.equal(endpointProofCalls, 0, 'zero endpoint-proof callback invocations');
    assert.deepEqual(fixture.counts(), baseline.fixtureCounts, 'zero seller requests, bytes or signatures during prepare');
    assert.deepEqual(fixture.otherRequests(), [], 'zero discovery GETs');
    assert.equal(node.writes.length, baseline.nodeWrites, 'zero node writes');
    assert.equal(world.counters.walletRequests, baseline.walletRequests, 'zero wallet transaction requests');
    assert.equal(world.counters.sellerRequests, baseline.sellerRequests, 'zero direct seller fetches');

    // A second offer in the same world must be refused, and preparing the same
    // Listing id/version under a different seller refuses listing_not_transactable.
    await assert.rejects(
      world.openSession(buyer, { offer }),
      /already registered an offer/,
      'second offer registration in the same world must fail',
    );
    const otherBuyer = await world.linkBuyer();
    await assert.rejects(
      world.h.app.services.purchases.prepare({
        accountId: otherBuyer.accountId,
        listingId: fixture.listing.listingId,
        version: fixture.listing.listingVersion,
        seller: stranger.claim,
        idempotencyKey: 'wrong-seller-for-offer',
        walletAddress: otherBuyer.wallet,
        protocol: OFFLINE_AGREEMENT_MODE,
      }),
      { code: 'listing_not_transactable' },
      'same Listing id/version with another seller must refuse listing_not_transactable',
    );
  } finally {
    try {
      await world?.close();
    } catch (error) {
      cleanupErrors.push(error);
    } finally {
      try {
        await fixture?.close();
      } catch (error) {
        cleanupErrors.push(error);
      } finally {
        try {
          connectorScope.close();
          assert.throws(
            () => connectorScope.bind({ resolveHost: async () => [], request: () => {} }),
            /closed/,
            'closed connector scope refuses bind',
          );
        } catch (error) {
          cleanupErrors.push(error);
        } finally {
          observerHooks.deregister();
          delete globalThis[observerKey];
        }
      }
    }
  }
  if (cleanupErrors.length > 0) throw cleanupErrors[0];
});
