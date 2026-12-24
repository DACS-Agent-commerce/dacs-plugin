import {isListing} from '@kynesyslabs/dacs/artifacts';
import {canonicalize, canonicalizeDecimal, contentHash, listingAddress, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {canonicalDemosAgentPublicKey, sameCanonicalClaimIdentity} from '@kynesyslabs/dacs/identity';
import {demToOs} from '../dist/amount.js';
import {CLAIM, LISTING_ID} from './directory.mjs';
import {MAX_PRICE_OS} from './protocol-contract.mjs';
import {PAYEE} from './payee.mjs';
const rail = {railId: 'demos-native:DEM', railVersion: 1};
const phases = ['negotiate-fixed-price', 'commit-payee-bound-agreement', 'pay-dem', 'deliver-storage-program'];
const uint = n => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
function demand(ok, reason) { if (!ok) throw Error(reason); }
/** Return the buyer claim or reject an invalid public address. */
export function claimForAddress(address) {
  demand(typeof address === 'string' && PAYEE.test(address), 'invalid_buyer_address');
  return 'did:demos:agent:' + address.slice(2);
}
// The wallet and engine must not load the Listing reader, whose claim conversion also has a different contract.
/** Decode a seller or buyer claim, throwing if the public key is invalid. */
export function addressForClaim(claim) {
  const key = canonicalDemosAgentPublicKey(claim);
  demand(key !== null, 'invalid_claim');
  return '0x' + Buffer.from(key).toString('hex');
}
/** Describe which parts of a Listing fall outside the fixed-price testnet profile. */
export function protocolSupport(listing) {
  const reasons = [], duration = listing.terms.deadlineSecAfterCommit;
  if (canonicalize(listing.pipeline.map(p => p.kind)) !== canonicalize(phases)) reasons.push('pipeline');
  if (listing.pipeline[2]?.parameters?.rail !== rail.railId) reasons.push('rail');
  if (!listing.acceptedRails?.some(r => canonicalize(r) === canonicalize(rail))) reasons.push('accepted_rails');
  if (listing.offering.deliverable.kind !== 'storage-program') reasons.push('deliverable');
  if (listing.pricing.kind !== 'fixed' || listing.pricing.price?.currency !== 'DEM') reasons.push('pricing');
  if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 86_400) reasons.push('deadline');
  if (listing.terms.acceptanceModel !== undefined) reasons.push('acceptance_model');
  try {
    const amount = listing.pricing.price?.amount, os = demToOs(amount);
    if (amount.length > 24 || canonicalizeDecimal(amount) !== amount || os <= 0n || os > MAX_PRICE_OS) reasons.push('price');
  } catch { reasons.push('price'); }
  return {supported: reasons.length === 0, reasons, phases: {commit: 1, payment: 2, delivery: 3}};
}
/** Capture testnet purchase terms or reject unsupported, changed or expired Listings. */
export function verifiedListingTerms(verified, {now, mode, quoteExpiresAt}) {
  const {disposition: verification, pin: supplied, network = 'demos-testnet'} = verified ?? {};
  demand(['verified', 'simulated-fixture'].includes(verification), 'listing_not_verified');
  demand(verification === 'verified' || mode === 'simulated-fixture', 'fixture_listing_refused_outside_simulation');
  const listing = structuredClone(verified.listing);
  demand(isListing(listing), 'listing_invalid');
  const {listingId, listingVersion: version, validity, seller: {identity: {presentedBy: seller}}} = listing;
  const pin = {listingId, version, contentHash: contentHash(listing)};
  demand(supplied === undefined || canonicalize(supplied) === canonicalize(pin), 'listing_pin_mismatch');
  demand(LISTING_ID.test(listingId), 'invalid_listing_id');
  demand(protocolSupport(listing).supported, 'listing_unsupported');
  demand(CLAIM.test(seller) && sameCanonicalClaimIdentity(listing.signature.signer, seller), 'invalid_counterparty');
  demand(network === 'demos-testnet', 'non_testnet_refused');
  const payee = verification === 'verified' ? addressForClaim(seller) : verified.payee ?? addressForClaim(seller);
  demand(verified.payee === undefined || verified.payee === payee, 'payee_mismatch');
  demand(typeof payee === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(payee), 'invalid_counterparty');
  demand(uint(now) && now >= validity.notBefore && (validity.notAfter === undefined || now <= validity.notAfter), 'listing_outside_validity');
  const bounds = [quoteExpiresAt ?? now + 3_600_000, verified.expiresAt, validity.notAfter].filter(v => v !== undefined);
  demand(bounds.every(v => uint(v) && v > now), 'quote_expired_or_unbounded');
  const anchorLocator = verified.anchorLocator ?? listingAddress(seller, listingId, version);
  demand(typeof anchorLocator === 'string' && anchorLocator.length > 0 && anchorLocator.length <= 512, 'invalid_anchor_locator');
  return {listing, pin, anchorLocator, verification, terms: {...pin, seller, payee, network, rail: 'pay-dem', expiresAt: Math.min(...bounds),
    price: {kind: 'fixed', amount: listing.pricing.price.amount, currency: 'DEM'}, deliverableHash: sha256Hex(canonicalize(listing.offering.deliverable))}};
}
