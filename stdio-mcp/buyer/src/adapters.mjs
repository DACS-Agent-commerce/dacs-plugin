// No wallet loader, signing API, RPC or broadcast implementation in this entry.
/** Evidence label for local simulations. */
export const EVIDENCE_MODE = 'simulated-fixture';
/** Network named by the simulated offer and receipt. */
export const NETWORK = 'demos-testnet';
/** Return synthetic terms valid for five minutes. */
export function fixtureOffer(now = Date.now()) {
  return {listingId: 'fixture-report', version: 1, seller: 'fixture-seller',
    payee: 'fixture-payee', title: 'Synthetic report (untrusted seller text)',
    price: {kind: 'fixed', amount: '1', currency: 'DEM'}, network: NETWORK,
    rail: 'pay-dem', deliverableHash: 'synthetic-report-v1', expiresAt: now + 300_000};
}
/** Return a snapshot seller. Unknown listing IDs are refused. */
export function createFixtureSeller(offer, {now = Date.now} = {}) {
  let snapshot = structuredClone(offer ?? fixtureOffer(now()));
  function current() {
    // Default seller renews only after expiration: stable terms throughout an
    // approval, fresh quotes for a long-running Desktop process. Explicit test
    // offers remain immutable and may expire to exercise refusal.
    if (offer === undefined && snapshot.expiresAt <= now()) snapshot = fixtureOffer(now());
    return snapshot;
  }
  return {async list() { return [structuredClone(current())]; },
    async quote(id) { const value = current(); if (id !== value.listingId) throw Error('unknown_listing'); return structuredClone(value); }};
}
const MAX_BYTES = 65_536, MAX_LISTINGS = 100, TIMEOUT_MS = 3000;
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
    if (!Array.isArray(rows) || rows.length > MAX_LISTINGS) throw Error('invalid_listings');
    return rows;
  }
  return {list, quote};
}
/** Return simulated actions that record calls without signing or spending. */
export function createOfflineWallet() {
  const calls = [];
  return {mode: EVIDENCE_MODE, calls,
    // Approval 1 (Start): nothing is signed or anchored; every write is simulated.
    async start(intent, purchaseId) {
      calls.push(structuredClone({intent, purchaseId, step: 'start'}));
      const simulated = {signature: null, state: 'simulated'};
      return {kind: 'purchase-start', purchaseId,
        writes: {delegation: {...simulated}, identityPresentation: {...simulated}, agreementSignature: {...simulated},
          agreementAnchor: {transactionHash: null, state: 'simulated'}},
        actualFeeOs: '0', reservedMaximumOs: '0'};
    },
    async purchase(terms, purchaseId) {
      calls.push(structuredClone({terms, purchaseId, step: 'purchase'}));
      return {kind: 'simulated-receipt', purchaseId, walletCall: calls.length,
        network: NETWORK, amount: terms.price.amount, currency: 'DEM',
        actualSpendOs: '0', transactionHash: null, chainSettlement: 'not-performed',
        delivery: 'not-verified', dacsJobId: null};
    }};
}
