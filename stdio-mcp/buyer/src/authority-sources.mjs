// The local evidence that relates a seller to this buyer: a registered Listing for discovery, or the buyer's own saved purchase for a job.
// Every read checks that one Listing again on the Directory and the chain, and then the seller's signed enrollment under it. Nothing here
// signs, sends or saves, and no answer here approves a purchase or a payment.
import {isDeepStrictEqual} from 'node:util';
import {ReadOnlyListingError} from '@kynesyslabs/dacs-client/listing/read-only';
import {DACS_SELLER_DISCOVERY_FORMAT, TESTNET_PROFILE_TP1} from '@kynesyslabs/dacs/wire';
import {exactListingPin} from './directory.mjs';

const REQUIRED = {readOnlyVerifier: 'verify', store: 'findByJobId', enrollments: 'openEnrollmentReader', clock: 'now'};
const CHANGED = 'authority_evidence_changed', FAILED = 'authority_source_failed';
const refusal = code => Object.assign(new Error(code), {code});
/** The refusal of a failed read. A code of the sources stays; the text and the cause of a failure do not. */
const withoutText = error => refusal(/^(authority|enrollment|purchase)_[a-z_]+$/.test(error?.code) ? error.code : FAILED);

/** Whether these signed entries admit `seller`: exactly one entry, of this seller and for no single job, not revoked, with evidence, and with the
 * buyer's own network `profile` and modules. This is what the client's authority reader and its wire check ask of an entry. */
const admits = (entries, seller, profile) => entries.length === 1 && entries.every(entry => entry?.claim === seller && !Object.hasOwn(entry, 'jobId') && entry.revoked === false
  && typeof entry.evidence === 'string' && entry.evidence !== '' && isDeepStrictEqual(entry.profile, profile) && isDeepStrictEqual(entry.modules, TESTNET_PROFILE_TP1.tuple));

/**
 * Creates the three readers the client's authority reader takes, `registerVerifiedListing(pin)` and `isAdmitted(pin, {profile, signal})`. `store` is
 * the job lookup of the open purchase store and `enrollments` opens one enrollment reader per read. Throws TypeError('authority_source_invalid') with
 * the `option`.
 * - `registerVerifiedListing` takes `{listingId, version, seller, contentHash, anchor}` of a Listing the purchase verifier just admitted. It
 *   replaces the seller's earlier registration, and throws authority_registration_invalid for anything less.
 * - `listings.isRegistered(seller)` is about discovery only. A Listing that is no longer the registered one ends the registration.
 * - `participantImplementations.entriesFor(claim, {sessionId, signal})` needs the read's own `sessionId`. It answers every signed entry,
 *   revoked ones included, and leaves the choice to its caller. It rejects when the Listing or the evidence is missing, or changed meanwhile.
 * - `isAdmitted({listingId, version, seller, contentHash}, {profile, signal})` is about a purchase that is not saved yet. The caller has just checked
 *   this Listing. It answers whether the signed list admits the seller for it now, and rejects when there is no verified answer. Its only time limit
 *   is that of the client's enrollment reader: 10 seconds for the whole read, READ_DEADLINE_MS there. No answer is kept.
 */
export function createStdioAuthoritySources({readOnlyVerifier, store, enrollments, clock} = {}) {
  const given = {readOnlyVerifier, store, enrollments, clock}, code = 'authority_source_invalid';
  const option = Object.keys(REQUIRED).find(name => typeof given[name]?.[REQUIRED[name]] !== 'function');
  if (option) throw Object.assign(new TypeError(code), {code, option});
  // The registered Listing of each seller. A new registration is a new entry, also for the same Listing.
  const registered = new Map();
  let registrations = 0;

  /** Whether the Listing is on the Directory and the chain now, with the bytes and the anchor of this pin. */
  async function isCurrent(pin) {
    const {listingId, version, seller} = pin;
    try {
      const verdict = await readOnlyVerifier.verify({listingId, version, seller, fresh: true});
      return verdict?.disposition === 'verified' && isDeepStrictEqual(exactListingPin(verdict), pin);
    } catch (error) {
      if (error instanceof ReadOnlyListingError) return false;
      throw refusal(FAILED);
    }
  }
  function endRegistration(entry) { if (registered.get(entry.pin.seller) === entry) registered.delete(entry.pin.seller); }
  async function isRegistered(seller) {
    const entry = registered.get(seller);
    if (!entry) return false;
    const current = await isCurrent(entry.pin), now = registered.get(seller);
    if (now && now !== entry) throw refusal(CHANGED);
    if (!current) endRegistration(entry);
    return current && now === entry;
  }

  /** The evidence that relates `claim` to this scope, as it is now: its registration, or the parties and the Listing of that one job. */
  function evidenceFor(claim, sessionId) {
    if (sessionId === DACS_SELLER_DISCOVERY_FORMAT) return registered.get(claim) ?? null;
    const saved = store.findByJobId(sessionId);
    if (!saved || saved.terms.seller.claim !== claim) return null;
    const {accountId, terms: {buyer: {wallet}, protocol: {jobId}, listing}} = saved, pin = exactListingPin({...listing, seller: claim});
    return pin && {accountId, wallet, jobId, pin};
  }
  async function readEntries(claim, {sessionId, signal}) {
    const evidence = evidenceFor(claim, sessionId);
    if (!evidence) throw refusal('authority_evidence_missing');
    const requireSame = () => { if (!isDeepStrictEqual(evidenceFor(claim, sessionId), evidence)) throw refusal(CHANGED); };
    const {listingId, version, contentHash} = evidence.pin, current = await isCurrent(evidence.pin);
    requireSame();
    if (!current) {
      endRegistration(evidence);
      throw refusal('authority_listing_not_current');
    }
    const reader = await enrollments.openEnrollmentReader(claim, {listingId, version, contentHash});
    let entries;
    try {
      requireSame();
      entries = await reader.entriesFor(claim, {sessionId, signal});
    } finally { await reader.close(); }
    requireSame();
    return entries;
  }
  async function readAdmission({listingId, version, seller, contentHash}, {profile, signal}) {
    const reader = await enrollments.openEnrollmentReader(seller, {listingId, version, contentHash});
    let entries;
    try { entries = await reader.entriesFor(seller, {signal}); } finally { await reader.close(); }
    if (!Array.isArray(entries)) throw refusal(FAILED);
    return admits(entries, seller, profile);
  }

  return Object.freeze({
    async isAdmitted(pin, options) { try { return await readAdmission(pin, options); } catch (error) { throw withoutText(error); } },
    listings: Object.freeze({isRegistered}),
    purchases: Object.freeze({
      findByJobId(jobId) { try { return store.findByJobId(jobId); } catch (error) { throw withoutText(error); } },
    }),
    participantImplementations: Object.freeze({
      async entriesFor(claim, {sessionId, signal} = {}) {
        try { return await readEntries(claim, {sessionId, signal}); } catch (error) { throw withoutText(error); }
      },
    }),
    registerVerifiedListing(listing) {
      const pin = exactListingPin(listing);
      if (!pin) throw refusal('authority_registration_invalid');
      registered.set(pin.seller, Object.freeze({pin, registration: registrations += 1}));
    },
  });
}
