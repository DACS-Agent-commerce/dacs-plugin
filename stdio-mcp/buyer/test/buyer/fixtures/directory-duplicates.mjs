import { activeRow, revokedRow } from './directory-rows.mjs';

const now = activeRow().catalogObservedAt;
const fresh = now - 3_600_000;
const readiness = { disposition: 'unassessed', reason: 'fixture' };

/** Builds a matching catalog row, allowing one field at a time to vary. */
export function catalogRow(overrides = {}) {
  return activeRow({
    listingId: 'report-one', catalogObservedAt: fresh, transactionReadiness: { ...readiness },
    ...overrides,
  });
}

/** Builds a revoked row for the same listing. */
export function revokedReport() {
  const { revocation } = revokedRow();
  return catalogRow({ status: 'revoked', revocation: { ...revocation, listingId: 'report-one' } });
}

/** Returns both possible history orders for two rows. */
export function bothOrders(first, second) {
  return [[first, second], [second, first]];
}

/** Pairs a valid row with a marked one at equal, earlier and later times. */
export function markedPairs() {
  return [fresh, fresh - 1, fresh + 1].flatMap(catalogObservedAt =>
    bothOrders(catalogRow(), catalogRow({ transactionReadiness: null, catalogObservedAt })));
}

/** Returns competing contract errors in both orders. */
export function problemPairs() {
  return bothOrders(
    catalogRow({ status: 'revoked' }),
    catalogRow({ transactionReadiness: null, catalogObservedAt: fresh + 1 }),
  );
}

/** Pairs each malformed readiness value with a matching valid row. */
export function readinessPairs() {
  return [
    undefined, null, [], 'unassessed', { ...readiness, disposition: 'assessed' },
    { ...readiness, extra: true }, { disposition: 'unassessed' }, { ...readiness, reason: '' },
    { ...readiness, reason: 1 }, { reason: 'only' },
  ].flatMap(transactionReadiness => bothOrders(catalogRow(), catalogRow({ transactionReadiness })));
}

/** Returns ordered rows and their expected observation values, including the freshness boundary. */
export function observationPairs() {
  function pair(value, expected = value) {
    return bothOrders(catalogRow(), catalogRow({ catalogObservedAt: value })).map(listings => ({
      listings, expected: listings[0].catalogObservedAt === fresh ? [fresh, expected] : [expected, fresh],
    }));
  }
  return {
    future: pair(now + 1),
    missing: pair(undefined, null),
    malformed: pair('invalid', null),
    boundary: pair(now - 86_400_000),
    stale: pair(now - 86_400_001),
    negative: pair(-1),
  };
}
