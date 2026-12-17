import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as directory from '../../src/directory.mjs';
import { activeRow, revokedRow } from './fixtures/directory-rows.mjs';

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
  const anchor = { kind: 'demos-storage-program', locator: 'dacs1listing-' + '1'.repeat(64) };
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
  assert.doesNotMatch(source, /^\s*import\b/m);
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

test('the projection exports only the six Directory names and contains no host literal', () => {
  assert.deepEqual(Object.keys(directory), [
    'CLAIM', 'LISTING_ID', 'claimIdentity', 'normalizeVersion', 'projectSeller', 'projectSummary',
  ]);
  assert.equal(projectSeller.length, 1);
  assert.equal(projectSummary.length, 1);
  assert.deepEqual(directory.LISTING_ID, /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/);
  assert.deepEqual(directory.CLAIM, /^did:demos:agent:[0-9a-f]{64}$/);
  assert.doesNotMatch(source, /https?:\/\//i);
});
