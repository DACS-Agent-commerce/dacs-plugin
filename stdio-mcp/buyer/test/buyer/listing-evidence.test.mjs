import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogSurfaces, contractRefusal, directoryCauseOf, isListingAnchorKind } from '../../src/listing-evidence.mjs';
import { createDirectoryClient } from '../../src/directory.mjs';
import indexedRow from './fixtures/indexed-row.json' with { type: 'json' };

test('the Directory indexer publishes a supported Listing anchor through the seller history client', async () => {
  const directory = createDirectoryClient({
    origin: 'https://directory.invalid',
    fetchImpl: async () => Response.json({ listings: [indexedRow] }),
  });
  const { listingId, version, seller } = indexedRow;
  const summary = await directory.findSummary({ listingId, version, seller: seller.primaryClaim });
  assert.equal(contractRefusal(summary), null);
  assert.deepEqual(summary.anchor, indexedRow.anchor);
  assert.equal(isListingAnchorKind(summary.anchor.kind), true);
});

for (const kind of ['demos-storage-program', 'unknown']) {
  test(`the Listing reader refuses the unsupported anchor kind ${kind}`, () => {
    assert.equal(isListingAnchorKind(kind), false);
  });
}

test('known contract problems refuse before an anchor read and foreign marks refuse as directory_row_invalid', () => {
  const members = ['sellerPrimaryClaim', 'listingId', 'listingVersion', 'listingContentHash',
    'logicalAddress', 'markerAnchor', 'markerContentHash', 'unknown'];
  for (const reason of ['revocation_missing', 'revocation_on_active_row', 'transaction_readiness_invalid',
    ...members.map(member => 'revocation_member_invalid:' + member)]) {
    assert.deepEqual(contractRefusal({ contractProblem: reason }), { reason });
  }
  assert.equal(contractRefusal({}), null);
  for (const contractProblem of ['foreign', 'revocation_member_invalid:text', '', null, false, {}]) {
    assert.deepEqual(contractRefusal({ contractProblem }), { reason: 'directory_row_invalid' });
  }
});

const now = 1_800_000_000_000;
const catalog = { kind: 'catalog', status: 'active' };

test('every catalog observation is retained in order without replacing a missing or stale time', () => {
  const binding = { listingId: 'fixture' };
  const revoked = { ...catalog, status: 'revoked', binding };
  assert.deepEqual(catalogSurfaces({
    status: 'revoked', revocationBinding: binding, catalogObservedAt: now,
    catalogObservations: [now + 1, null, now - 86_400_001, now - 86_400_000, now, 0],
  }), [
    { ...revoked, catalogObservedAt: now + 1 }, revoked,
    { ...revoked, catalogObservedAt: now - 86_400_001 },
    { ...revoked, catalogObservedAt: now - 86_400_000 },
    { ...revoked, catalogObservedAt: now }, { ...revoked, catalogObservedAt: 0 },
  ]);
  assert.deepEqual(catalogSurfaces({ status: 'active', catalogObservations: [1.5, '1', 2 ** 53] }),
    [catalog, catalog, catalog]);
});

test('negative catalog observations keep their row position without a surface time', () => {
  const fresh = { ...catalog, catalogObservedAt: now };
  const project = catalogObservations => catalogSurfaces({ ...fresh, catalogObservations });
  assert.deepEqual(project([-1, now]), [catalog, fresh]);
  assert.deepEqual(project([now, -1]), [fresh, catalog]);
});

test('missing, malformed or empty catalog observations yield no revocation surfaces', () => {
  for (const catalogObservations of [undefined, null, '1', {}, []]) {
    assert.deepEqual(catalogSurfaces({ status: 'active', catalogObservedAt: now, catalogObservations }), []);
  }
});

test('only a valid directory_http_status exposes directoryStatus', () => {
  const failure = (causeCode, status) => Object.assign(Error('upstream'), { causeCode, status, cause: 'private' });
  const directoryCause = 'directory_http_status';
  for (const status of [100, 503, 599]) {
    assert.deepEqual(directoryCauseOf(failure(directoryCause, status)), { directoryCause, directoryStatus: status });
  }
  for (const status of [99, 600, 400.5, '404', undefined]) {
    assert.deepEqual(directoryCauseOf(failure(directoryCause, status)), { directoryCause });
  }
  for (const code of ['directory_origin_required', 'directory_origin_invalid', 'directory_timeout',
    'directory_network_failed', 'directory_redirect_refused', 'directory_origin_mismatch',
    'directory_content_type_invalid', 'directory_encoding_invalid', 'directory_json_invalid',
    'directory_response_too_large', 'directory_list_oversize', 'directory_listing_not_found',
    'directory_listing_ambiguous', 'directory_response_invalid']) {
    assert.deepEqual(directoryCauseOf(failure(code, 503)), { directoryCause: code });
  }
  for (const error of [failure('upstream', 503), Error(directoryCause), null, directoryCause,
    { causeCode: directoryCause, status: 503 }]) {
    assert.deepEqual(directoryCauseOf(error), { directoryCause: 'directory_cause_unknown' });
  }
});
