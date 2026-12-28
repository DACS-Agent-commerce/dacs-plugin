// As in the rail authority check in start.test.mjs, Start uses only the terms saved and shown.
// The seller can still accept that Listing while a fresh buyer read gives different terms.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, LISTING_ID, PRICE_OS, SELLER, START } from '../helpers/pay-world.mjs';
import { createListingVerifierDouble } from '../helpers/listing-verifier.mjs';
import { signedListing } from '../helpers/start-seller.mjs';
import { NOTHING, ONE_CREATE, REFUSAL, sentOf } from '../helpers/start-checks.mjs';

const { contentHash, purchaseApprovalChallengeText } = await import('@kynesyslabs/dacs-client');
const rail = 'demos-native:DEM', payee = SELLER.address;
const changes = {
  'rail authority'(world) {
    assert.equal(world.rail.authorityBasis, 'pa1-in-code');
    world.rail.authorityBasis = 'pa2';
  },
  'payment rail'(world, listing) {
    const pipeline = structuredClone(listing.pipeline), payment = pipeline.find(step => step.kind === 'pay-dem');
    assert.equal(payment.parameters.rail, rail);
    payment.parameters.rail = 'other:DEM';
    const changed = signedListing(SELLER, { listingId: LISTING_ID, origin: listing.seller.publicEndpoint, now: START, changes: { pipeline } });
    assert.notEqual(contentHash(changed), contentHash(listing));
    return { listing: changed };
  },
  payee(world) {
    assert.notEqual(world.address, payee);
    return { payee: world.address };
  },
};

async function purchase(t, change, refuses) {
  let approved, current, reads = 0, firstStart = true;
  const world = await createPayWorld(t, { answer(page, given) {
    if (page.kind !== 'start' || !firstStart) return 'approve';
    firstStart = false;
    assert.deepEqual([given.count('host.getListing'), given.count('lane.reserveForPurchase'), given.effects().sellerRequests], [1, 0, 0]);
    const listing = given.listings.get(LISTING_ID);
    approved = { listingId: LISTING_ID, version: 1, contentHash: contentHash(listing) };
    const updated = change(given, listing);
    // The seller keeps its own copy. Both buyer readers now see the current Listing.
    current = updated?.listing ?? listing;
    given.on('host.getListing', async run => ({ ...await run(), contentHash: contentHash(current) }));
    const verifier = createListingVerifierDouble({ listing: current, payee: updated?.payee ?? payee });
    given.verifierState.override = ({ listingId, version, seller }) => {
      reads++;
      return verifier.verify({ listingId, version, seller, fresh: true });
    };
    return 'approve';
  } });
  if (refuses) world.seller.refuse('begin', REFUSAL);
  const answer = await world.buy(), operation = world.newest();
  assert.ifError(world.pages[0]?.error);
  assert.equal(answer.code, null, answer.message);
  assert.ok(approved);
  const { id, terms, state: { protocol } } = operation, saved = await world.saved(id);
  const messages = world.argsOf('wallet.request').map(([request]) => request).filter(request => request.method === 'sign').map(request => request.params[0]);
  const proof = JSON.parse(messages[0].slice(messages[0].indexOf('{')));
  assert.deepEqual([proof.listingPin, proof.seller, proof.jobId], [approved, SELLER.claim, terms.protocol.jobId]);
  assert.equal(messages[0], protocol.sessionBegin.buyerProofMessage);
  if (approved.contentHash !== contentHash(current)) assert.ok(!messages[0].includes(contentHash(current)));
  const first = JSON.parse(saved.approval1.binding);
  assert.deepEqual([first.listingPin, first.agreement.rail, first.agreement.payee, first.agreement.priceOs], [approved, rail, payee, String(PRICE_OS)]);
  assert.equal(world.count('lane.reserveForPurchase'), 1);
  return { world, saved, operation, messages, approved, reads, view: answer.value };
}

for (const [field, change] of Object.entries(changes)) {
  test(`Start uses the approved Listing when the ${field} changes and the seller declines`, async t => {
    const { world, operation, saved, view, messages } = await purchase(t, change, true), effects = world.effects();
    assert.equal(saved.approval1.closed, true, JSON.stringify([operation.status, view?.outcome]));
    assert.deepEqual([view.status, view.outcome.code, world.seller.requests], ['cancelled', 'buyer_operation_refused', ['begin']]);
    assert.deepEqual([effects.pages, messages.length, sentOf(effects), world.node.included], [1, 1, NOTHING, []]);
    assert.deepEqual(saved.debits.map(row => [row.stage, row.released, row.settlements.length]).sort(), [['anchor', true, 1], ['payment', true, 1]]);
    assert.deepEqual([saved.held, world.count('lane.releaseUnsentStart'), saved.approval2], [[], 1, null]);
  });
}

function assertOrderTerms({ world, operation, saved, messages, approved, reads }) {
  const { terms, state: { protocol } } = operation, [order, transfer] = world.node.included.map(row => row.signed);
  assert.equal(saved.approval1.closed, true, JSON.stringify([operation.status]));
  assert.ok(protocol.sellerReceipt);
  assert.equal(messages[3], protocol.planned.agreementMessage);
  assert.deepEqual(order, protocol.agreement.signedProjection);
  const { listingRef, jobId, parties, terms: agreed } = order.content.data[1].data;
  assert.deepEqual([order.content.from, listingRef, jobId], [world.address, approved, terms.protocol.jobId]);
  assert.deepEqual(parties.map(({ role, primaryClaim }) => [role, primaryClaim]), [['buyer', 'did:demos:agent:' + world.address.slice(2)], ['seller', SELLER.claim]]);
  assert.deepEqual([agreed.price, agreed.rail.railId, agreed.payoutBindings.map(p => [p.railId, p.payeeAddress])],
    [{ amount: '2.5', currency: 'DEM' }, rail, [[rail, payee]]]);
  assert.ok(reads > 0);
  return transfer;
}

test('Start and Pay use the approved terms when the rail authority changes and the seller accepts', async t => {
  const run = await purchase(t, changes['rail authority'], false), transfer = assertOrderTerms(run);
  const { world, operation, saved, messages, approved, view } = run, { id, terms, termsHash } = operation;
  assert.deepEqual([view.status, operation.status, sentOf(world.effects())], ['settled_verified', 'settled_verified', { signatures: 2, confirms: 2, broadcasts: 2 }]);
  const second = JSON.parse(saved.approval2.binding), { challenge } = second, binding = challenge.binding;
  assert.deepEqual([second.listingPin, second.seller, second.payee, second.priceOs], [approved, SELLER.claim, payee, String(PRICE_OS)]);
  assert.equal(messages[4], purchaseApprovalChallengeText(challenge));
  assert.deepEqual([challenge.address, binding.operation, binding.seller, binding['listing-hash'], binding['terms-hash'], binding.payee, binding['amount-os']],
    [world.address, id, SELLER.claim, approved.contentHash, termsHash, payee, String(PRICE_OS)]);
  assert.deepEqual([transfer.content.type, transfer.content.from, transfer.content.to, String(transfer.content.amount)], ['native', world.address, payee, String(PRICE_OS)]);
  const preview = world.argsOf('guard.recordPreparedWrite').find(([, input]) => input.kind === 'payment')[1].content.content;
  assert.deepEqual([preview.from, preview.to, preview.amountOs, preview.nonce, preview.network],
    [world.address, payee, String(PRICE_OS), transfer.content.nonce, terms.network]);
  assert.deepEqual(transfer.content.data, ['native', { nativeOperation: 'send', args: [payee, String(PRICE_OS)] }]);
  assert.deepEqual(world.argsOf('service.reportWalletResult').map(([result]) => result.txHash), [transfer.hash]);
});

test('Start ends with terms_changed when the payee changes and the seller accepts', async t => {
  const run = await purchase(t, changes.payee, false), transfer = assertOrderTerms(run);
  const { world, operation, saved, messages, view } = run;
  assert.deepEqual([view.status, operation.status, transfer, messages.length, sentOf(world.effects())], ['terms_changed', 'terms_changed', undefined, 4, ONE_CREATE]);
  assert.equal(saved.approval2, null);
});

test('Start holds and ends after its deadline when the payment rail changes and the seller accepts', async t => {
  const { world, operation, saved, view } = await purchase(t, changes['payment rail'], false);
  assert.deepEqual([view.status, view.outcome.class, view.outcome.code], ['agreement_pending', 'unknown', 'listing_ineligible']);
  assert.deepEqual([saved.approval1.closed, saved.approval2, saved.held], [false, null, ['anchor', 'payment']]);
  assert.deepEqual([sentOf(world.effects()), world.node.included], [NOTHING, []]);

  world.advance(Date.parse(operation.expiresAt) - world.clock.now() + 1000);
  await world.buyer.resume({ purchaseId: operation.id });
  const end = await world.saved(operation.id);
  assert.ok(['cancelled', 'expired'].includes(world.readers.operation(operation.id).status));
  assert.deepEqual([end.approval1.closed, end.held, world.count('lane.releaseUnsentStart')], [true, [], 1]);

  await world.buyer.resume({ purchaseId: operation.id });
  const again = await world.saved(operation.id);
  assert.deepEqual([again.approval1.closed, again.held, world.count('lane.releaseUnsentStart'), again.debits], [true, [], 1, end.debits]);

  world.on('host.getListing', null);
  world.verifierState.override = null;
  const next = await world.buy(undefined, { newPurchase: true });
  assert.equal(next.code, null, next.message);
  assert.notEqual(next.value.purchaseId, operation.id);
  assert.equal(next.value.status, 'settled_verified');
});
