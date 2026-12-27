import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {canonicalize, contentHash, encodeAddressSegment, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, ed25519Sign, signedBytes} from '@kynesyslabs/dacs/crypto';
import {identityBundleHash} from '@kynesyslabs/dacs/identity';
import {createListingVerifier, addressForClaim} from '../../../src/listing.mjs';
import {createDirectoryClient} from '../../../src/directory.mjs';

// Deterministic fixture seller: a throwaway seed, never a real key.
const SEED = createHash('sha256').update('wf3-discovery-fixture-seller').digest();
const PRIV = privateKeyFromSeed(SEED), PUB = Buffer.from(rawPublicKey(publicKeyFromSeed(SEED))).toString('hex');
const CLAIM = `did:demos:agent:${PUB}`;
const OTHER_SEED = createHash('sha256').update('wf3-discovery-other').digest();
const OTHER_PRIV = privateKeyFromSeed(OTHER_SEED);
const OTHER_CLAIM = `did:demos:agent:${Buffer.from(rawPublicKey(publicKeyFromSeed(OTHER_SEED))).toString('hex')}`;
const LOCATOR = `stor-${'a'.repeat(40)}`, MARKER = `stor-${'b'.repeat(40)}`;
const NOW = 1_800_000_000_000;
const sign = (sep, hash, priv = PRIV) => Buffer.from(ed25519Sign(signedBytes(sep, hash), priv)).toString('base64url');

function bundle(claim = CLAIM, priv = PRIV, now = NOW) {
  const b = {bundleVersion: '1', presentedBy: claim, presentedAt: now - 60_000, sessionNonce: sha256Hex('fixture'), claims: [{ref: claim}]};
  b.presentation = {kind: 'per-claim', signatures: [{ref: claim, signature: sign('dacs-bundle-presentation:v1:', identityBundleHash(b), priv)}]};
  return b;
}
/** Signs a deterministic fixture with the supplied overrides for offline reads. Its times follow `now`. */
function signedListing(overrides = {}, {claim = CLAIM, priv = PRIV, now = NOW} = {}) {
  const draft = {dacsVersion: '1', listingVersion: 1, listingId: 'fixture-report', requiredCapabilities: ['SR-1', 'SR-2'],
    seller: {identity: bundle(claim, priv, now), displayName: 'Fixture seller', publicEndpoint: 'https://seller.invalid/'},
    offering: {title: 'Fixture report', description: 'Untrusted seller text', category: 'services.market-report', tags: ['report'],
      deliverable: {kind: 'storage-program', schemaUrl: 'urn:dacs-fixture:v0.1:delivery', accessModel: 'public'}},
    buyerRequirement: {requirementVersion: '1', required: [], preferredPresentation: 'any'},
    pipeline: [{kind: 'negotiate-fixed-price'}, {kind: 'commit-payee-bound-agreement'}, {kind: 'pay-dem', parameters: {rail: 'demos-native:DEM'}}, {kind: 'deliver-storage-program'}],
    pricing: {kind: 'fixed', price: {amount: '1.5', currency: 'DEM'}}, acceptedRails: [{railId: 'demos-native:DEM', railVersion: 1}],
    terms: {deadlineSecAfterCommit: 3600, cancellationPolicy: 'pre-commit', transcriptDisclosurePolicy: 'encrypted-anchored-recommended'},
    validity: {notBefore: now - 60_000, notAfter: now + 86_400_000}, ...overrides};
  return {...draft, signature: {algorithm: 'ed25519', signer: claim, value: sign('dacs-listing:v1:', contentHash(draft), priv)}};
}
function row(listing, overrides = {}) {
  return {listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing), status: 'active', catalogObservedAt: NOW - 3_600_000,
    anchor: {kind: 'storage-program', locator: LOCATOR}, seller: {primaryClaim: listing.seller.identity.presentedBy, displayName: 'x'}, title: 'Fixture',
    transactionReadiness: {disposition: 'unassessed', reason: 'fixture'}, ...overrides};
}

function projected(summary) {
  return structuredClone({catalogObservations: [summary.catalogObservedAt ?? null], ...summary});
}
const origin = 'https://directory.invalid';
function sellerDirectory(listings, headers = {}) {
  const identity = {bundleVersion: 1, presentedBy: CLAIM, claims: [{ref: CLAIM}], presentation: {}};
  return createDirectoryClient({origin, fetchImpl: async url => {
    assert.equal(url, origin + '/api/dacs/sellers/' + encodeURIComponent(CLAIM));
    return Response.json({identity, reputation: {ignored: true}, deals: [], listings}, {headers});
  }});
}
function record(listing, overrides = {}) {
  return {storageAddress: LOCATOR, owner: addressForClaim(listing.seller.identity.presentedBy), data: listing, createdByTx: 'f'.repeat(64), ...overrides};
}
function setup({listing = signedListing(), summary = row(listing), records = {[LOCATOR]: record(listing)}, client, directoryError, chainError, now = () => NOW, walletMode = 'simulated-fixture'} = {}) {
  const reads = [];
  const directory = client ?? {evidenceMode: 'simulated-fixture',
    findSummary: async () => {if (directoryError) throw directoryError; return summary === null ? null : projected(summary);}};
  const chain = {storageRead: async locator => {reads.push(locator); if (chainError) throw Error(chainError); return records[locator] ? structuredClone(records[locator]) : null;}};
  const verifier = createListingVerifier({directory, chain, now, walletMode});
  const coordinates = {listingId: listing.listingId, version: listing.listingVersion, seller: listing.seller.identity.presentedBy};
  return {verifier, reads, coordinates, get: (c = coordinates) => verifier.getListing(c)};
}
const decisions = (result, name) => result.checks.find(c => c.check === name)?.decision;
const railVectors = [
  {"name":"pinned-version-not-indexed-rejected","expected":"fail","reason":"unknown-rail-version","input":{"acceptedRails":[{"railId":"x402:default","railVersion":9}]}},
  {"name":"pay-phase-without-accepted-rails-rejected","expected":"fail","reason":"missing-accepted-rails","input":{"acceptedRails":[]}},
  {"name":"pay-phase-rail-not-in-accepted-set-rejected","expected":"fail","reason":"pay-rail-not-accepted","input":{"acceptedRails":[{"railId":"evm-erc20:8453:USDC"}]}},
  {"name":"duplicate-canonical-accepted-ref-rejected","expected":"fail","reason":"duplicate-accepted-rail-ref","input":{"acceptedRails":[{"railId":"x402:default","railVersion":2},{"railId":"x402:default","railVersion":2}]}},
  {"name":"registered-handler-mismatch-rejected","expected":"fail","reason":"phase-handler-mismatch","input":{"payPhases":[{"kind":"pay-x402","rail":"evm-erc20:8453:USDC"}]}},
  {"name":"disclosed-pa1-in-code-resolution","expected":"pass","reason":"verified-pa1","input":{"acceptedRails":[{"railId":"x402:default","railVersion":1}]}},
  {"name":"unused-accepted-rail-must-also-resolve","expected":"fail","reason":"unknown-rail","input":{"acceptedRails":[{"railId":"x402:default"},{"railId":"made-up:rail"}]}},
  {"name":"pa1-definition-unverifiable-indeterminate","expected":"indeterminate","reason":"pa1-definition-unverifiable","input":{"trustPhase":"PA-1","trustPolicyAcceptsPA1":true,"payPhases":[{"kind":"pay-x402","rail":"x402:default"}],"acceptedRails":[{"railId":"x402:default","railVersion":1}],"inCodeDefinitions":[{"railId":"x402:default","railVersion":1,"phaseHandler":"pay-x402","governanceAnchoring":"in-code","signatureValid":false}],"registry":{"state":"unavailable","entries":[],"definitions":[]}}},
];
const metadata = {"displayTier":"blue","note":"inert metadata ignored by readers that do not recognise it"};
function listingWithSecondarySigner({secondaryProof = true, publisherEndorsed = true, invalidSecondaryProof = false} = {}) {
  const identity=bundle();
  const originalHash=identityBundleHash(identity);
  identity.claims.push({ref:OTHER_CLAIM});
  identity.presentation.signatures=[
    {ref:CLAIM,signature:sign('dacs-bundle-presentation:v1:',publisherEndorsed?identityBundleHash(identity):originalHash)},
    ...(secondaryProof?[{ref:OTHER_CLAIM,signature:sign('dacs-bundle-presentation:v1:',identityBundleHash(identity),invalidSecondaryProof?PRIV:OTHER_PRIV)}]:[]),
  ];
  return signedListing({seller:{identity,displayName:'Fixture publisher'}},{claim:OTHER_CLAIM,priv:OTHER_PRIV});
}
/** Returns a signed Listing with the supplied overrides, its revocation marker and the binding for the Directory row. */
function revocationFixture(overrides = {}, {now = NOW} = {}) {
  const listing=signedListing(overrides, {now});
  const marker={listingId:listing.listingId,listingVersion:listing.listingVersion,listingContentHash:contentHash(listing),revokedAt:now-1000,reason:'withdrawn'};
  marker.signature={algorithm:'ed25519',signer:CLAIM,value:sign('dacs-revocation:v1:',contentHash(marker))};
  const binding={sellerPrimaryClaim:CLAIM,listingId:listing.listingId,listingVersion:listing.listingVersion,listingContentHash:contentHash(listing),
    logicalAddress:`dacs1-revoked:${encodeAddressSegment(CLAIM)}:${listing.listingId}:v${listing.listingVersion}`,
    markerAnchor:{kind:'storage-program',locator:MARKER},markerContentHash:contentHash(marker)};
  return {listing,marker,binding};
}

/** Returns a signed Listing whose canonical form without the signature has `bytes` bytes, which is what the size limit counts. */
function listingOfSize(bytes) {
  const size=(value)=>{const unsigned={...value};delete unsigned.signature;return Buffer.byteLength(canonicalize(unsigned),'utf8');};
  const listing=signedListing({padding:'x'.repeat(bytes-size(signedListing({padding:''})))});
  assert.equal(size(listing),bytes);
  return listing;
}
function listingWithMetadata(vector) {
  const listing=signedListing({futureOptionalMetadata:structuredClone(metadata)});
  if(vector.transform.kind==='set')listing.futureOptionalMetadata.displayTier=vector.transform.value;
  if(vector.transform.kind==='remove')delete listing.futureOptionalMetadata;
  return listing;
}

export {
  listingOfSize, listingWithMetadata,
  PRIV, PUB, CLAIM, OTHER_SEED, OTHER_PRIV, OTHER_CLAIM, LOCATOR, MARKER,
  NOW, sign, bundle, signedListing, row, projected, origin,
  sellerDirectory, record, setup, decisions, railVectors, listingWithSecondarySigner,
  revocationFixture,
};
