// What the Directory and the node of a world in factory-world.mjs say about its one Listing, as a test sets it. Everything else in that world keeps
// its own answers.
import { contentHash, encodeAddressSegment } from '@kynesyslabs/dacs/canonical';
import { signedBytes } from '@kynesyslabs/dacs/crypto';
import { badAnswer } from './bad-answer.mjs';
import { row } from '../buyer/fixtures/listing.mjs';

/** Where the node keeps the revocation marker of the Listing. */
export const MARKER_LOCATOR = `stor-${'b'.repeat(40)}`;
const HOUR = 3_600_000;

/** The signed revocation of `listing` by `seller`: the `marker` on chain, and what the Directory's `row` says about it. */
export function revocationOf(listing, seller, now) {
  const { listingId, listingVersion } = listing, listingContentHash = contentHash(listing), marker = { listingId, listingVersion, listingContentHash, revokedAt: now - 1000, reason: 'withdrawn' };
  marker.signature = { algorithm: 'ed25519', signer: seller.claim, value: seller.sign(signedBytes('dacs-revocation:v1:', contentHash(marker))).toString('base64url') };
  return { marker, row: { status: 'revoked', revocation: { sellerPrimaryClaim: seller.claim, listingId, listingVersion, listingContentHash, markerContentHash: contentHash(marker),
    logicalAddress: `dacs1-revoked:${encodeAddressSegment(seller.claim)}:${listingId}:v${listingVersion}`, markerAnchor: { kind: 'storage-program', locator: MARKER_LOCATOR } } } };
}

/**
 * Create the answers. The world takes `directory` and `chain`, and `attach(world)` gets it back. `show(changes)` says what holds from then on:
 * - `listing` is offered in the place of the world's own, `stored` is its copy on chain, and `marker` its revocation marker there;
 * - `rows` has the changes of each Directory row for it, one row for each;
 * - `bad` is `{locator, kind, seen}`: the node answers a read of that program as `badAnswer` does.
 */
export function createShownListing() {
  let world, shown = {};
  const offered = () => shown.listing ?? world.listing;
  // One time for all rows of an answer: the clock runs, so rows with `{}` would sometimes differ by a millisecond.
  const rows = () => {
    const catalogObservedAt = world.clock.now() - HOUR;
    return (shown.rows ?? [{}]).map(changes => row(offered(), { anchor: { kind: 'storage-program', locator: world.locator }, catalogObservedAt,
      offering: { title: offered().offering.title }, pricing: { kind: 'fixed' }, ...changes }));
  };
  function directory({ pathname }) {
    if (pathname.startsWith('/api/dacs/sellers/')) return Response.json({ identity: offered().seller.identity, reputation: {}, deals: [], listings: rows() });
    return Response.json(pathname === '/api/dacs/listings' ? { listings: rows() } : offered());
  }
  function chain(message, data, init) {
    if (!['storage-program', 'getStorageProgram'].includes(message)) return undefined;
    const { storageAddress } = data, { bad } = shown;
    if (storageAddress === bad?.locator) return badAnswer(bad.kind, bad.seen, init.signal);
    const stored = { [world.locator]: shown.stored ?? offered(), [MARKER_LOCATOR]: shown.marker }[storageAddress];
    if (!stored) return undefined;
    const program = { success: true, storageAddress, owner: `0x${world.request.seller.split(':').at(-1)}`, data: stored };
    return Response.json(message === 'storage-program' ? program : { result: 200, response: program, require_reply: false, extra: '' });
  }
  return { directory, chain, attach(attached) { world = attached; }, show(changes = {}) { shown = changes; } };
}
