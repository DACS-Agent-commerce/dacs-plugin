import { isDeepStrictEqual } from 'node:util';

/** Matches a Directory listing ID other than an all-dot path segment. */
export const LISTING_ID = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/;
/** Matches the canonical agent claim spelling used by the Directory. */
export const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;

const HASH = /^[0-9a-f]{64}$/;
const SELLER_HISTORY_MAX_ROWS = 200;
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

/** Returns a frozen copy of the five fields that name one exact Listing on the chain, or null unless each has its one valid form. */
export function exactListingPin(value) {
  const { listingId, version, seller, contentHash, anchor } = value ?? {};
  if (typeof listingId !== 'string' || !LISTING_ID.test(listingId) || normalizeVersion(version) === null || claimIdentity(seller) === null
    || !isHash(contentHash) || !isAnchor(anchor) || anchor.kind !== 'storage-program' || anchor.locator === '') return null;
  return Object.freeze({ listingId, version, seller, contentHash, anchor: Object.freeze(copyAnchor(anchor)) });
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
  for (const row of raw.listings.slice(0, SELLER_HISTORY_MAX_ROWS)) {
    const summary = projectSummary(row);
    if (summary !== null) listings.push(summary);
  }
  return { seller: { primaryClaim }, listings };
}

/** Response header that marks simulated evidence. */
export const SIMULATION_HEADER = 'x-dacs-simulation';
/** Evidence mode before a simulation marker is received. */
export const EVIDENCE_PUBLIC = 'public-directory-read';
/** Evidence mode after a simulation marker is received. */
export const EVIDENCE_SIMULATED = 'simulated-fixture';
const MODEL_OUTPUT_MAX_BYTES = 128 * 1024;

/** Returns a bare Directory claim with its scheme normalized, or null. */
export function canonicalClaim(value) {
  return typeof value === 'string' ? claimIdentity(value.replace(/^[dD][iI][dD]:/, 'did:')) : null;
}

/** Returns whether two valid claims identify the same seller. */
export function sameClaim(left, right) {
  const claim = canonicalClaim(left);
  return claim !== null && claim === canonicalClaim(right);
}

/** Decimal cursor syntax before the safe integer check. */
export const SAFE_DECIMAL = /^(0|[1-9][0-9]{0,15})$/;
function cursorText(value) {
  let text;
  try { text = String(value); } catch { return undefined; }
  return SAFE_DECIMAL.test(text) && Number.isSafeInteger(Number(text)) ? text : undefined;
}

/** Returns whether the cursor represents a safe unsigned decimal integer. */
export const safeCursor = value => cursorText(value) !== undefined;
const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json[ \t]*(?:;|$)/i;

const DIRECTORY_CAUSE_CODES = Object.freeze(new Set([
  'directory_origin_required', 'directory_origin_invalid', 'directory_origin_mismatch',
  'directory_timeout', 'directory_network_failed', 'directory_http_status', 'directory_redirect_refused',
  'directory_content_type_invalid', 'directory_encoding_invalid', 'directory_json_invalid',
  'directory_response_too_large', 'directory_list_oversize', 'directory_listing_not_found',
  'directory_listing_ambiguous', 'directory_response_invalid',
]));

function fail(message, causeCode = message, { status, cause } = {}) {
  const error = new Error(message, cause === undefined ? {} : { cause });
  error.causeCode = DIRECTORY_CAUSE_CODES.has(causeCode) ? causeCode : 'directory_response_invalid';
  if (error.causeCode === 'directory_http_status') error.status = status;
  return error;
}

function boundModelResult(result) {
  while (Buffer.byteLength(JSON.stringify(result), 'utf8') > MODEL_OUTPUT_MAX_BYTES) {
    if (!result.listings.length) throw fail('directory_response_invalid');
    result.listings.pop();
    result.rejected += 1;
  }
  return result;
}

const parseUrl = text => URL.canParse(text) ? new URL(text) : null;

/** Returns a canonical HTTPS origin or throws a required or invalid origin error. */
export function parseDirectoryOrigin(origin) {
  if (origin === undefined || origin === '') throw fail('directory_origin_required');
  const url = typeof origin === 'string' ? parseUrl(origin) : null;
  if (url?.protocol !== 'https:' || url.origin !== origin) {
    throw fail('directory_origin_refused', 'directory_origin_invalid');
  }
  return url.origin;
}

/** Returns UTF-8 text or throws a coded size, stream or decoding error. */
export async function readCapped(response, maxBytes, timedOut = () => false) {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    response.body?.cancel?.().catch(() => {});
    throw fail('directory_response_too_large');
  }
  if (!response.body) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let reader;
  let total = 0;
  let text = '';
  try {
    for (;;) {
      let chunk;
      try {
        reader ??= response.body.getReader();
        chunk = await reader.read();
      } catch (cause) {
        throw fail('directory_response_invalid', timedOut() ? 'directory_timeout' : 'directory_network_failed', { cause });
      }
      if (!chunk.done) total += chunk.value.byteLength;
      if (total > maxBytes) throw fail('directory_response_too_large');
      try {
        if (chunk.done) return text + decoder.decode();
        text += decoder.decode(chunk.value, { stream: true });
      } catch (cause) {
        throw fail('directory_response_invalid', 'directory_encoding_invalid', { cause });
      }
    }
  } catch (error) {
    reader?.cancel().catch(() => {});
    throw error;
  }
}

function checkResponse(response, origin) {
  const { status, url } = response;
  if (url && parseUrl(url)?.origin !== origin) throw fail('directory_origin_refused', 'directory_origin_mismatch');
  if (status >= 300 && status < 400) throw fail('directory_response_invalid', 'directory_redirect_refused');
  if (!Number.isInteger(status) || status < 100 || status > 599) throw fail('directory_response_invalid');
  if (!response.ok) {
    const message = status === 404 ? 'directory_not_found' : 'directory_unavailable';
    throw fail(message, 'directory_http_status', { status });
  }
  if (!JSON_TYPE.test(response.headers.get('content-type') ?? '')) {
    throw fail('directory_response_invalid', 'directory_content_type_invalid');
  }
}

/** Returns parsed JSON from a bounded GET or throws a coded Directory error. */
export async function fetchDirectoryJson(url, { origin, fetchImpl, timeoutMs, maxBytes, onResponse }) {
  const target = parseUrl(url);
  if (!target || target.origin !== origin) throw fail('directory_origin_refused', 'directory_origin_mismatch');
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(target.href, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch (cause) {
      throw fail('directory_unavailable', timedOut ? 'directory_timeout' : 'directory_network_failed', { cause });
    }
    try {
      onResponse?.(response);
      checkResponse(response, origin);
    } catch (error) {
      response.body?.cancel().catch(() => {});
      throw error;
    }
    const text = await readCapped(response, maxBytes, () => timedOut);
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw fail('directory_response_invalid', 'directory_json_invalid', { cause });
    }
  } finally {
    clearTimeout(timer);
  }
}

function matchesListing(row, { listingId, version, seller }) {
  return row?.listingId === listingId && normalizeVersion(row.version) === version
    && sameClaim(row.seller?.primaryClaim, seller);
}

/** Returns a summary with all matching observations or throws for invalid, excessive, missing or ambiguous history. */
export function selectSummaryFromSellerHistory(body, args, projectRow) {
  if (!isRecord(body) || !Array.isArray(body.listings)) throw fail('directory_response_invalid');
  if (body.listings.length > SELLER_HISTORY_MAX_ROWS) throw fail('directory_list_oversize');
  const catalogObservations = [];
  let marked;
  let selected;
  let ambiguous = false;
  for (const raw of body.listings) {
    const summary = projectRow(raw);
    if (!summary || !matchesListing(summary, args)) continue;
    catalogObservations.push(summary.catalogObservedAt ?? null);
    if (summary.contractProblem) {
      if (!marked || summary.contractProblem < marked.contractProblem) marked = summary;
      continue;
    }
    if (selected && (selected.contentHash !== summary.contentHash || selected.anchor.locator !== summary.anchor.locator
        || selected.status !== summary.status || !isDeepStrictEqual(selected.revocationBinding, summary.revocationBinding))) {
      ambiguous = true;
    }
    if (!selected || (summary.catalogObservedAt ?? -1) < (selected.catalogObservedAt ?? -1)) selected = summary;
  }
  // A later marked row takes precedence over conflicts between valid rows.
  if (marked) return { ...marked, catalogObservations };
  if (ambiguous) throw fail('directory_listing_ambiguous');
  if (!selected) throw fail('directory_not_found', 'directory_listing_not_found');
  return { ...selected, catalogObservations };
}

/** Returns a frozen discovery client or throws for invalid configuration. */
export function createDirectoryClient({ origin, timeoutMs = 8000, maxBytes = 1_000_000, fetchImpl = globalThis.fetch } = {}) {
  const base = parseDirectoryOrigin(origin);
  if (typeof fetchImpl !== 'function') throw Error('directory_fetch_unavailable');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw Error('directory_timeout_refused');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4_000_000) throw Error('directory_max_bytes_refused');
  let simulated = false;
  const evidenceMode = () => (simulated ? EVIDENCE_SIMULATED : EVIDENCE_PUBLIC);
  const get = path => fetchDirectoryJson(`${base}${path}`, {
    origin: base, fetchImpl, timeoutMs, maxBytes,
    onResponse: (response) => { if (response.headers.get(SIMULATION_HEADER)) simulated = true; },
  });
  const sellerHistory = claim => get(`/api/dacs/sellers/${encodeURIComponent(claim)}`);

  async function search({ query, category, primaryClaim, limit = 20, cursor } = {}) {
    const filter = canonicalClaim(primaryClaim);
    if (primaryClaim !== undefined && !filter) throw Error('invalid_seller_claim');
    const pageCursor = cursor === undefined ? undefined : cursorText(cursor);
    if (cursor !== undefined && pageCursor === undefined) throw Error('invalid_cursor');
    const params = new URLSearchParams({ profile: 'dacs-v0.1', limit: String(Math.min(Math.max(Number(limit) || 20, 1), 50)) });
    if (typeof query === 'string' && query.length > 0) params.set('q', query.slice(0, 200));
    if (typeof category === 'string' && category.length > 0) params.set('category', category.slice(0, 64));
    if (filter) params.set('primaryClaim', filter);
    if (pageCursor !== undefined) params.set('cursor', pageCursor);
    const body = await get(`/api/dacs/listings?${params}`);
    if (!isRecord(body) || !Array.isArray(body.listings)) throw fail('directory_response_invalid');
    const listings = [];
    let rejected = 0;
    for (const raw of body.listings.slice(0, SELLER_HISTORY_MAX_ROWS)) {
      const projected = projectSummary(raw);
      if (!projected) rejected += 1;
      else if (!filter || sameClaim(projected.seller.primaryClaim, filter)) listings.push(projected);
    }
    return boundModelResult({
      evidenceMode: evidenceMode(),
      discoveryOnly: true,
      verified: false,
      listings,
      rejected,
      cursor: typeof body.cursor === 'string' && safeCursor(body.cursor) ? body.cursor : undefined,
      total: Number.isSafeInteger(body.total) ? body.total : undefined,
    });
  }

  // Seller history retains revoked rows and is not discovery's paged active-only
  // surface. Search the full bounded response before any display projection cap.
  async function findSummary({ listingId, version, seller }) {
    const wanted = normalizeVersion(version);
    seller = canonicalClaim(seller);
    if (typeof listingId !== 'string' || !LISTING_ID.test(listingId) || wanted === null || !seller) throw Error('invalid_listing_coordinates');
    const body = await sellerHistory(seller);
    return selectSummaryFromSellerHistory(body, { listingId, version: wanted, seller }, projectSummary);
  }

  async function seller(primaryClaim) {
    primaryClaim = canonicalClaim(primaryClaim);
    if (!primaryClaim) throw Error('invalid_seller_claim');
    const body = await sellerHistory(primaryClaim);
    const projected = projectSeller(body);
    if (!projected) throw fail('directory_response_invalid');
    const rejected = Math.min(body.listings.length, SELLER_HISTORY_MAX_ROWS) - projected.listings.length;
    return boundModelResult({
      evidenceMode: evidenceMode(), discoveryOnly: true, verified: false, found: true, ...projected, rejected,
    });
  }

  return Object.freeze({
    origin: base,
    get evidenceMode() { return evidenceMode(); },
    search,
    findSummary,
    seller,
  });
}
