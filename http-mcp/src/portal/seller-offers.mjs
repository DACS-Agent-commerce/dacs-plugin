// The one place where a person of this server puts a seller on their own list. Only the page's two routes call it.
const LINK_MS = 1_800_000, KEY_MS = 600_000, MOST = 1_000;
const STATES = Object.freeze({ 'ADMISSION-NOT-LISTED': 'not-listed', 'ADMISSION-OTHER-VERSION': 'other-version' });

const textOf = (versions) => Object.entries(versions).map(([name, version]) => `${name} ${version}`).join(', ');

/**
 * `listFor(accountId)` is one person's store (createOwnListStore), `expect` the SDK's expectParticipant and `pin` this
 * program's own version pin. `readListing(listing)` checks the signed Listing and answers `{ party, named }`: the
 * seller's claim, and the versions that the document itself names, or null.
 */
export function createSellerOffers({ listFor, expect, pin, readListing, now, newId }) {
  const links = new Map(), keys = new Map();
  const keep = (map, entry) => {
    for (const [id, { until }] of map) if (until <= now() || map.size >= MOST) map.delete(id);
    const id = newId();
    map.set(id, entry);
    return id;
  };
  const valid = (map, id) => {
    const entry = map.get(id);
    return entry !== undefined && now() < entry.until ? entry : null;
  };
  const stateOf = (accountId, party, link) => {
    let list;
    try { list = listFor(accountId).read(accountId); } catch { list = undefined; }
    const answer = expect(list, pin, { jobId: link, role: 'seller', party });
    return answer.ok ? 'listed' : STATES[answer.error.code] ?? 'unreadable';
  };
  return Object.freeze({
    /** A link for the chat to show. It names a Listing and an account, and adds nobody. */
    link: ({ accountId, listing }) => keep(links, { accountId, listing, until: now() + LINK_MS }),
    /** Whose link it is, or null. The route asks for this account's wallet session before anything else. */
    owner: (link) => valid(links, link)?.accountId ?? null,
    /** What the page shows, with a key only where the button may stand. */
    async offer({ link }) {
      const asked = valid(links, link);
      if (asked === null) return null;
      const { party, named } = await readListing(asked.listing);
      const state = stateOf(asked.accountId, party, link);
      const namesOther = named !== null && Object.entries(named).some(([name, version]) => pin.modules[name] !== version) ? textOf(named) : null;
      const mayAdd = namesOther === null && (state === 'not-listed' || state === 'other-version');
      return {
        offer: { party, state, base: pin.base, versions: textOf(pin.modules), namesOther },
        pageKey: mayAdd ? keep(keys, { link, party, until: now() + KEY_MS }) : null,
      };
    },
    /** Writes one entry: the seller that this page showed. A key is used up by being sent. */
    add({ link, party, pageKey }) {
      const asked = valid(links, link), shown = valid(keys, pageKey);
      keys.delete(pageKey);
      if (asked === null || shown === null || shown.link !== link || shown.party !== party) return { added: false };
      listFor(asked.accountId).add(party, now());
      return { added: stateOf(asked.accountId, party, link) === 'listed' };
    },
  });
}
