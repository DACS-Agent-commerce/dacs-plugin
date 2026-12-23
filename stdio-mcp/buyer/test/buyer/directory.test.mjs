import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as directory from '../../src/directory.mjs';
import { activeRow, revokedRow } from './fixtures/directory-rows.mjs';

import {
  bothOrders, catalogRow, markedPairs, observationPairs, problemPairs, readinessPairs, revokedReport,
} from './fixtures/directory-duplicates.mjs';

const { createDirectoryClient, fetchDirectoryJson, parseDirectoryOrigin, readCapped, selectSummaryFromSellerHistory } = directory;
const source = readFileSync(new URL('../../src/directory.mjs', import.meta.url), 'utf8');
const { projectSummary, projectSeller, normalizeVersion, claimIdentity } = directory;
const claim = activeRow().seller.primaryClaim;
const otherClaim = 'did:demos:agent:' + 'ab'.repeat(32);

function marked(row, problem) {
  const summary = projectSummary(row);
  assert.ok(summary);
  assert.equal(summary.contractProblem, problem);
  assert.ok(!Object.hasOwn(summary, 'pricingHint'));
  if (problem !== 'transaction_readiness_invalid') assert.ok(!Object.hasOwn(summary, 'revocationBinding'));
  return summary;
}

test('a revoked row without revocation ignores the old binding and reports revocation_missing', () => {
  const row = activeRow({ status: 'revoked' });
  Object.defineProperty(row, 'revocationBinding', {
    enumerable: true,
    get() { throw new Error('read the obsolete binding'); },
  });
  const summary = marked(row, 'revocation_missing');
  assert.deepEqual(summary.transactionReadiness, row.transactionReadiness);
});

test('a missing or non-object revocation is marked revocation_missing', () => {
  marked(activeRow({ status: 'revoked' }), 'revocation_missing');
  for (const revocation of [null, [], 'marker', 1]) {
    marked(revokedRow({ revocation }), 'revocation_missing');
  }
});

test('invalid transaction readiness marks the row and removes its pricing hint', () => {
  const row = activeRow();
  row.pricing.priceHint = '5.0';
  const valid = row.transactionReadiness;
  assert.equal(projectSummary(row).pricingHint.priceHint, '5.0');
  delete row.transactionReadiness;
  marked(row, 'transaction_readiness_invalid');
  for (const transactionReadiness of [
    null, [], 'unassessed', { ...valid, disposition: 'assessed' }, { ...valid, extra: true },
    { disposition: 'unassessed' }, { ...valid, reason: '' }, { ...valid, reason: 1 }, { reason: 'only' },
  ]) {
    const summary = marked({ ...row, transactionReadiness }, 'transaction_readiness_invalid');
    assert.ok(!Object.hasOwn(summary, 'transactionReadiness'));
  }
  const revoked = revokedRow({ transactionReadiness: null });
  assert.deepEqual(marked(revoked, 'transaction_readiness_invalid').revocationBinding, revoked.revocation);
});

test('an active row with any revocation member is marked revocation_on_active_row', () => {
  for (const revocation of [null, false, revokedRow().revocation]) {
    marked(activeRow({ revocation }), 'revocation_on_active_row');
  }
});

test('only revocation supplies a binding and an old binding cannot override it', () => {
  const revocationBinding = { ...revokedRow().revocation, listingId: 'other' };
  const row = revokedRow({ revocationBinding });
  const result = projectSummary(row);
  assert.equal(result.contractProblem, undefined);
  assert.deepEqual(result.revocationBinding, row.revocation);
  assert.notEqual(result.revocationBinding, row.revocation);
  assert.notEqual(result.revocationBinding.markerAnchor, row.revocation.markerAnchor);
  row.revocation.markerAnchor.kind = 'changed';
  row.revocation.listingId = 'changed';
  assert.deepEqual(result.revocationBinding, revokedRow().revocation);
  assert.deepEqual(projectSummary(activeRow({ revocationBinding })), projectSummary(activeRow()));
});

test('each missing or malformed revocation member is reported by name', () => {
  const invalid = {
    sellerPrimaryClaim: ['', 1],
    listingId: ['', 1],
    listingVersion: [0, -1, 1.5, '1'],
    listingContentHash: ['A'.repeat(64), '1'.repeat(63), ['1'.repeat(64)]],
    logicalAddress: ['other:dacs1-revoked:', null],
    markerAnchor: [null, [], {}, { kind: 1, locator: '' }, { kind: '', locator: 1 },
      { kind: '', locator: '', extra: 1 }],
    markerContentHash: ['g'.repeat(64), '1'.repeat(65), null],
  };
  for (const [member, values] of Object.entries(invalid)) {
    const row = revokedRow();
    const problem = `revocation_member_invalid:${member}`;
    delete row.revocation[member];
    marked(row, problem);
    for (const value of values) {
      row.revocation[member] = value;
      marked(row, problem);
    }
  }
});

test('invalid observations are omitted and missing or unknown status drops the row', () => {
  const row = activeRow();
  const observed = row.catalogObservedAt;
  delete row.catalogObservedAt;
  const invalid = [null, new Date(observed).toISOString(), Number.MAX_SAFE_INTEGER + 1, 0.5];
  const candidates = invalid.map(catalogObservedAt => activeRow({ catalogObservedAt }));
  for (const candidate of [row, ...candidates]) {
    const summary = projectSummary(candidate);
    assert.ok(!Object.hasOwn(summary, 'catalogObservedAt'));
    assert.equal(summary.contractProblem, undefined);
  }
  for (const catalogObservedAt of [Number.MIN_SAFE_INTEGER, -1, 0, observed, observed + 1]) {
    assert.equal(projectSummary(activeRow({ catalogObservedAt })).catalogObservedAt, catalogObservedAt);
  }
  assert.equal(projectSummary(activeRow({ status: 'unknown' })), null);
  delete row.status;
  assert.equal(projectSummary(row), null);
});

test('unassessed readiness carries a bounded reason and grants nothing', () => {
  const row = activeRow();
  const result = projectSummary(row);
  assert.deepEqual(result.transactionReadiness, row.transactionReadiness);
  assert.notEqual(result.transactionReadiness, row.transactionReadiness);
  assert.deepEqual(result.pricingHint, row.pricing);
  for (const key of ['purchasable', 'available', 'availability', 'purchaseHint', 'reason', 'disposition']) {
    assert.ok(!Object.hasOwn(result, key));
  }
  row.transactionReadiness.reason = 'a'.repeat(500) + 'b';
  assert.equal(projectSummary(row).transactionReadiness.reason, 'a'.repeat(500));
  assert.equal(result.transactionReadiness.reason, 'catalog only');
});

test('revocation comparison values are preserved at their limits and refused above them', () => {
  const limits = {
    sellerPrimaryClaim: 'é'.repeat(512),
    listingId: 'é'.repeat(64),
    logicalAddress: 'dacs1-revoked:'.padEnd(512, 'é'),
    markerAnchor: { kind: 'k'.repeat(64), locator: 'l'.repeat(512) },
  };
  const row = revokedRow();
  Object.assign(row.revocation, limits);
  assert.deepEqual(projectSummary(row).revocationBinding, row.revocation);
  for (const [member, value] of Object.entries(limits)) {
    if (member === 'markerAnchor') continue;
    const revocation = { ...row.revocation, [member]: value + 'x' };
    marked(revokedRow({ revocation }), `revocation_member_invalid:${member}`);
  }
  for (const key of ['kind', 'locator']) {
    const over = structuredClone(row);
    over.revocation.markerAnchor[key] += 'x';
    marked(over, 'revocation_member_invalid:markerAnchor');
  }
});

test('revocation errors take precedence in contract order without echoing unknown names', () => {
  const row = revokedRow({ transactionReadiness: null });
  row.revocation.foreign = 'ignored';
  const members = Object.keys(revokedRow().revocation);
  for (const member of members.reverse()) {
    row.revocation[member] = null;
    const summary = marked(row, `revocation_member_invalid:${member}`);
    assert.ok(!Object.hasOwn(summary, 'transactionReadiness'));
  }
  marked(revokedRow({ revocation: { ...revokedRow().revocation, foreign: 1 } }), 'revocation_member_invalid:unknown');
  marked(revokedRow({ revocation: null, transactionReadiness: null }), 'revocation_missing');
  marked(activeRow({ revocation: null, transactionReadiness: null }), 'revocation_on_active_row');
});

test('a different revocation listing ID survives unchanged for the reader', () => {
  const row = revokedRow();
  row.revocation.listingId = 'other:listing';
  const summary = projectSummary(row);
  assert.equal(summary.contractProblem, undefined);
  assert.equal(summary.revocationBinding.listingId, 'other:listing');
});

test('projection caps display strings, including list elements, and keeps only whitelisted fields', () => {
  for (const extra of [0, 1]) {
    const text = cap => 'x'.repeat(cap) + 'y'.repeat(extra);
    const list = (count, cap) => [null, 1, ...Array.from({ length: count + 1 },
      (_, i) => String(i).padEnd(cap, 'z') + 'y'.repeat(extra))];
    const row = activeRow({
      seller: { primaryClaim: claim, displayName: text(200), extra: true },
      offering: {
        title: text(200), description: text(2000), category: text(64),
        tags: list(16, 32), rails: list(8, 64), extra: true,
      },
      pricing: { kind: text(32), priceHint: text(64), currency: text(16), unit: text(32), extra: true },
      publicEndpoint: text(512), artifactProfile: text(64), extra: true, purchasable: true,
    });
    const result = projectSummary(row);
    const expected = {
      listingId: 'svc-1', version: 1, contentHash: '1'.repeat(64), status: 'active',
      catalogObservedAt: activeRow().catalogObservedAt, anchor: activeRow().anchor,
      transactionReadiness: activeRow().transactionReadiness,
      seller: { primaryClaim: claim, displayName: 'x'.repeat(200) },
      title: 'x'.repeat(200), description: 'x'.repeat(2000), category: 'x'.repeat(64),
      tags: Array.from({ length: 16 }, (_, i) => String(i).padEnd(32, 'z')),
      rails: Array.from({ length: 8 }, (_, i) => String(i).padEnd(64, 'z')),
      pricingHint: { kind: 'x'.repeat(32), priceHint: 'x'.repeat(64), currency: 'x'.repeat(16), unit: 'x'.repeat(32) },
      publicEndpoint: 'x'.repeat(512), artifactProfile: 'x'.repeat(64),
    };
    assert.deepEqual(result, expected);
    row.seller.primaryClaim = otherClaim;
    row.anchor.locator = 'changed';
    row.transactionReadiness.reason = 'changed';
    row.offering.tags.fill('changed');
    row.offering.rails.length = 0;
    row.pricing.kind = 'changed';
    assert.deepEqual(result, expected);
  }
  const title = '🍏'.repeat(101);
  assert.equal(projectSummary(activeRow({ offering: { title } })).title, title.slice(0, 200));
});

test('projection rejects malformed rows and normalizes version', () => {
  const valid = activeRow({ listingId: '.a_B-~'.padEnd(128, '.'), version: Number.MAX_SAFE_INTEGER });
  const result = projectSummary(valid);
  for (const key of ['listingId', 'version', 'contentHash', 'status', 'seller']) {
    assert.deepEqual(result[key], valid[key]);
  }
  for (const raw of [null, 1, 'row', [], {}]) assert.equal(projectSummary(raw), null);
  const invalid = {
    listingId: ['', 'x'.repeat(129), '...', 'a/b', ['svc-1']],
    version: [0, 1.5, '1', Number.MAX_SAFE_INTEGER + 1],
    contentHash: ['a'.repeat(63), 'F'.repeat(64), ['a'.repeat(64)]],
    seller: [null, [], {}, ...[1, 'bad', 'key:' + 'a'.repeat(64), [claim]].map(primaryClaim => ({ primaryClaim }))],
    status: [null, 'ACTIVE'],
  };
  for (const [member, values] of Object.entries(invalid)) {
    for (const value of values) assert.equal(projectSummary(activeRow({ [member]: value })), null);
  }
});

test('listing anchors preserve both strings and refuse malformed pairs', () => {
  const anchor = { kind: 'storage-program', locator: 'dacs1listing-' + '1'.repeat(64) };
  assert.deepEqual(projectSummary(activeRow()).anchor, anchor);
  for (const pair of [{ kind: '', locator: '' }, { kind: ' other '.repeat(100), locator: 'long/'.repeat(200) }]) {
    assert.deepEqual(projectSummary(activeRow({ anchor: pair })).anchor, pair);
  }
  for (const pair of [null, [], {}, { kind: 'x' }, { ...anchor, kind: 1 }, { ...anchor, locator: 1 }, { ...anchor, extra: true }]) {
    assert.equal(projectSummary(activeRow({ anchor: pair })), null);
  }
});

test('malformed optional display fields use empty or absent values', () => {
  for (const offering of [null, [], 1, { title: 1, description: [], category: {}, tags: 'one', rails: false }]) {
    const result = projectSummary(activeRow({ offering, pricing: false, seller: { primaryClaim: claim } }));
    assert.equal(result.title, '');
    assert.equal(result.description, undefined);
    assert.equal(result.category, undefined);
    assert.equal(result.seller.displayName, undefined);
    assert.deepEqual(result.tags, []);
    assert.deepEqual(result.rails, []);
    assert.deepEqual(result.pricingHint, { kind: undefined, priceHint: undefined, currency: undefined, unit: undefined });
  }
});

test('the version helper returns a safe integer of at least 1 unchanged and refuses everything else with null', () => {
  assert.equal(normalizeVersion.length, 1);
  assert.equal(normalizeVersion(), null);
  for (const version of [activeRow().version, 2, Number.MAX_SAFE_INTEGER, 8, 42]) {
    assert.equal(normalizeVersion(version), version);
  }
  for (const value of [undefined, null, '1', '01', '1.0', ' 1', '1e0', Object(1), NaN, Infinity, -Infinity,
    0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, true, [1], {}]) {
    assert.equal(normalizeVersion(value), null);
  }
});

test('the claim helper returns a canonical Directory claim unchanged and refuses everything else with null', () => {
  assert.equal(claimIdentity.length, 1);
  assert.equal(claimIdentity(), null);
  assert.equal(claimIdentity(claim), claim);
  assert.equal(claimIdentity(otherClaim), otherClaim);
  for (const value of [undefined, null, 1, [claim], '', 'did:demos:agent:' + 'A'.repeat(64),
    claim.slice(0, -1), claim + '0', ' ' + claim, claim + ' ', 'key:' + 'a'.repeat(64),
    { toString: () => claim }]) {
    assert.equal(claimIdentity(value), null);
  }
});

test('seller projection validates its envelope and keeps row order', () => {
  const bundle = {
    bundleVersion: 1, presentedBy: claim, claims: [], presentation: {}, primaryClaim: otherClaim, extra: true,
  };
  const profile = { profile: 'legacy-sdk-v0.1', primaryClaim: claim, presentedBy: otherClaim };
  const first = activeRow({ seller: { primaryClaim: otherClaim } });
  const broken = revokedRow({ revocation: null });
  const last = revokedRow();
  const listings = [first, null, broken, first, last];
  const expected = { seller: { primaryClaim: claim }, listings: [first, broken, first, last].map(projectSummary) };
  assert.equal(expected.listings[1].contractProblem, 'revocation_missing');
  const answer = { listings, identity: bundle, extra: 'ignored' };
  const result = projectSeller(answer);
  assert.deepEqual(result, expected);
  assert.deepEqual(projectSeller({ listings, identity: profile }), expected);
  assert.deepEqual(projectSeller({ ...answer, listings: [] }), { seller: { primaryClaim: claim }, listings: [] });
  for (const ignored of [{}, null, 'ignored', []]) {
    assert.deepEqual(projectSeller({ ...answer, reputation: ignored, deals: ignored }), expected);
  }
  assert.deepEqual(projectSeller({
    ...answer,
    get reputation() { throw new Error('read reputation'); },
    get deals() { throw new Error('read deals'); },
  }), expected);

  for (const raw of [null, 1, [], { listings }, { seller: { primaryClaim: claim }, listings },
    { identity: bundle }, { ...answer, listings: {} }]) assert.equal(projectSeller(raw), null);
  for (const identity of [null, 1, [], {}, { primaryClaim: claim }, { profile: profile.profile, presentedBy: claim }]) {
    assert.equal(projectSeller({ listings, identity }), null);
  }
  for (const invalid of [null, 1, [claim], 'invalid', 'key:' + 'a'.repeat(64)]) {
    assert.equal(projectSeller({ listings, identity: { ...bundle, presentedBy: invalid } }), null);
    assert.equal(projectSeller({ listings, identity: { ...profile, primaryClaim: invalid } }), null);
  }
  bundle.presentedBy = otherClaim;
  first.seller.primaryClaim = claim;
  listings.length = 0;
  assert.deepEqual(result, expected);
});

test('seller projection examines only the first 200 input positions without refilling', () => {
  const listings = Array.from({ length: 201 }, (_, index) => activeRow({ version: index + 1 }));
  const answer = { identity: { presentedBy: claim }, listings };
  const expected = listings.slice(0, 200).map(projectSummary);
  assert.deepEqual(projectSeller(answer).listings, expected);
  listings[5] = null;
  expected.splice(5, 1);
  assert.deepEqual(projectSeller(answer).listings, expected);
});

test('the Directory module exports only the projection and client interface and contains no host literal', () => {
  assert.deepEqual(Object.keys(directory), [
    'CLAIM', 'EVIDENCE_PUBLIC', 'EVIDENCE_SIMULATED', 'LISTING_ID', 'SAFE_DECIMAL', 'SIMULATION_HEADER',
    'canonicalClaim', 'claimIdentity', 'createDirectoryClient', 'exactListingPin', 'fetchDirectoryJson', 'normalizeVersion',
    'parseDirectoryOrigin', 'projectSeller', 'projectSummary', 'readCapped', 'safeCursor',
    'sameClaim', 'selectSummaryFromSellerHistory',
  ]);
  assert.equal(projectSeller.length, 1);
  assert.equal(projectSummary.length, 1);
  assert.deepEqual(directory.LISTING_ID, /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/);
  assert.deepEqual(directory.CLAIM, /^did:demos:agent:[0-9a-f]{64}$/);
  assert.deepEqual(source.match(/^\s*import\b.*/gm), ["import { isDeepStrictEqual } from 'node:util';"]);
  assert.doesNotMatch(source, /https?:\/\//i);
});

const origin = 'https://directory.invalid';
const OTHER = `did:demos:agent:${'2'.repeat(64)}`;
const lookup = { listingId: 'report-one', version: 1, seller: claim };
const sellerUrl = origin + '/api/dacs/sellers/' + encodeURIComponent(claim);
const upperScheme = claim.replace('did:', 'DID:');
const wrongMethods = [claim, upperScheme].map(value => value.replace('demos:', 'DEMOS:'));
const marker = 'private-upstream-detail';
const bundle = { bundleVersion: 1, presentedBy: claim, claims: [{ ref: claim }], presentation: {} };
const fallback = {
  profile: 'legacy-sdk-v0.1', primaryClaim: claim, assurance: 'signing-key-only', identityLinks: [], limitation: 'fixture',
};

function json(body, init = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: 200, ...init, headers: { 'content-type': 'application/json; charset=utf-8', ...init.headers },
  });
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(new URL(url), init);
  };
  return { fetchImpl, calls };
}

function clientFor(handler, options) {
  return createDirectoryClient({ origin, fetchImpl: fakeFetch(handler).fetchImpl, ...options });
}

function history(listings) {
  return clientFor(() => json({ listings })).findSummary(lookup);
}

function refusal(message, causeCode = message, status, original) {
  return error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, message);
    assert.match(error.message, /^[a-z][a-z0-9_]{1,70}$/);
    assert.equal(error.causeCode, causeCode);
    assert.equal(error.status, status);
    assert.deepEqual(Object.keys(error).sort(), status === undefined ? ['causeCode'] : ['causeCode', 'status']);
    assert.deepEqual(JSON.parse(JSON.stringify(error)), status === undefined ? { causeCode } : { causeCode, status });
    assert.ok(!JSON.stringify([error.message, error.causeCode, error.status, Object.keys(error), error]).includes(marker));
    if (original) assert.equal(error.cause, original);
    return true;
  };
}

function foreignResponse(headers) {
  return Object.defineProperty(json({ listings: [] }, { headers }), 'url', { value: 'https://other.invalid/' + marker });
}

test('bounded fetch: request shape stays on the origin without credentials or redirects', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json({ listings: [catalogRow()], cursor: null, total: 1 }));
  const client = createDirectoryClient({ origin, fetchImpl, timeoutMs: 1000 });
  assert.ok(Object.isFrozen(client));
  const result = await client.search({ query: 'q'.repeat(400), category: 'c'.repeat(100), limit: 500, primaryClaim: claim });
  assert.deepEqual(result, {
    evidenceMode: 'public-directory-read', discoveryOnly: true, verified: false, total: 1,
    cursor: undefined, listings: [projectSummary(catalogRow())], rejected: 0,
  });
  const call = new URL(calls[0].url);
  assert.equal(call.origin, origin);
  assert.equal(call.pathname, '/api/dacs/listings');
  assert.deepEqual([...call.searchParams], [
    ['profile', 'dacs-v0.1'], ['limit', '50'], ['q', 'q'.repeat(200)], ['category', 'c'.repeat(64)], ['primaryClaim', claim],
  ]);
  const { signal, ...init } = calls[0].init;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(init, {
    method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', credentials: 'omit', cache: 'no-store',
  });
  await assert.rejects(client.search({ primaryClaim: 'did:demos:agent:nope' }), /invalid_seller_claim/);
  await assert.rejects(client.search({ cursor: '../x' }), /invalid_cursor/);
  assert.equal(calls.length, 1);
});

test('safe decimal cursors round trip with numeric versions and unsafe metadata is omitted', async () => {
  for (const version of [1_000_000_000, Number.MAX_SAFE_INTEGER]) {
    const cursor = String(version);
    const { fetchImpl, calls } = fakeFetch(() => json({ listings: [catalogRow({ version })], cursor }));
    const client = createDirectoryClient({ origin, fetchImpl });
    assert.equal((await client.search({ cursor })).cursor, cursor);
    assert.equal(new URL(calls[0].url).searchParams.get('cursor'), cursor);
    assert.equal((await client.findSummary({ ...lookup, version })).version, version);
    for (const bad of ['9007199254740992', '01', '-1', '1e9']) {
      await assert.rejects(client.search({ cursor: bad }), /invalid_cursor/);
    }
    assert.equal(calls.length, 2);
  }
  const page = await clientFor(() => json({ listings: [], cursor: 1, total: 1.5 })).search();
  assert.ok(!('cursor' in JSON.parse(JSON.stringify(page))));
  assert.equal(page.total, undefined);
});

test('bounded fetch refuses redirects, oversize bodies, wrong origin, non-JSON and reports upstream states as codes', async () => {
  const invalid = 'directory_response_invalid';
  const down = 'directory_unavailable';
  const cases = [
    [() => new Response(null, { status: 308, headers: { location: 'https://elsewhere.invalid/' } }), invalid],
    [() => { throw new TypeError('redirect'); }, down],
    [() => { throw new DOMException('timeout', 'TimeoutError'); }, down],
    [() => json('{}', { headers: { 'content-length': '5000000' } }), 'directory_response_too_large'],
    [() => json('x'.repeat(1_000_001)), 'directory_response_too_large'],
    [() => new Response('{"listings":[]}', { headers: { 'content-type': 'text/html' } }), invalid],
    [() => json('{not json'), invalid],
    [() => new Response(new Uint8Array([0xff, 0xfe, 0x7b]), { headers: { 'content-type': 'application/json' } }), invalid],
    [() => json({ listings: 'nope' }), invalid],
    [() => new Response(marker, { status: 500 }), down],
    [() => new Response('', { status: 403 }), down],
    [() => new Response('', { status: 404 }), 'directory_not_found'],
    [() => foreignResponse(), 'directory_origin_refused'],
  ];
  for (const [handler, expected] of cases) {
    await assert.rejects(clientFor(handler).search(), error => {
      assert.equal(error.message, expected);
      assert.match(error.message, /^[a-z][a-z0-9_]{1,70}$/);
      return true;
    });
  }
});

test('createDirectoryClient without an origin refuses directory_origin_required before fetch', () => {
  const { fetchImpl, calls } = fakeFetch(assert.fail);
  for (const options of [undefined, {}, { fetchImpl }, { origin: '', fetchImpl }]) {
    assert.throws(() => createDirectoryClient(options), refusal('directory_origin_required'));
  }
  assert.equal(calls.length, 0);
});

for (const [name, read] of [
  ['search', client => client.search()],
  ['seller', client => client.seller(claim)],
  ['findSummary', client => client.findSummary(lookup)],
]) {
  test(`${name} requires the entire media subtype to be JSON before parameters`, async () => {
    for (const type of ['application/json+xml', 'application/json-other', 'application/json.xml',
      'application/problem+json+zip', 'application/problem+json-other; charset=utf-8', 'application/json, text/plain']) {
      const client = clientFor(() => json({ listings: [catalogRow()] }, { headers: { 'content-type': type } }));
      await assert.rejects(read(client), refusal('directory_response_invalid', 'directory_content_type_invalid'));
    }
  });
}

test('search accepts JSON and structured JSON with optional parameters', async () => {
  for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/Problem+JSON',
    'application/vnd.dacs.v1+json \t; charset=UTF-8']) {
    const client = clientFor(() => json({ listings: [] }, { headers: { 'content-type': type } }));
    assert.deepEqual((await client.search()).listings, []);
  }
});

for (const [name, parse] of [
  ['origin parser', parseDirectoryOrigin],
  ['client', value => createDirectoryClient({ origin: value, fetchImpl: assert.fail })],
]) {
  test(`the ${name} refuses non-string origins without converting them`, () => {
    let converted = false;
    const convertible = { toString() { converted = true; return origin; } };
    for (const value of [{ toString: 'x' }, Object.create(null), convertible, null, false, 0, [origin], new URL(origin), Symbol()]) {
      assert.throws(() => parse(value), refusal('directory_origin_refused', 'directory_origin_invalid'));
    }
    assert.equal(converted, false);
  });
}

const unconvertibleCursors = [{ toString: 'x' }, Object.create(null), { [Symbol.toPrimitive]() { throw Error(marker); } }];

test('safeCursor returns false when cursor conversion fails', () => {
  for (const cursor of unconvertibleCursors) assert.equal(directory.safeCursor(cursor), false);
});

test('search refuses unconvertible cursors before fetch', async () => {
  const { fetchImpl, calls } = fakeFetch(assert.fail);
  const client = createDirectoryClient({ origin, fetchImpl });
  for (const cursor of unconvertibleCursors) await assert.rejects(client.search({ cursor }), { message: 'invalid_cursor' });
  assert.equal(calls.length, 0);
});

test('search sends the same decimal cursor it validated', async () => {
  let conversions = 0;
  const cursor = { toString() { return ++conversions === 1 ? '17' : 'invalid'; } };
  const { fetchImpl, calls } = fakeFetch(() => json({ listings: [] }));
  await createDirectoryClient({ origin, fetchImpl }).search({ cursor });
  assert.equal(new URL(calls[0].url).searchParams.get('cursor'), '17');
  assert.equal(conversions, 1);
});

test('the origin parser and client require canonical HTTPS origins and bounded read options', () => {
  assert.equal(parseDirectoryOrigin(origin), origin);
  assert.equal(createDirectoryClient({ origin }).origin, origin);
  for (const value of [undefined, '']) assert.throws(() => parseDirectoryOrigin(value), refusal('directory_origin_required'));
  for (const value of [
    'http://directory.invalid', 'http://127.0.0.1:8080', 'https://user:pw@directory.invalid',
    origin + '/', origin + '/api', origin + '?x=1', origin + '#f', 'ftp://directory.invalid', marker,
    'https://DIRECTORY.invalid', origin + ':443',
  ]) {
    const check = refusal('directory_origin_refused', 'directory_origin_invalid');
    assert.throws(() => parseDirectoryOrigin(value), check);
    assert.throws(() => createDirectoryClient({ origin: value }), check);
  }
  for (const timeoutMs of [0, 60_001, 1.5]) {
    assert.throws(() => createDirectoryClient({ origin, timeoutMs }), /directory_timeout_refused/);
  }
  for (const maxBytes of [0, 4_000_001, 1.5]) {
    assert.throws(() => createDirectoryClient({ origin, maxBytes }), /directory_max_bytes_refused/);
  }
  assert.throws(() => createDirectoryClient({ origin, fetchImpl: null }), /directory_fetch_unavailable/);
});

test('wrong request and response origins have a different cause from invalid configuration', async () => {
  const { fetchImpl, calls } = fakeFetch(() => foreignResponse());
  const mismatch = refusal('directory_origin_refused', 'directory_origin_mismatch');
  await assert.rejects(fetchDirectoryJson('https://other.invalid', { origin, fetchImpl }), mismatch);
  assert.equal(calls.length, 0);
  await assert.rejects(createDirectoryClient({ origin, fetchImpl }).search(), mismatch);
  assert.throws(() => createDirectoryClient({ origin: marker }), refusal('directory_origin_refused', 'directory_origin_invalid'));
});

test('an unavailable Directory rejects with directory_unavailable and its cause and returns no summary', async () => {
  const cause = new Error(marker);
  const client = clientFor(() => { throw cause; });
  await assert.rejects(client.findSummary(lookup), refusal('directory_unavailable', 'directory_network_failed', undefined, cause));
});

test('one deadline distinguishes header and body timeouts from connection failures and HTTP status', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetchWith = handler => fetchDirectoryJson(origin, {
    origin, fetchImpl: fakeFetch(handler).fetchImpl, timeoutMs: 100, maxBytes: 100,
  });
  for (const body of [false, true]) {
    const ready = Promise.withResolvers();
    const cause = new Error(marker);
    const pending = fetchWith((url, { signal }) => {
      if (!body) return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(cause));
        ready.resolve(signal);
      });
      return new Response(new ReadableStream({
        pull(controller) {
          signal.addEventListener('abort', () => controller.error(cause));
          ready.resolve(signal);
        },
      }), { headers: { 'content-type': 'application/json' } });
    });
    const signal = await ready.promise;
    t.mock.timers.tick(99);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    assert.equal(signal.aborted, true);
    const message = body ? 'directory_response_invalid' : 'directory_unavailable';
    await assert.rejects(pending, refusal(message, 'directory_timeout', undefined, cause));
  }
  const offline = new Error(marker);
  await assert.rejects(fetchWith(() => { throw offline; }), refusal('directory_unavailable', 'directory_network_failed', undefined, offline));
  await assert.rejects(fetchWith(() => json(marker, { status: 503 })), refusal('directory_unavailable', 'directory_http_status', 503));
});

function rejectedBody(cause) {
  return new Response(new ReadableStream({ start(controller) { controller.error(cause); } }),
    { headers: { 'content-type': 'application/json' } });
}

test('findSummary retains the original stream error when a body read fails before the deadline', async () => {
  const cause = new Error(marker);
  const client = clientFor(() => rejectedBody(cause));
  await assert.rejects(client.findSummary(lookup), refusal('directory_response_invalid', 'directory_network_failed', undefined, cause));
});

test('readCapped preserves aborted and failed stream causes and distinguishes the deadline', async () => {
  for (const expired of [true, false]) {
    const cause = expired ? new DOMException(marker, 'AbortError') : new Error('directory_response_too_large');
    const code = expired ? 'directory_timeout' : 'directory_network_failed';
    await assert.rejects(readCapped(rejectedBody(cause), 100, () => expired), refusal('directory_response_invalid', code, undefined, cause));
  }
});

test('malformed JSON, invalid UTF-8, wrong media, redirects and oversize bodies have distinct causes without upstream text', async () => {
  const headers = { 'content-type': 'application/json', 'x-detail': marker };
  for (const [response, code] of [
    [json('{' + marker, { headers }), 'directory_json_invalid'],
    [new Response(Uint8Array.of(0xff), { headers }), 'directory_encoding_invalid'],
    [json(marker, { headers: { 'content-type': 'text/' + marker } }), 'directory_content_type_invalid'],
    [json(marker, { status: 308, headers }), 'directory_redirect_refused'],
    [json(marker.repeat(10), { headers }), 'directory_response_too_large'],
  ]) {
    Object.defineProperty(response, 'url', { value: origin + '/' + marker });
    const message = code === 'directory_response_too_large' ? code : 'directory_response_invalid';
    await assert.rejects(clientFor(() => response, { maxBytes: 100 }).search(), refusal(message, code));
  }
});

test('readCapped cancels oversized replies before decoding and counts bytes across chunks', async () => {
  for (const declared of [true, false]) {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(0x61));
        controller.enqueue(Uint8Array.of(0xff));
      },
      cancel() { cancelled = true; },
    });
    const response = new Response(body, { headers: declared ? { 'content-length': '2' } : {} });
    await assert.rejects(readCapped(response, 1), refusal('directory_response_too_large'));
    assert.equal(cancelled, true);
    assert.equal(response.bodyUsed, true);
  }
  assert.equal(await readCapped(new Response('😀'), 4), '😀');
});

test('findSummary preserves HTTP 404 and other fetch causes and codes its own refusals', async () => {
  for (const [response, check] of [
    [json(marker, { status: 404 }), refusal('directory_not_found', 'directory_http_status', 404)],
    [json(marker, { status: 403 }), refusal('directory_unavailable', 'directory_http_status', 403)],
    [json('{'), refusal('directory_response_invalid', 'directory_json_invalid')],
    [json(null), refusal('directory_response_invalid')],
    [json({ listings: {} }), refusal('directory_response_invalid')],
    [json({ listings: [catalogRow(), revokedReport()] }), refusal('directory_listing_ambiguous')],
    [json({ listings: Array(201).fill(null) }), refusal('directory_list_oversize')],
  ]) await assert.rejects(clientFor(() => response).findSummary(lookup), check);
});

test('a successful history read without matching id, version and seller reports directory_listing_not_found', async () => {
  const rows = [catalogRow({ listingId: 'other' }), catalogRow({ version: 2 }), catalogRow({ seller: { primaryClaim: OTHER } })];
  await assert.rejects(history(rows), refusal('directory_not_found', 'directory_listing_not_found'));
});

for (const [reason, fields] of [
  ['invalid hash', { contentHash: 'invalid' }],
  ['missing anchor', { anchor: null }],
  ['invalid status', { status: 'unknown' }],
  ['noncanonical seller', { seller: { primaryClaim: upperScheme } }],
]) {
  const discarded = catalogRow({ ...fields, catalogObservedAt: 1 });
  test(`findSummary reports no match when the only row cannot be projected (${reason})`, async () => {
    assert.equal(projectSummary(discarded), null);
    await assert.rejects(history([discarded]), refusal('directory_not_found', 'directory_listing_not_found'));
  });

  test(`findSummary keeps only the projected match and its observation in either order (${reason})`, async () => {
    const valid = catalogRow();
    for (const rows of bothOrders(valid, discarded)) {
      assert.deepEqual(await history(rows), { ...projectSummary(valid), catalogObservations: [valid.catalogObservedAt] });
    }
  });
}

test('a discarded row never masks a projected contract problem', async () => {
  const marked = catalogRow({ transactionReadiness: null });
  for (const rows of bothOrders(marked, catalogRow({ anchor: null }))) {
    assert.equal((await history(rows)).contractProblem, 'transaction_readiness_invalid');
  }
});

test('a discarded row never masks ambiguous projected matches', async () => {
  const rows = [catalogRow(), revokedReport(), catalogRow({ anchor: null })];
  await assert.rejects(history(rows), refusal('directory_listing_ambiguous'));
});

test('seller rethrows HTTP 404 with status and preserves the original network failure', async () => {
  for (const status of [404, 503]) {
    const message = status === 404 ? 'directory_not_found' : 'directory_unavailable';
    await assert.rejects(clientFor(() => json(marker, { status })).seller(claim), refusal(message, 'directory_http_status', status));
  }
  const cause = new Error(marker);
  await assert.rejects(clientFor(() => { throw cause; }).seller(claim), refusal('directory_unavailable', 'directory_network_failed', undefined, cause));
});

test('seller reads a signed identity bundle and a legacy identity from the four-member Directory answer', async () => {
  const rows = [catalogRow(), catalogRow({ revocation: null }), null, catalogRow({ seller: { primaryClaim: OTHER } })];
  for (const identity of [bundle, fallback]) {
    for (const listings of [rows, []]) {
      const { fetchImpl, calls } = fakeFetch(() => json({ listings, identity, reputation: { ignored: true }, deals: [] }));
      const client = createDirectoryClient({ origin, fetchImpl });
      const result = await client.seller(claim);
      assert.deepEqual(result, {
        evidenceMode: 'public-directory-read', discoveryOnly: true, verified: false, found: true,
        seller: { primaryClaim: claim }, listings: listings.map(row => projectSummary(row)).filter(Boolean),
        rejected: listings.length ? 1 : 0,
      });
      if (listings.length) assert.equal(result.listings[1].contractProblem, 'revocation_on_active_row');
      await assert.rejects(client.seller('nobody'), /invalid_seller_claim/);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, sellerUrl);
      assert.equal(calls[0].init.method, 'GET');
    }
  }
});

test("seller rejects an identity with only the other shape's claim", async () => {
  for (const listings of [[catalogRow()], []]) {
    for (const body of [
      null, { seller: { primaryClaim: claim }, listings }, { identity: bundle }, { identity: bundle, listings: {} },
      ...[undefined, 'invalid'].flatMap(value => [
        { listings, identity: { ...bundle, presentedBy: value, primaryClaim: claim } },
        { listings, identity: { ...fallback, primaryClaim: value, presentedBy: claim } },
      ]),
    ]) await assert.rejects(clientFor(() => json(body)).seller(claim), refusal('directory_response_invalid'));
  }
});

function compactRow(index, offering) {
  return catalogRow({
    listingId: 'report-' + index, seller: { primaryClaim: claim }, anchor: { kind: 'storage', locator: 'a' },
    offering, pricing: undefined,
  });
}

test('seller projects 200 positions without refilling and lookup refuses the same 201-row history', async () => {
  const listings = Array.from({ length: 201 }, (_, i) => compactRow(i));
  listings[0] = null;
  listings[1].revocation = null;
  const client = clientFor(() => json({ listings, identity: bundle }));
  for (const page of [await client.seller(claim), await client.search()]) {
    assert.equal(page.listings.length, 199);
    assert.equal(page.rejected, 1);
    assert.equal(page.listings[0].contractProblem, 'revocation_on_active_row');
    assert.equal(page.listings.at(-1).listingId, 'report-199');
    assert.ok(!page.listings.some(row => row.listingId === 'report-200'));
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 128 * 1024);
  }
  await assert.rejects(client.findSummary(lookup), refusal('directory_list_oversize'));
});

test('search and seller responses enforce the UTF-8 model-output budget on a catalog within the fetch cap', async () => {
  const offering = { title: '😀'.repeat(100), description: '😀'.repeat(1000) };
  const listings = Array.from({ length: 180 }, (_, i) => compactRow(i, offering));
  const body = { identity: bundle, listings, cursor: '180', total: 180 };
  assert.ok(Buffer.byteLength(JSON.stringify(body)) < 1_000_000);
  const client = clientFor(() => json(body));
  for (const result of [await client.search(), await client.seller(claim)]) {
    assert.ok(result.listings.length > 0 && result.listings.length < listings.length);
    assert.equal(result.listings.length + result.rejected, listings.length);
    assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 128 * 1024);
    assert.ok(result.listings.every((row, i) => row.listingId === 'report-' + i));
  }
  assert.equal((await client.findSummary({ ...lookup, listingId: 'report-179' })).listingId, 'report-179');
});

test('a marked duplicate wins in both orders at equal, older and newer observation times', async () => {
  for (const rows of markedPairs()) {
    const summary = await history(rows);
    assert.equal(summary.contractProblem, 'transaction_readiness_invalid');
    assert.deepEqual(summary.catalogObservations, rows.map(row => row.catalogObservedAt));
  }
});

test('the lowest contract problem wins in both orders and equal problems keep the first row', async () => {
  for (const rows of problemPairs()) {
    assert.equal((await history(rows)).contractProblem, 'revocation_missing');
  }
  for (const rows of bothOrders(catalogRow({ revocation: null }), catalogRow({ revocation: null, catalogObservedAt: 1 }))) {
    assert.equal((await history(rows)).catalogObservedAt, rows[0].catalogObservedAt);
  }
  assert.equal((await history([catalogRow(), revokedReport(), ...problemPairs()[0]])).contractProblem, 'revocation_missing');
});

test('findSummary keeps every malformed readiness variant and active null revocation as a contract problem', async () => {
  for (const rows of readinessPairs()) assert.equal((await history(rows)).contractProblem, 'transaction_readiness_invalid');
  for (const rows of bothOrders(catalogRow(), catalogRow({ revocation: null }))) {
    assert.equal((await history(rows)).contractProblem, 'revocation_on_active_row');
  }
});

test('equivalent valid duplicates keep the older observation and conflicting hashes, locators, statuses or revocations are ambiguous', async () => {
  const first = catalogRow();
  const older = first.catalogObservedAt - 1;
  for (const rows of bothOrders(first, catalogRow({ catalogObservedAt: older, revocationBinding: {} }))) {
    assert.equal((await history(rows)).catalogObservedAt, older);
  }
  const changed = revokedReport();
  changed.revocation.markerContentHash = '3'.repeat(64);
  for (const rows of [
    ...bothOrders(first, catalogRow({ contentHash: 'a'.repeat(64) })),
    ...bothOrders(first, catalogRow({ anchor: { ...first.anchor, locator: 'another' } })),
    ...bothOrders(first, revokedReport()), ...bothOrders(revokedReport(), changed),
  ]) await assert.rejects(history(rows), refusal('directory_listing_ambiguous'));
});

test('fresh and future duplicate observations both reach the reader in either order', async () => {
  for (const { listings, expected } of observationPairs().future) {
    const summary = await history(listings);
    assert.equal(summary.catalogObservedAt, catalogRow().catalogObservedAt);
    assert.deepEqual(summary.catalogObservations, expected);
  }
});

test('missing, malformed, stale and boundary observations survive duplicate selection in either order', async () => {
  const { missing, malformed, stale, boundary } = observationPairs();
  for (const { listings, expected } of [...missing, ...malformed, ...stale, ...boundary]) {
    const summary = await history(listings);
    assert.deepEqual(summary.catalogObservations, expected);
    assert.equal(summary.catalogObservedAt, expected.includes(null) ? undefined : Math.min(...expected));
  }
});

test('a negative safe integer observation stays negative beside a fresh duplicate in either order', async () => {
  for (const { listings, expected } of observationPairs().negative) {
    assert.deepEqual((await history(listings)).catalogObservations, expected);
  }
});

test('a seller history over 200 rows refuses directory_list_oversize even when the first row matches', async () => {
  const rows = Array.from({ length: 200 }, () => catalogRow());
  assert.equal((await history(rows)).catalogObservations.length, 200);
  await assert.rejects(history([...rows, catalogRow()]), refusal('directory_list_oversize'));
});

test('the history bound runs before the first row getter or projection', () => {
  let touched = false;
  function trap() { touched = true; throw new Error('row accessed'); }
  const listings = Array(201).fill(null);
  listings[0] = { get listingId() { return trap(); } };
  assert.throws(() => selectSummaryFromSellerHistory({ listings }, lookup, trap), refusal('directory_list_oversize'));
  assert.equal(touched, false);
});

test('search with only the DID scheme uppercased keeps the matching seller and drops a valid foreign row', async () => {
  const listings = [catalogRow(), catalogRow({ seller: { primaryClaim: OTHER } })];
  const { fetchImpl, calls } = fakeFetch(() => json({ listings }));
  const client = createDirectoryClient({ origin, fetchImpl });
  const result = await client.search({ primaryClaim: upperScheme });
  assert.equal(new URL(calls[0].url).searchParams.get('primaryClaim'), claim);
  assert.deepEqual(result.listings, [projectSummary(listings[0])]);
  assert.equal(result.rejected, 0);
  for (const primaryClaim of wrongMethods) await assert.rejects(client.search({ primaryClaim }), /invalid_seller_claim/);
  assert.equal(calls.length, 1);
});

test('findSummary accepts an uppercase DID scheme alone and refuses an uppercase method', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json({ listings: [catalogRow()] }));
  const client = createDirectoryClient({ origin, fetchImpl });
  const result = await client.findSummary({ ...lookup, seller: upperScheme });
  assert.equal(result.seller.primaryClaim, claim);
  assert.equal(calls[0].url, sellerUrl);
  for (const bad of [{ listingId: 'a b' }, { version: 0 }, { version: '1' }, ...wrongMethods.map(seller => ({ seller }))]) {
    await assert.rejects(client.findSummary({ ...lookup, ...bad }), /invalid_listing_coordinates/);
  }
  assert.equal(calls.length, 1);
});

test('any nonempty simulation header permanently marks the client across plain and error replies', async () => {
  const rows = [catalogRow(), { listingId: 'x', evil: true }, catalogRow({ contentHash: 'zz' }), 'string-row', null];
  for (const value of ['fixture', 'tester-dashboard', 'simulated-fixture', '0', '', undefined]) {
    const headers = value === undefined ? {} : { 'x-dacs-simulation': value };
    const mode = value ? 'simulated-fixture' : 'public-directory-read';
    const replies = [json({ listings: rows, cursor: '50', total: 123 }, { headers }), json({ listings: [] }), json('', { status: 500 })];
    const client = clientFor(() => replies.shift());
    assert.equal(client.evidenceMode, 'public-directory-read');
    const page = await client.search();
    assert.equal(page.evidenceMode, mode);
    assert.equal(page.listings.length, 1);
    assert.equal(page.rejected, 4);
    assert.equal(page.cursor, '50');
    assert.equal(page.total, 123);
    assert.ok(!JSON.stringify(page).includes('evil'));
    assert.equal((await client.search()).evidenceMode, mode);
    await assert.rejects(client.search(), /directory_unavailable/);
    assert.equal(client.evidenceMode, mode);
  }
  const headers = { 'x-dacs-simulation': '0' };
  for (const response of [foreignResponse(headers), json('', { status: 308, headers }), json('', { status: 503, headers })]) {
    const replies = [response, json({ listings: [] })];
    const client = clientFor(() => replies.shift());
    await assert.rejects(client.search(), /directory_/);
    assert.equal(client.evidenceMode, 'simulated-fixture');
    assert.equal((await client.search()).evidenceMode, 'simulated-fixture');
  }
});
