const T0 = 1_793_102_400_000;

/** Returns a fresh active Directory row with the supplied field changes. */
export function activeRow(overrides = {}) {
  const contentHash = '1'.repeat(64);
  return {
    listingId: 'svc-1',
    version: 1,
    contentHash,
    anchor: { kind: 'demos-storage-program', locator: `dacs1listing-${contentHash}` },
    seller: { primaryClaim: `did:demos:agent:${contentHash}`, displayName: 'Seller 1' },
    offering: { title: 'Service 1', category: 'ai.translation', tags: ['text', 't1'], rails: ['demos-native:DEM'] },
    pricing: { kind: 'fixed', priceHint: '1.5', currency: 'DEM', unit: 'job' },
    status: 'active',
    catalogObservedAt: T0,
    transactionReadiness: { disposition: 'unassessed', reason: 'catalog only' },
    ...overrides,
  };
}

/** Returns a fresh revoked row with a complete marker before applying overrides. */
export function revokedRow(overrides = {}) {
  const row = activeRow();
  return {
    ...row,
    status: 'revoked',
    revocation: {
      sellerPrimaryClaim: row.seller.primaryClaim,
      listingId: row.listingId,
      listingVersion: row.version,
      listingContentHash: row.contentHash,
      logicalAddress: `dacs1-revoked:${row.listingId}`,
      markerAnchor: { kind: row.anchor.kind, locator: `dacs1-revoked-${row.contentHash}` },
      markerContentHash: '2'.repeat(64),
    },
    ...overrides,
  };
}
