/** Matches a Directory listing ID other than an all-dot path segment. */
export const LISTING_ID = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/;
/** Matches the canonical agent claim spelling used by the Directory. */
export const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;

const HASH = /^[0-9a-f]{64}$/;
const MAX_SELLER_ROWS = 200;
const MAX_CLAIM_BYTES = 1024;
const MAX_REVOCATION_ID_BYTES = 128;
const MAX_ADDRESS = 512;
const MAX_MARKER_KIND = 64;
const MAX_MARKER_LOCATOR = 512;
const MAX_REASON = 500;
const INVALID_READINESS = 'transaction_readiness_invalid';

const DISPLAY = {
  displayName: 200,
  title: 200,
  description: 2000,
  category: 64,
  tags: 16,
  tag: 32,
  rails: 8,
  rail: 64,
  kind: 32,
  priceHint: 64,
  currency: 16,
  unit: 32,
  publicEndpoint: 512,
  artifactProfile: 64,
};

/** Returns a positive safe integer unchanged or null, without coercion. */
export function normalizeVersion(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** Returns the canonical claim unchanged or null for any other input. */
export function claimIdentity(claim) {
  return typeof claim === 'string' && CLAIM.test(claim) ? claim : null;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHash(value) {
  return typeof value === 'string' && HASH.test(value);
}

function str(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : undefined;
}

function strings(values, count, max) {
  const result = [];
  if (!Array.isArray(values)) return result;
  for (const value of values) {
    if (typeof value !== 'string') continue;
    result.push(value.slice(0, max));
    if (result.length === count) break;
  }
  return result;
}

function normalizeCatalogObservedAt(value) {
  return Number.isSafeInteger(value) ? value : undefined;
}

function isAnchor(value) {
  return isRecord(value) && typeof value.kind === 'string' && typeof value.locator === 'string'
    && Object.keys(value).length === 2;
}

function copyAnchor({ kind, locator }) {
  return { kind, locator };
}

function withinBytes(value, max) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value, 'utf8') <= max;
}

// Order determines the first reported problem. Binding these values to a
// specific listing is a separate check, so comparison text is never shortened.
const revocationChecks = {
  sellerPrimaryClaim: value => withinBytes(value, MAX_CLAIM_BYTES),
  listingId: value => withinBytes(value, MAX_REVOCATION_ID_BYTES),
  listingVersion: value => Number.isInteger(value) && value >= 1,
  listingContentHash: isHash,
  logicalAddress: value => typeof value === 'string' && value.startsWith('dacs1-revoked:')
    && value.length <= MAX_ADDRESS,
  markerAnchor: value => isAnchor(value) && value.kind.length <= MAX_MARKER_KIND
    && value.locator.length <= MAX_MARKER_LOCATOR,
  markerContentHash: isHash,
};

function isReadiness(value) {
  return isRecord(value) && value.disposition === 'unassessed'
    && typeof value.reason === 'string' && value.reason.length > 0
    && Object.keys(value).length === 2;
}

function contractProblemOf(raw, status) {
  const hasRevocation = Object.hasOwn(raw, 'revocation');
  if (status === 'revoked') {
    if (!hasRevocation || !isRecord(raw.revocation)) return 'revocation_missing';
    for (const [member, valid] of Object.entries(revocationChecks)) {
      if (!valid(raw.revocation[member])) return `revocation_member_invalid:${member}`;
    }
    if (Object.keys(raw.revocation).length !== Object.keys(revocationChecks).length) {
      return 'revocation_member_invalid:unknown';
    }
  } else if (hasRevocation) {
    return 'revocation_on_active_row';
  }

  return isReadiness(raw.transactionReadiness) ? undefined : INVALID_READINESS;
}

function copyRevocation(value) {
  return {
    sellerPrimaryClaim: value.sellerPrimaryClaim,
    listingId: value.listingId,
    listingVersion: value.listingVersion,
    listingContentHash: value.listingContentHash,
    logicalAddress: value.logicalAddress,
    markerAnchor: copyAnchor(value.markerAnchor),
    markerContentHash: value.markerContentHash,
  };
}

function pricingHint(value) {
  const pricing = isRecord(value) ? value : {};
  return {
    kind: str(pricing.kind, DISPLAY.kind),
    priceHint: str(pricing.priceHint, DISPLAY.priceHint),
    currency: str(pricing.currency, DISPLAY.currency),
    unit: str(pricing.unit, DISPLAY.unit),
  };
}

/**
 * Projects a decoded Directory row, returning null for invalid coordinates,
 * anchor or status. Contract errors survive for the reader without a price hint.
 */
export function projectSummary(raw) {
  if (!isRecord(raw) || !isRecord(raw.seller)) return null;
  const { listingId, status, contentHash } = raw;
  const version = normalizeVersion(raw.version);
  const primaryClaim = claimIdentity(raw.seller.primaryClaim);
  if (typeof listingId !== 'string' || !LISTING_ID.test(listingId) || version === null
    || primaryClaim === null || !isHash(contentHash) || !isAnchor(raw.anchor)
    || (status !== 'active' && status !== 'revoked')) return null;

  const offering = isRecord(raw.offering) ? raw.offering : {};
  const summary = {
    listingId,
    version,
    contentHash,
    status,
    anchor: copyAnchor(raw.anchor),
    seller: { primaryClaim, displayName: str(raw.seller.displayName, DISPLAY.displayName) },
    title: str(offering.title, DISPLAY.title) ?? '',
    description: str(offering.description, DISPLAY.description),
    category: str(offering.category, DISPLAY.category),
    tags: strings(offering.tags, DISPLAY.tags, DISPLAY.tag),
    rails: strings(offering.rails, DISPLAY.rails, DISPLAY.rail),
    publicEndpoint: str(raw.publicEndpoint, DISPLAY.publicEndpoint),
    artifactProfile: str(raw.artifactProfile, DISPLAY.artifactProfile),
  };

  const problem = contractProblemOf(raw, status);
  if (problem) summary.contractProblem = problem;
  else summary.pricingHint = pricingHint(raw.pricing);

  if (status === 'revoked' && (!problem || problem === INVALID_READINESS)) {
    summary.revocationBinding = copyRevocation(raw.revocation);
  }
  const readiness = raw.transactionReadiness;
  if (isReadiness(readiness)) {
    summary.transactionReadiness = { disposition: readiness.disposition, reason: str(readiness.reason, MAX_REASON) };
  }
  const observed = normalizeCatalogObservedAt(raw.catalogObservedAt);
  if (observed !== undefined) summary.catalogObservedAt = observed;
  return summary;
}

/**
 * Returns the seller claim and projected listings in input order, or null
 * for a malformed seller view. Dropped rows still count toward the limit.
 */
export function projectSeller(raw) {
  if (!isRecord(raw) || !isRecord(raw.identity) || !Array.isArray(raw.listings)) return null;
  const { identity } = raw;
  const primaryClaim = claimIdentity(identity.profile === 'legacy-sdk-v0.1'
    ? identity.primaryClaim : identity.presentedBy);
  if (primaryClaim === null) return null;

  const listings = [];
  for (const row of raw.listings.slice(0, MAX_SELLER_ROWS)) {
    const summary = projectSummary(row);
    if (summary !== null) listings.push(summary);
  }
  return { seller: { primaryClaim }, listings };
}
