// The offline tester's fixture directory serves rows that the installed client's directory reader lists: an epoch
// millisecond observation time and an unassessed transaction readiness, as the Directory row contract requires.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectoryClient } from '@kynesyslabs/dacs-client';
import { startFixtureDirectory } from '../bin/offline-fixtures/directory.mjs';
import { buildFixtureListing, createSyntheticSeller, directorySummary, storageLocator } from '../bin/offline-fixtures/seller.mjs';

const OBSERVED_AT = 1_770_000_000_000;

test('the offline fixture directory rows are listed by the installed client and a date-string observation is refused', async (t) => {
  const directory = await startFixtureDirectory({ now: () => OBSERVED_AT });
  t.after(() => directory.close());
  const seller = createSyntheticSeller();
  const listing = buildFixtureListing(seller, { now: OBSERVED_AT });
  directory.add(directorySummary(listing, storageLocator('offline-row'), OBSERVED_AT), listing);
  const client = createDirectoryClient({ origin: directory.url });

  const page = await client.search({ limit: 10 });
  assert.deepEqual([page.listings.length, page.rejected], [1, 0]);
  assert.equal(page.listings[0].catalogObservedAt, OBSERVED_AT);
  const found = await client.findSummary({ listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim });
  assert.equal(found.listingId, listing.listingId);

  const other = buildFixtureListing(seller, { now: OBSERVED_AT, listingId: 'date-string-row' });
  directory.add(directorySummary(other, storageLocator('date-string-row'), new Date(OBSERVED_AT).toISOString()), other);
  const mixed = await client.search({ limit: 10 });
  assert.deepEqual([mixed.listings.map((row) => row.listingId), mixed.rejected], [[listing.listingId], 1]);
});
