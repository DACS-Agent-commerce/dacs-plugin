// Sellers for tests. Nothing under buyer/src imports this file.
import {sha256Hex} from '@kynesyslabs/dacs/canonical';
import {NETWORK} from '../../src/adapters.mjs';
import {supportedListing} from './listing-verifier.mjs';

const EVIDENCE_MODE = 'simulated-fixture';
/** Return synthetic terms valid for five minutes. */
export function fixtureOffer(now = Date.now()) {
  return {listingId: 'fixture-report', version: 1, seller: 'fixture-seller',
    payee: 'fixture-payee', title: 'Synthetic report (untrusted seller text)',
    price: {kind: 'fixed', amount: '1', currency: 'DEM'}, network: NETWORK,
    rail: 'pay-dem', deliverableHash: 'synthetic-report-v1', expiresAt: now + 300_000};
}
/** The supported Listing with the terms of an offer, marked as simulated. Its signatures are zeros, and nobody checked them. */
export function offeredListing(offer) {
  const seller = 'did:demos:agent:' + sha256Hex(offer.seller), zero = Buffer.alloc(64).toString('base64url');
  const listing = supportedListing({listingId: offer.listingId, version: offer.version, seller});
  listing.seller.identity.presentation = {kind: 'per-claim', signatures: [{ref: seller, signature: zero}]};
  listing.offering.title = offer.title;
  listing.pricing.price.amount = offer.price.amount;
  Object.assign(listing, {validity: {notBefore: 0, notAfter: offer.expiresAt}, signature: {algorithm: 'ed25519', signer: seller, value: zero}});
  return {disposition: EVIDENCE_MODE, listing, payee: offer.payee, network: offer.network, expiresAt: offer.expiresAt};
}
/** Return a snapshot seller. Unknown listing IDs are refused. */
export function createFixtureSeller(offer, {now = Date.now} = {}) {
  let snapshot = structuredClone(offer ?? fixtureOffer(now()));
  function current() {
    // Default seller renews only after expiration: stable terms throughout an
    // approval, fresh quotes for a long-running process. Explicit test
    // offers remain immutable and may expire to exercise refusal.
    if (offer === undefined && snapshot.expiresAt <= now()) snapshot = fixtureOffer(now());
    return snapshot;
  }
  return {async list() { return [structuredClone(current())]; },
    async quote(id) { const value = current(); if (id !== value.listingId) throw Error('unknown_listing'); return structuredClone(value); }};
}
const MAX_BYTES = 65_536, TIMEOUT_MS = 3000;
/** Return a bounded fixture reader or refuse a non-loopback origin. */
export function createLoopbackSeller(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('fixture_url_refused');
  async function read(path) {
    const controller = new AbortController();
    const {signal} = controller;
    let reader, timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = Error('fixture_timeout');
        reject(error);
        controller.abort(error);
      }, TIMEOUT_MS);
    });
    async function receive() {
      const response = await fetch(new URL(path, url), {redirect: 'error', signal});
      if (signal.aborted || !response.ok || response.headers.get('x-dacs-simulation') !== EVIDENCE_MODE) {
        await response.body?.cancel();
        throw Error('fixture_read_refused');
      }
      reader = response.body.getReader();
      let total = 0;
      const parts = [];
      for (;;) {
        const {done, value} = await reader.read();
        signal.throwIfAborted();
        if (done) return JSON.parse(Buffer.concat(parts).toString('utf8'));
        total += value.length;
        if (total > MAX_BYTES) throw Error('fixture_response_too_large');
        parts.push(value);
      }
    }
    try { return await Promise.race([receive(), deadline]); }
    finally { clearTimeout(timer); reader?.cancel().catch(() => {}); }
  }
  async function quote(id) {
    const path = `/quote/${encodeURIComponent(id)}`;
    // '.' and '..' are valid Listing IDs but URL dot segments ('/quote/..' resolves
    // to '/', even as %2e%2e): refuse before any request rather than read another route.
    if (new URL(path, url).pathname !== path) throw Error('unknown_listing');
    return read(path);
  }
  async function list() {
    const rows = await read('/listings');
    if (!Array.isArray(rows)) throw Error('invalid_listings');
    return rows;
  }
  return {list, quote};
}
