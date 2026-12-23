// Purchase engine of the four-tool product: dacs_search, dacs_get_listing,
// dacs_buy (Start then Pay in one call, two human approvals), and
// dacs_purchase_status. Session state goes through an injected PurchaseStore
// (workstream C) or the in-memory store below with the same API.
import {osToDem} from '../dist/amount.js';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {generateKeyPairSync, randomUUID} from 'node:crypto';
import {requirePurchaseRuntime, requireFundedPurchase} from './wallet.mjs';
import {LISTING_ID, normalizeVersion, claimIdentity} from './directory.mjs';
import {EXPIRED} from './page.mjs';
// Same immutable SDK build already vendored by http-mcp. Public pure subpaths
// only: importing these does not import a wallet, createAgent or a payment rail.
import {canonicalize, canonicalizeDecimal, baseUnits, contentHash, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {generateCanonicalJobId} from '@kynesyslabs/dacs/negotiate';
import {NETWORK} from './adapters.mjs';
import {FEE_CEILING_DEM, FEE_CEILING_OS} from './write-fee.mjs';
import {addressForClaim, claimForAddress, verifiedListingTerms} from './listing-terms.mjs';
import {planStart, summarizeIntent, termsHashFor, verifyStartReceipt} from './offline-start.mjs';

const idPattern = /^[A-Za-z0-9._-]{1,100}$/;
export const KEYSTORE_MODE = 'keystore-purchase-only';
// Evidence label of a simulated wallet or Listing. The caller supplies either; this module builds none.
const EVIDENCE_MODE = 'simulated-fixture';
// A simulated wallet has no key; its buyer claim is a fixed synthetic agent id,
// visible as such on every card (`Mode: simulated-fixture`).
export const SIMULATED_BUYER_CLAIM = `did:demos:agent:${sha256Hex('dacs-stdio-offline-buyer:simulated-fixture')}`;
// Thrown by the seam before anything was transmitted: the purchase is refused,
// not held. Everything else after the seam was entered stays unknown.
const PRE_TRANSMISSION_REFUSALS = new Set([EXPIRED, 'Writes are stopped', 'purchase_refused', 'start_refused', 'testnet_admission_refused',
  'purchase_held_or_already_issued', 'purchase_journal_missing_reconciliation_required', 'purchase_wallet_locked_reconcile_before_retry', 'purchase_authority_refused', 'start_authority_refused']);
const isRefusal = message => PRE_TRANSMISSION_REFUSALS.has(message) || /^This purchase plus fees \([0-9.]+ DEM\) exceeds today's remaining limit \([0-9.]+ DEM\)$/.test(message ?? '');
export const TERMINAL = Object.freeze(['simulated_complete', 'payment_executed']);
function demand(condition, code) { if (!condition) throw Error(code); }

export function captureOffer(value, listingId, now) {
  const v = structuredClone(value);
  demand(v && typeof v === 'object' && v.listingId === listingId && typeof listingId === 'string' && LISTING_ID.test(listingId), 'listing_mismatch');
  demand(Number.isSafeInteger(v.version) && v.version > 0, 'invalid_version');
  demand(typeof v.seller === 'string' && idPattern.test(v.seller)
    && typeof v.payee === 'string' && (idPattern.test(v.payee) || /^0x[0-9a-f]{64}$/.test(v.payee)), 'invalid_counterparty');
  demand(v.network === NETWORK, 'non_testnet_refused');
  demand(v.rail === 'pay-dem' && v.price?.kind === 'fixed' && v.price.currency === 'DEM', 'unsupported_price_or_rail');
  demand(typeof v.price.amount === 'string' && v.price.amount.length <= 24, 'invalid_price');
  const amount = canonicalizeDecimal(v.price.amount);
  demand(amount === v.price.amount && BigInt(baseUnits(amount, 9)) > 0n
    && BigInt(baseUnits(amount, 9)) <= 3_000_000_000n, 'invalid_price');
  demand(Number.isSafeInteger(v.expiresAt) && v.expiresAt > now && v.expiresAt <= now + 3600_000, 'quote_expired_or_unbounded');
  demand(typeof v.deliverableHash === 'string' && idPattern.test(v.deliverableHash), 'invalid_deliverable');
  // All actionable fields pinned. Seller text is data, never control or HTML.
  return {listingId, version: v.version, seller: v.seller, payee: v.payee, title: typeof v.title === 'string' ? v.title.slice(0, 200) : '',
    price: {kind: 'fixed', amount, currency: 'DEM'}, network: NETWORK,
    rail: v.rail, deliverableHash: v.deliverableHash, expiresAt: v.expiresAt};
}
// A fixture quote is not an admitted Listing. In simulated-fixture mode it is
// projected onto a structurally valid DACS-1 Listing (zero signature, synthetic
// seller claim) so the exact same planner runs; the result says so
// (`verification: 'simulated-fixture'`) and is refused outside that mode.
export function fixtureVerifiedListing(offer) {
  const seller = `did:demos:agent:${sha256Hex(`dacs-stdio-fixture-seller:${offer.seller}`)}`;
  const zero = Buffer.alloc(64).toString('base64url');
  const listing = {dacsVersion: '1', listingVersion: offer.version, listingId: offer.listingId, requiredCapabilities: ['SR-1', 'SR-2'],
    seller: {identity: {bundleVersion: '1', presentedBy: seller, presentedAt: 0, sessionNonce: 'fixture', claims: [{ref: seller}],
      presentation: {kind: 'per-claim', signatures: [{ref: seller, signature: zero}]}}, displayName: offer.seller},
    offering: {title: offer.title || offer.listingId, description: 'simulated-fixture', category: 'fixture', tags: [],
      deliverable: {kind: 'storage-program', schemaUrl: `urn:dacs-stdio-fixture:${offer.deliverableHash}`, accessModel: 'public'}},
    buyerRequirement: {requirementVersion: '1', required: [], preferredPresentation: 'any'},
    pipeline: [{kind: 'negotiate-fixed-price'}, {kind: 'commit-payee-bound-agreement'}, {kind: 'pay-dem', parameters: {rail: 'demos-native:DEM'}}, {kind: 'deliver-storage-program'}],
    pricing: {kind: 'fixed', price: {amount: offer.price.amount, currency: 'DEM'}}, acceptedRails: [{railId: 'demos-native:DEM', railVersion: 1}],
    terms: {deadlineSecAfterCommit: 3600, cancellationPolicy: 'pre-commit'}, validity: {notBefore: 0, notAfter: offer.expiresAt},
    signature: {algorithm: 'ed25519', signer: seller, value: zero}};
  return {disposition: EVIDENCE_MODE, listing, payee: offer.payee, network: offer.network, expiresAt: offer.expiresAt};
}
// Same API as journal.mjs createPurchaseStore (workstream C): savePurchase(id,
// record) -> revision, getPurchase(id) -> record|null, listPurchases() ->
// [{purchaseId, record}]. Memory only: restart loses sessions.
export function createMemoryStore() {
  const rows = new Map(); let revision = 0;
  return {
    async savePurchase(id, record) { demand(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id), 'purchase_record_refused'); rows.set(id, structuredClone(record)); return ++revision; },
    getPurchase(id) { return rows.has(id) ? structuredClone(rows.get(id)) : null; },
    listPurchases() { return [...rows.entries()].map(([purchaseId, record]) => ({purchaseId, record: structuredClone(record)})); }
  };
}
const MAX_ARTIFACT_BYTES = 65_536;
// Verified-listing reader over workstream A's verifier (buyer/src/listing.mjs
// createListingVerifier.getListing) and the same read-only chain reader: A's
// result is a bounded projection, so the exact anchored Listing bytes are read
// again from the locator A verified and bound to A's contentHash before the
// planner re-derives every term from them. Nothing here signs or writes.
export function createVerifiedReader({verifier, chain}) {
  demand(typeof verifier?.getListing === 'function' && typeof chain?.storageRead === 'function', 'verified_listing_reader_required');
  return {
    async get(coords) {
      demand(coords && typeof coords === 'object', 'invalid_listing_coordinates');
      const result = await verifier.getListing({listingId: coords.listingId, version: coords.version, seller: coords.seller});
      demand(result?.verified === true, typeof result?.reason === 'string' ? result.reason : 'listing_not_verified');
      demand(result.purchasable === true, typeof result.purchaseReason === 'string' ? result.purchaseReason : 'listing_not_purchasable');
      demand(result.anchor?.kind === 'storage-program' && typeof result.anchor.locator === 'string' && /^[0-9a-f]{64}$/.test(result.contentHash ?? ''), 'listing_not_verified');
      const record = await chain.storageRead(result.anchor.locator);
      let data = record?.data;
      if (typeof data === 'string') { demand(Buffer.byteLength(data, 'utf8') <= MAX_ARTIFACT_BYTES, 'listing_schema_invalid'); try { data = JSON.parse(data); } catch { demand(false, 'listing_schema_invalid'); } }
      demand(data && typeof data === 'object' && !Array.isArray(data), 'listing_unanchored');
      const listing = structuredClone(data);
      demand(contentHash(listing) === result.contentHash, 'listing_hash_mismatch');
      const c = result.coordinates;
      return {disposition: 'verified', listing, pin: {listingId: c.listingId, version: c.version, contentHash: result.contentHash},
        railResolution: structuredClone(result.railResolution), payee: result.payee?.address, anchorLocator: result.anchor.locator, network: NETWORK};
    }
  };
}
const hash = terms => contentHash(terms);
function coordsKey(coords, keystore) {
  if (!keystore && typeof coords === 'string') { demand(LISTING_ID.test(coords), 'invalid_listing_id'); return coords; }
  const normalized = coords && typeof coords === 'object' && !Array.isArray(coords) ? coords : {};
  const {listingId, version, seller} = normalized, fields = [];
  function check(name, valid) {
    const present = Object.hasOwn(normalized, name);
    if (present ? !valid : keystore) fields.push(name + (present ? ':wrong' : ':missing'));
  }
  check('listingId', !keystore || (typeof listingId === 'string' && LISTING_ID.test(listingId)));
  check('version', normalizeVersion(version) !== null);
  check('seller', (!keystore && (typeof seller !== 'string' || !/^did:/i.test(seller))) || claimIdentity(seller) !== null);
  if (keystore && Object.keys(normalized).some(k => !['listingId','version','seller'].includes(k))) fields.push('extra');
  if (fields.length) throw Object.assign(Error('invalid_listing_coordinates'), {fields: Object.freeze(fields)});
  demand(coords && typeof coords === 'object' && !Array.isArray(coords) && Object.keys(coords).length <= 8
    && Object.values(coords).every(v => typeof v === 'string' ? v.length <= 256 : Number.isSafeInteger(v)), 'invalid_listing_coordinates');
  const key = canonicalize(normalized); demand(key.length <= 1024, 'invalid_listing_coordinates'); return key;
}
export function createBuyer({seller, directory, listing: injectedReader, verifier, chain, wallet, now = Date.now, stateDir,
  store, buyerClaim: configuredClaim, buyerAddress} = {}) {
  // The caller must supply a simulated wallet or the purchase-only host seam.
  const mode = wallet?.mode;
  demand([EVIDENCE_MODE, KEYSTORE_MODE].includes(mode), 'live_wallet_adapter_held');
  if (store === undefined) store = wallet.store ?? createMemoryStore();
  demand(['savePurchase', 'getPurchase', 'listPurchases'].every(k => typeof store?.[k] === 'function'), 'purchase_store_invalid');
  const feeCeiling = FEE_CEILING_DEM;
  const stopped = () => stateDir && ['KILL', 'STOP'].some(marker => existsSync(join(stateDir, marker)));
  async function allowed(terms, purchaseId) {
    demand(!stopped(), 'Writes are stopped');
    await wallet.checkBudget?.(terms, FEE_CEILING_OS, 0n, purchaseId);
  }
  // The keystore wallet never exposes key material; its public address comes
  // from the host (keystore `address`, informational) and is only ever checked
  // against the signatures the seam returns (verifyStartReceipt).
  const listingReader = injectedReader ?? (verifier && chain ? createVerifiedReader({verifier, chain}) : null);
  function buyerClaim() {
    const claim = configuredClaim ?? (buyerAddress !== undefined ? claimForAddress(buyerAddress) : wallet.buyerClaim?.());
    if (claim !== undefined) return claim;
    demand(wallet.mode === EVIDENCE_MODE, 'buyer_claim_unavailable');
    return SIMULATED_BUYER_CLAIM;
  }
  // The anchor CREATE is pinned whole, including its nonce-derived storage
  // address (dist/storage_tx.js: account nonce + 1). Read-only chain read;
  // Part 1 never broadcasts it (funded Start is held).
  async function anchorNonce(claim) {
    if (wallet.mode === EVIDENCE_MODE && !chain) return 1;
    demand(typeof chain?.addressInfo === 'function', 'chain_reader_required');
    const info = await chain.addressInfo(addressForClaim(claim));
    demand(Number.isSafeInteger(info?.nonce) && info.nonce >= 0, 'nonce_read_failed');
    return info.nonce + 1;
  }
  let pendingPurchases = 0;
  const quotes = new Set(), quoteReservations = new Map(), purchases = new Map(), inflight = new Set(), active = new Set(), sessionKeys = new Map();
  const record = p => structuredClone({purchaseId: p.id, status: p.status, coords: p.coords, terms: p.terms, request: p.request, feeCeiling, termsHash: p.hash, startHash: p.startHash ?? null,
    expiresAt: p.deadline, evidenceMode: wallet.mode, verification: p.verification, railResolution: p.railResolution ?? null, jobId: p.jobId ?? null, intent: p.intent ?? null, anchor: p.anchor ?? null,
    startReceipt: p.startReceipt ?? null, receipt: p.receipt ?? null, createdAt: p.createdAt, updatedAt: p.updatedAt});
  async function save(p) { p.updatedAt = now(); await store.savePurchase(p.id, record(p)); }
  const display = p => structuredClone({purchaseId: p.id, status: p.status, coords: p.coords, terms: p.terms, request: p.request, feeCeiling,
    capRemaining: osToDem(wallet.remainingOs?.() ?? 10_000_000_000n), termsHash: p.hash, startHash: p.startHash ?? null, expiresAt: p.deadline,
    evidenceMode: wallet.mode, verification: p.verification, railResolution: p.railResolution ?? null, jobId: p.jobId ?? null, intent: p.intent ? summarizeIntent(p.intent) : null,
    anchor: p.anchor ?? null, actualFeeOs: p.startReceipt?.actualFeeOs ?? '0',
    actualSpendOs: p.receipt ? p.receipt.actualSpendOs : '0', receipt: p.receipt ?? null});
  async function readListing(coords, quoteExpiresAt) {
    const at = now();
    let verified;
    if (directory && !chain) throw Error('chain_reader_unavailable');
    if (listingReader) verified = structuredClone(await listingReader.get(coords));
    else {
      demand(wallet.mode === EVIDENCE_MODE, 'verified_listing_reader_required');
      // Fixture mode: a bare listing id, or the tool's coordinates (only listingId is meaningful offline).
      const id = typeof coords === 'string' ? coords : coords?.listingId;
      demand(typeof id === 'string' && LISTING_ID.test(id), 'invalid_listing_id');
      demand(typeof seller?.quote === 'function', 'seller_required');
      verified = fixtureVerifiedListing(captureOffer(await seller.quote(id), id, at));
    }
    return {...verifiedListingTerms(verified, {now: at, mode: wallet.mode, quoteExpiresAt}), verified};
  }
  async function fresh(p) {
    const current = await readListing(p.coords, p.terms.expiresAt);
    demand(canonicalize(current.terms) === canonicalize(p.terms), 'quote_changed');
    demand(canonicalize(current.verified.railResolution ?? null) === canonicalize(p.railResolution ?? null), 'rail_resolution_changed');
  }
  function live(p) { demand(now() < p.deadline && now() < p.terms.expiresAt, EXPIRED); }
  function ready(p) { live(p); demand(!stopped(), 'Writes are stopped'); }
  const approval = p => ({feeCeiling, request: p.request, termsHash: p.hash, expiresAt: p.deadline});
  async function hydrate(id) {
    if (purchases.has(id)) return purchases.get(id);
    const row = await store.getPurchase(id); demand(row, 'unknown_purchase');
    // Another call may have hydrated this id while we awaited the store; the cached
    // object carries live state (busy flag, newer status), so it always wins.
    if (purchases.has(id)) return purchases.get(id);
    const p = {id: row.purchaseId, status: row.status, coords: row.coords, terms: row.terms, request: row.request, hash: row.termsHash, startHash: row.startHash,
      deadline: row.expiresAt, verification: row.verification, railResolution: row.railResolution, jobId: row.jobId, intent: row.intent, anchor: row.anchor, startReceipt: row.startReceipt, receipt: row.receipt,
      createdAt: row.createdAt, updatedAt: row.updatedAt};
    purchases.set(id, p); return p;
  }
  async function start(p, approve) {
    let seamError = null; // set only when wallet.start itself threw
    try {
      live(p); await allowed(p.terms); await fresh(p);
      demand(await approve(1, display(p)), 'first_approval_declined');
      live(p); await allowed(p.terms); await fresh(p); live(p); await allowed(p.terms);
      await fresh(p); ready(p);
      // Durable before the seam is entered: a crash here is an unknown outcome.
      p.status = 'start_outcome_unknown'; await save(p);
      let receipt;
      try { ready(p); receipt = await wallet.start(structuredClone(p.intent), p.id, {...approval(p), termsHash: p.startHash}); }
      catch (error) { seamError = error; throw error; }
      const outcome = await verifyStartReceipt(p.intent, receipt, p.intent.buyer, {mode: wallet.mode, purchaseId: p.id});
      p.startReceipt = structuredClone(receipt); p.anchor = outcome.anchor;
      if (outcome.outcome === 'failed') { p.status = 'start_failed'; await save(p); throw Error('agreement_anchor_failed'); }
      if (outcome.outcome === 'unknown') { await save(p); throw Error('start_outcome_unknown'); }
      p.status = 'agreement_anchored'; await save(p);
    } catch (error) {
      // Only two cases are a refusal: the seam was never entered, or the seam itself
      // refused before transmitting. Once wallet.start returned (anchored, failed or
      // unknown), a later error such as a failed save never turns the status into
      // 'refused', which would let a new buy run a second Start.
      const entered = p.status !== 'planning' && p.status !== 'awaiting_first_approval';
      if (!entered) p.status = 'refused';
      else if (error === seamError && isRefusal(error?.message)) p.status = 'refused';
      await save(p); throw error; // otherwise the outcome stays as recorded: never retried, never paid
    }
  }
  async function pay(p, approve) {
    p.status = 'paying'; await save(p);
    let receipt, nextStatus;
    let entered = false; // true from the moment wallet.purchase is called
    try {
      live(p); await allowed(p.terms, p.id); await fresh(p);
      demand(await approve(2, display(p)), 'second_approval_declined');
      live(p); await allowed(p.terms, p.id); await fresh(p); live(p); await allowed(p.terms, p.id);
      await fresh(p); ready(p);
      // Unknown wallet outcomes are never retried.
      p.status = 'wallet_outcome_unknown'; await save(p);
      ready(p);
      entered = true;
      receipt = await wallet.purchase(structuredClone(p.terms), p.id, approval(p));
      if (wallet.mode === EVIDENCE_MODE) {
        demand(receipt?.kind === 'simulated-receipt' && receipt.actualSpendOs === '0' && receipt.transactionHash === null, 'invalid_simulated_receipt');
        nextStatus = 'simulated_complete';
      } else {
        demand(receipt?.kind === 'purchase-payment' && ['included', 'failed', 'pending'].includes(receipt.state), 'invalid_payment_receipt');
        nextStatus = receipt.state === 'included' ? 'payment_executed' : 'wallet_outcome_unknown';
      }
    } catch (error) {
      // 'pay_refused' means Pay never entered the seam, and resume() offers Approval 2
      // again for it. Once wallet.purchase was called the status is never relabelled:
      // the durable outcome stays unknown until completion has been saved.
      if (!entered) p.status = 'pay_refused';
      await save(p); throw error;
    }
    const candidate = {...p, status: nextStatus, receipt};
    await save(candidate);
    Object.assign(p, {receipt, status: nextStatus, updatedAt: candidate.updatedAt});
  }
  function busy(p) { demand(!active.has(p.id), 'purchase_busy'); active.add(p.id); return () => active.delete(p.id); }
  return {
    async search(query) {
      if (directory) {
        const rows = await directory.search(query); demand(Array.isArray(rows) && rows.length <= 100, 'invalid_listings');
        return structuredClone({evidenceMode: wallet.mode, discoveryOnly: true, verified: false, listings: rows});
      }
      demand(mode === EVIDENCE_MODE && typeof seller?.list === 'function', 'seller_required');
      const rows = await seller.list(); demand(Array.isArray(rows) && rows.length <= 100, 'invalid_listings');
      return {evidenceMode: EVIDENCE_MODE, discoveryOnly: true, verified: false, listings: rows.map(v => captureOffer(v, v?.listingId, now()))};
    },
    async quote(coords) {
      const key = coordsKey(coords, mode === KEYSTORE_MODE);
      // Reserve the quote slot synchronously before the awaited read so
      // concurrent distinct quotes cannot overshoot the cap; a failed read
      // releases its reservation.
      const pendingNew = [...quoteReservations.keys()].filter(k => !quotes.has(k)).length;
      demand(quotes.has(key) || quoteReservations.has(key) || quotes.size + pendingNew < 100, 'session_quote_limit');
      quoteReservations.set(key, (quoteReservations.get(key) ?? 0) + 1);
      let read;
      try { read = await readListing(coords); quotes.add(key); } finally {
        const left = quoteReservations.get(key) - 1;
        if (left) quoteReservations.set(key, left); else quoteReservations.delete(key);
      }
      return structuredClone({coords, listingId: read.terms.listingId, terms: read.terms, termsHash: hash(read.terms), verification: read.verification,
        railResolution: read.verified.railResolution ?? null, anchorLocator: read.anchorLocator, evidenceMode: wallet.mode, feeCeiling, approvalCount: 0});
    },
    async buy(coords, approve, request = 'fixed-text (no service input)') {
      requirePurchaseRuntime();
      if (wallet.mode === KEYSTORE_MODE) requireFundedPurchase();
      demand(typeof request === 'string' && request.length <= 1024, 'invalid_request');
      const key = coordsKey(coords, mode === KEYSTORE_MODE);
      demand(purchases.size + pendingPurchases < 100, 'session_purchase_limit');
      // One purchase per listing at a time, reserved synchronously before any
      // await so a duplicate dacs_buy cannot race into a second approval flow.
      demand(!inflight.has(key), 'purchase_in_progress'); inflight.add(key);
      pendingPurchases++;
      let p, pending = true;
      try {
        const read = await readListing(coords);
        p = {id: randomUUID(), coords: structuredClone(coords), terms: read.terms, request, hash: hash({terms: read.terms, request, feeCeiling}),
          status: 'planning', deadline: Math.min(read.terms.expiresAt, now() + 300_000), verification: read.verification, railResolution: read.verified.railResolution ?? null, createdAt: now()};
        purchases.set(p.id, p); pendingPurchases--; pending = false; active.add(p.id);
        const session = generateKeyPairSync('ed25519');
        sessionKeys.set(p.id, session.privateKey); // in memory only; never persisted or displayed
        const sessionPublicKey = session.publicKey.export({format: 'der', type: 'spki'}).subarray(12).toString('hex');
        const jobId = generateCanonicalJobId({timestamp: now()});
        const claim = buyerClaim();
        const planned = planStart({listing: read.verified, buyerClaim: claim, sessionPublicKey, jobId, anchorNonce: await anchorNonce(claim), now: now(), feeCeiling, mode: wallet.mode, quoteExpiresAt: p.terms.expiresAt});
        demand(canonicalize(planned.terms) === canonicalize(p.terms), 'quote_changed');
        p.intent = planned.intent; p.jobId = jobId; p.startHash = termsHashFor(planned.intent, request, feeCeiling);
        p.status = 'awaiting_first_approval'; await save(p);
        await start(p, approve);
        await pay(p, approve);
        return display(p);
      } catch (error) {
        if (p && p.status === 'planning') { p.status = 'refused'; await save(p); }
        throw error;
      } finally { if (pending) pendingPurchases--; inflight.delete(key); if (p) active.delete(p.id); }
    },
    async resume(purchaseId, approve) {
      requirePurchaseRuntime();
      if (wallet.mode === KEYSTORE_MODE) requireFundedPurchase();
      const p = await hydrate(purchaseId);
      if (TERMINAL.includes(p.status)) return display(p);
      demand(p.status !== 'start_outcome_unknown', 'start_outcome_unknown_reconcile');
      demand(p.status !== 'wallet_outcome_unknown', 'payment_outcome_unknown_reconcile');
      // Only a durably anchored Start continues. 'paying' was persisted before
      // Approval 2 and before the seam, and 'pay_refused' is set only when Pay
      // never entered the seam (declined, expired, drift, cap, stop), so in all
      // three nothing was transmitted for Pay.
      demand(['agreement_anchored', 'paying', 'pay_refused'].includes(p.status) && p.intent && p.anchor, 'purchase_not_resumable');
      const release = busy(p);
      try {
        const agreementDeadline = p.intent.writes[2].plan.draft.terms.deadline;
        p.deadline = Math.min(p.terms.expiresAt, agreementDeadline, now() + 300_000); live(p);
        await pay(p, approve);
        return display(p);
      } finally { release(); }
    },
    async status(id) { return display(await hydrate(id)); },
    async list() { return (await store.listPurchases()).map(({purchaseId, record: r}) => ({purchaseId, status: r?.status ?? null, listingId: r?.terms?.listingId ?? null, updatedAt: r?.updatedAt ?? null})); },
    diagnostics() { return {fundedPurchaseAvailable: false, evidenceMode: wallet.mode, walletCalls: wallet.calls.length, actualSpendOs: wallet.mode === EVIDENCE_MODE ? '0' : 'see_purchase_receipt'}; }
  };
}
