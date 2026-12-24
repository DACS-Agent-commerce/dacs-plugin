import {test} from 'node:test';
import assert from 'node:assert/strict';
import {canonicalize, listingAddress, contentHash, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {fixtureOffer, offeredListing} from '../helpers/fixture-seller.mjs';
import {addressForClaim, claimForAddress, protocolSupport, verifiedListingTerms} from '../../src/listing-terms.mjs';

import {makeIntent} from './wallet-worker.mjs';
import {captureIntent} from '../../src/wallet.mjs';

const now = 1_750_000_000_000;
const offer = fixtureOffer(now);
const listing = offeredListing(offer);
const EVIDENCE_MODE = 'simulated-fixture', options = {now, mode: EVIDENCE_MODE};
const buyerClaim = 'did:demos:agent:' + sha256Hex('fixture-buyer');

test('listing terms bind the seller, price, rail and lifetime before planning', async () => {
  const {terms, pin, verification, listing: copy} = verifiedListingTerms(listing, options);
  assert.deepEqual(copy, listing.listing);
  assert.notEqual(copy, listing.listing);
  assert.equal(verification, EVIDENCE_MODE);
  assert.equal(copy.offering.title, offer.title);
  assert.deepEqual(pin, {listingId: offer.listingId, version: 1, contentHash: contentHash(copy)});
  const seller = copy.seller.identity.presentedBy;
  assert.deepEqual(terms, {...pin, seller, payee: offer.payee, price: offer.price, rail: offer.rail,
    network: offer.network, expiresAt: offer.expiresAt, deliverableHash: sha256Hex(canonicalize(copy.offering.deliverable))});
  const address = addressForClaim(seller);
  assert.equal(claimForAddress(address), seller);
  assert.throws(() => addressForClaim('invalid'), /invalid_claim/);
  assert.throws(() => claimForAddress('invalid'), /invalid_buyer_address/);
  const verified = {...listing, pin, disposition: 'verified', payee: address};
  assert.equal(verifiedListingTerms(verified, options).terms.payee, address);
  for (const [changes, error] of [
    [{payee: offer.payee}, 'payee_mismatch'], [{pin: {...pin, version: 2}}, 'listing_pin_mismatch'],
    [{expiresAt: now}, 'quote_expired_or_unbounded'], [{network: 'other'}, 'non_testnet_refused'],
    [{anchorLocator: ''}, 'invalid_anchor_locator'], [{disposition: 'unverified'}, 'listing_not_verified']
  ]) assert.throws(() => verifiedListingTerms({...verified, ...changes}, options), {message: error});
  assert.equal(verifiedListingTerms(verified, options).anchorLocator, listingAddress(seller, pin.listingId, pin.version));
  assert.equal(verifiedListingTerms({...verified, anchorLocator: 'x'.repeat(512)}, {...options, quoteExpiresAt: now + 1}).terms.expiresAt, now + 1);
  assert.throws(() => verifiedListingTerms(listing, {...options, mode: 'other'}), /fixture_listing_refused_outside_simulation/);
  assert.throws(() => verifiedListingTerms(listing, {...options, now: -1}), /listing_outside_validity/);
  for (const [change, reason, message = 'listing_unsupported'] of [
    [v => v.pipeline.reverse(), 'pipeline', 'listing_invalid'], [v => v.pipeline[2].parameters.rail = 'other', 'rail', 'listing_invalid'],
    [v => v.acceptedRails[0].railVersion++, 'accepted_rails'], [v => v.offering.deliverable.kind = 'other', 'deliverable', 'listing_invalid'],
    [v => v.pricing.price.currency = 'USD', 'pricing'], [v => v.terms.deadlineSecAfterCommit = 86401, 'deadline'],
    [v => v.terms.acceptanceModel = 'manual', 'acceptance_model', 'listing_invalid'],
    ...['1.0','0','3.000000001'].map(amount => [v => v.pricing.price.amount = amount, 'price', amount === '3.000000001' ? 'listing_unsupported' : 'listing_invalid']),
    [v => v.signature.signer = buyerClaim, null, 'listing_invalid'],
    [v => v.listingId = '..', null, 'invalid_listing_id'], [v => delete v.seller, null, 'listing_invalid'],
    [v => v.validity.notBefore = now + 1, null, 'listing_outside_validity']
  ]) {
    const changed = structuredClone(listing);
    change(changed.listing);
    if (reason) assert.ok(protocolSupport(changed.listing).reasons.includes(reason), reason);
    assert.throws(() => verifiedListingTerms(changed, options), {message}, reason);
  }
  const cap = structuredClone(listing);
  cap.listing.pricing.price.amount = '3';
  assert.equal(verifiedListingTerms(cap, options).terms.price.amount, '3');
  assert.throws(() => verifiedListingTerms({...listing, anchorLocator: 'a'.repeat(513)}, options), /invalid_anchor_locator/);
});

test('captureIntent refuses an altered or missing fee ceiling', async () => {
  const deployer = '0x' + 'b'.repeat(64), synthetic = makeIntent({...offer, payee: deployer});
  const transport = {deployer, nonce: 4, networkBinding: {chainIdentity: 'c'.repeat(64)}};
  captureIntent(synthetic, transport);
  for (const feeCeiling of ['0.4', undefined, 'invalid']) {
    assert.throws(() => captureIntent({...synthetic, feeCeiling}, transport), /purchase_authority_refused/);
  }
});
