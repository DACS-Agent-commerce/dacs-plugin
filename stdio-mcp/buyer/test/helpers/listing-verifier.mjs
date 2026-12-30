// A Listing this buyer supports, and a stand-in for the check of it right before a purchase. The stand-in answers from the
// fixture: it verifies no signature and opens no store, journal, wallet or network.
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs/canonical';

const T = 1_900_000_000_000;

/** The body of a supported Listing with these coordinates. Each call returns a new object. */
export function supportedListing({ listingId, version, seller }) {
  return {
    dacsVersion: '1', listingId, listingVersion: version,
    requiredCapabilities: ['SR-1', 'SR-2'],
    seller: { identity: { bundleVersion: '1', presentedBy: seller, presentedAt: T - 1000, sessionNonce: 'a'.repeat(64), claims: [{ ref: seller }] },
      displayName: 'Fixture Seller', publicEndpoint: 'https://seller.example.invalid' },
    offering: { title: 'Fixture report', description: 'Local test data', category: 'services.market-report', tags: ['fixture'],
      deliverable: { kind: 'storage-program', schemaUrl: 'urn:fixture', accessModel: 'public' } },
    buyerRequirement: { requirementVersion: '1', required: [], preferredPresentation: 'any' },
    pipeline: [{ kind: 'negotiate-fixed-price' }, { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: 'demos-native:DEM' } }, { kind: 'deliver-storage-program' }],
    pricing: { kind: 'fixed', price: { amount: '2.5', currency: 'DEM' } },
    acceptedRails: [{ railId: 'demos-native:DEM', railVersion: 1 }],
    terms: { deadlineSecAfterCommit: 3600, cancellationPolicy: 'pre-commit', transcriptDisclosurePolicy: 'encrypted-anchored-recommended' },
    validity: { notBefore: T - 60_000, notAfter: T + 7 * 24 * 3_600_000 },
  };
}

/**
 * `verify(request)` admits exactly the coordinates of `listing` and puts each request in `counts.verify`. With `coordinateCheck`
 * 'missing' or 'failed' only the named coordinate check changes, and everything else still says yes. `hash` stands for the content
 * hash of a signed Listing whose body `listing` is.
 */
export function createListingVerifierDouble({ listing, payee, coordinateCheck, counts = {}, hash = contentHash(listing) }) {
  return {
    async verify(request) {
      (counts.verify ??= []).push(request);
      const { fresh = true, ...asked } = request;
      assert.equal(fresh, true);
      assert.deepEqual(asked, { listingId: listing.listingId, version: listing.listingVersion, seller: listing.seller.identity.presentedBy });
      const checks = coordinateCheck === 'missing' ? [] : [{ name: 'directory-coordinates-match', ok: coordinateCheck !== 'failed' }];
      return { transactable: true, payee, price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' }, contentHash: hash,
        anchor: { kind: 'storage-program', locator: 'TEST-locator' }, listing: structuredClone(listing), checks, evidence: { chainMode: 'public-chain-read' } };
    },
  };
}
