// The wallet's SQLite purchase store and the client's purchase service built on it. One file per keystore,
// `<realpath(keystore)>.purchases.sqlite` (0600), beside the purchase journal. The journal names the store's identity, so a lost or
// exchanged file is refused and never becomes an empty history. The file also holds the handoff secret: it is created once with the
// store, never changed, and never logged, printed or put in an error.
import {closeSync, existsSync, openSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {isAbsolute} from 'node:path';
import * as client from '@kynesyslabs/dacs-client';
import {createCoordinateStore, createLocalPurchaseAccount, createProtocolPurchases, createPurchaseChallenges, createPurchaseOperations,
  createPurchaseService, createSqlitePurchaseStore, PURCHASE_STATE_SCHEMA} from '@kynesyslabs/dacs-client';
import {isCanonicalJobId} from '@kynesyslabs/dacs/negotiate';
import {createWalletEnding} from './wallet-ending.mjs';
import {parseOs} from '../dist/amount.js';
import {operationIsOver} from './approval-records.mjs';
import {claimIdentity, exactListingPin} from './directory.mjs';
import {checkPurchaseRecord} from './journal.mjs';
import {claimForAddress} from './listing-terms.mjs';
import {isPurchaseId} from './purchase-id.mjs';
import {markRefusalProof} from './seller-output.mjs';

/** The unpaid handoff window and the lifetime of the client's stored link. */
export const PURCHASE_HANDOFF_TTL_MS = 86_400_000, PURCHASE_ROW_TTL_MS = 2_592_000_000;
export const APPROVAL_CHALLENGE_PURPOSE = 'approve-purchase', APPROVAL_CHALLENGE_TTL_MS = 300_000;
/** The client's terminal statuses. Nothing here decides by this list: `operationIsOver` says when a purchase is finished. */
export const PURCHASE_FINISHED_STATUSES = Object.freeze(['settled_verified', 'payment_failed', 'payment_mismatch', 'expired',
  'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);
/** The statuses of a payment that may be out and has no result yet. With these the client's recheck only reads, until the payment is proven. */
export const PAYMENT_OUT = Object.freeze(['payment_handoff', 'broadcast_reported', 'payment_uncertain']);
/** The causes that the client saves when a stop on this computer ends its work on a purchase. */
export const HOST_STOPS = Object.freeze(['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']);
/** The stages of a proven payment before a result of the seller is saved, and the route of the question for it. */
const UNANSWERED = ['seller-committed', 'payment-observed'], PAYMENT_ROUTE = '/dacs/v1/payments';
/**
 * The mark `{id, cause}` of a stop on this computer that held back the delivery of a paid purchase, or null. It stays until the seller's answer is
 * saved, a result or a signed refusal. The client drops its own mark right before it asks the seller, so after a question without an answer only
 * the history still has it, without an `id`. A suspension with another cause is not lifted here, and it takes the place of an earlier stop.
 * After payment observation, evidence and delivery stages use only the current suspension. Earlier stages can also use
 * `readHistory()` when the client has no mark.
 */
export function stoppedDelivery(operation, readHistory) {
  const {stage, sellerSuspension, delegatedCommandHandoffs} = operation?.state?.protocol ?? {};
  if (operation?.status !== 'settled_verified' || operation.state?.protocol?.delivery) return null;
  if (!UNANSWERED.includes(stage) && !(sellerSuspension && ['native-payment-evidence-held', 'payment-evidenced', 'delivery-ready', 'delivered'].includes(stage))) return null;
  const isRefused = () => Object.values(delegatedCommandHandoffs ?? {}).some(entry => entry?.route === PAYMENT_ROUTE && entry.refusal);
  const {id = null, cause} = sellerSuspension ?? (isRefused() ? null : readHistory()?.findLast(({type}) => type === 'seller_suspended')?.data) ?? {};
  return HOST_STOPS.includes(cause) ? {id, cause} : null;
}
/** Every member of the client's service whose use of a handoff value after 24 hours was reviewed. */
export const PURCHASE_SERVICE_MEMBERS = Object.freeze(['prepare', 'status', 'issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane',
  'nativePaymentLaneRead', 'reportWalletResult', 'verifyDeal', 'verifyDealPassive', 'cancel', 'retireUnsentAgreementPlan', 'portalOperation', 'portalEvidence',
  'agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept',
  'agreementPlan', 'planRunning', 'agreementSubmit', 'completionRequest', 'completionCountersign', 'protocolRecheck', 'actionsAdmitted',
  // Both find the purchase by its account and ID and take no handoff value.
  'settleRetainedAgreement', 'settleRetainedPayment']);

const MAX_PURCHASES = 10_000, MISSING = 'purchase_store_missing_reconciliation_required';
const HOST_TABLES = `
  CREATE TABLE stdio_store_identity (identity TEXT NOT NULL, handoff_secret TEXT NOT NULL);
  CREATE TABLE stdio_handoff_ended (purchase_id TEXT PRIMARY KEY);
  CREATE TABLE stdio_saved_purchases (purchase_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, record TEXT NOT NULL);
  CREATE TABLE stdio_purchase_charges (purchase_id TEXT PRIMARY KEY, charged_os TEXT NOT NULL);`;
// The handles this module opened and has not closed, and the chain each built service reads its fee from.
const openHandles = new WeakSet(), feeTies = new WeakMap();
/** An error whose message and `code` are the same short code. */
const refusal = (code, cause) => Object.assign(new Error(code, cause && {cause}), {code});
/** Throws runtime_unsupported unless this Node is in the client's own range for purchases: ^22.22.2 or ^24.15.0. */
export function assertPurchaseRuntime() {
  const [, major, minor, patch] = (/^v(\d+)\.(\d+)\.(\d+)$/.exec(process.version) ?? []).map(Number);
  if (!((major === 22 && (minor > 22 || (minor === 22 && patch >= 2))) || (major === 24 && minor >= 15))) throw markRefusalProof(refusal('runtime_unsupported'), 'before-approval');
}
/** The one file of a keystore's purchase store. */
const storeFile = keystoreRealPath => `${keystoreRealPath}.purchases.sqlite`;
/** Throws for the first option that failed its check. The value is not in the error. */
function requireOptions(checks) {
  const code = 'purchase_store_option_invalid', option = Object.keys(checks).find(name => !checks[name]);
  if (option) throw Object.assign(new TypeError(code), {code, option});
}
const isText = value => typeof value === 'string' && value.length > 0;
// SQLite extended result codes carry the primary result in the low byte.
const busy = error => error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 255) === 5;
function readable(work) {
  try { return work(); } catch (cause) {
    if (busy(cause)) throw refusal('purchase_store_busy', cause);
    throw String(cause?.code).startsWith('purchase_store_') ? cause : refusal(MISSING, cause);
  }
}
function checkIdentity(db, identity) {
  const rows = db.prepare('SELECT identity FROM stdio_store_identity').all();
  if (rows.length !== 1 || rows[0].identity !== identity) throw refusal(MISSING);
}
/** Creates the tables under a new identity, or checks that the file carries the one the journal `named`. */
function settleIdentity(db, store, named) {
  const {identity} = named ?? {identity: randomBytes(16).toString('hex')};
  // The transaction runs the client's check of the open database, so a complete file goes through an empty one.
  store.transaction(db, () => {
    if (named) return;
    db.exec(HOST_TABLES + PURCHASE_STATE_SCHEMA);
    db.prepare('INSERT INTO stdio_store_identity VALUES (?, ?)').run(identity, randomBytes(32).toString('hex'));
  });
  checkIdentity(db, identity);
  return identity;
}
function isCharge(value) { try { return parseOs(value) > 0n && String(parseOs(value)) === value; } catch { return false; } }

/** The saved purchases and first-write charges of one open store. Every write holds the wallet lock. */
function createSavedPurchases({db, store, journal}) {
  const table = (name, column) => ({
    row: db.prepare(`SELECT ${column} AS value FROM ${name} WHERE purchase_id = ?`), count: db.prepare(`SELECT COUNT(*) AS n FROM ${name}`)});
  const records = table('stdio_saved_purchases', 'record'), charges = table('stdio_purchase_charges', 'charged_os');
  const version = db.prepare('SELECT revision FROM stdio_saved_purchases WHERE purchase_id = ?');
  const highest = db.prepare('SELECT COALESCE(MAX(revision), 0) AS n FROM stdio_saved_purchases');
  const all = db.prepare('SELECT purchase_id AS purchaseId, record AS value FROM stdio_saved_purchases ORDER BY rowid');
  const putRecord = db.prepare('INSERT INTO stdio_saved_purchases VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET revision = excluded.revision, record = excluded.record');
  const putCharge = db.prepare('INSERT INTO stdio_purchase_charges VALUES (?, ?) ON CONFLICT DO UPDATE SET charged_os = excluded.charged_os');
  /** Refuses another form of ID and, when `options` are given, an owner that is not in its own lock callback. */
  function admit(id, options) {
    if (!isPurchaseId(id)) throw refusal('purchase_record_refused');
    if (options !== undefined && !journal.isInOwnerCallback(options?.owner)) throw refusal('purchase_lane_owner_required');
  }
  function parse({value}) {
    // The parser's error quotes the text it read, so it is not kept.
    try { return checkPurchaseRecord(JSON.parse(value)); } catch { throw refusal('purchase_record_refused'); }
  }
  /** Writes one row of `target` in a transaction. `next` gets the stored row. */
  const write = (target, id, next) => store.transaction(db, () => {
    const stored = target.row.get(id);
    if (!stored && target.count.get().n >= MAX_PURCHASES) throw refusal('purchase_store_full');
    return next(stored);
  });
  return Object.freeze({
    async savePurchase(id, record, options) {
      admit(id, options);
      const given = checkPurchaseRecord(record), before = version.get(id)?.revision, save = () => write(records, id, stored => {
        const kept = stored ? parse(stored) : {};
        if (version.get(id)?.revision !== before) throw refusal('purchase_journal_conflict');
        // Completing a missing copy can find the complete order already there on the second read.
        if (options && given.payment === 'approved' && isDeepStrictEqual(given, kept)) return before;
        const revision = highest.get().n + 1;
        // The eight fields Pay compares come together, so a record without them keeps the stored ones.
        putRecord.run(id, revision, JSON.stringify(Object.hasOwn(given, 'payment') ? given : {...kept, ...given}));
        return revision;
      });
      return options ? save() : journal.withLock(save);
    },
    async getPurchase(id, options) {
      admit(id, options);
      const stored = records.row.get(id);
      return stored ? parse(stored) : null;
    },
    async listPurchases() { return all.all().map(row => ({purchaseId: row.purchaseId, record: parse(row)})); },
    async saveCharge(id, chargedOs, options) {
      admit(id, options);
      if (!isCharge(chargedOs)) throw refusal('purchase_record_refused');
      const save = owner => {
        const {useIntents} = journal.approvalView(owner), slots = useIntents[id] ?? journal.archivedApproval(owner, id)?.useIntents;
        // The last save before the write is claimed stays. The charge of a write that may have been sent never changes.
        if ((slots?.['1:anchor-create'] ?? {writeState: 'approved'}).writeState !== 'approved') throw refusal('purchase_journal_conflict');
        write(charges, id, () => { putCharge.run(id, chargedOs); });
      };
      return options ? save(options.owner) : journal.withLock(save);
    },
    async getCharge(id, options) {
      admit(id, options);
      const stored = charges.row.get(id);
      if (stored && !isCharge(stored.value)) throw refusal('purchase_record_refused');
      return stored?.value ?? null;
    },
  });
}

/** Open the purchase store under the `owner` of a `journal.withLock` callback of the wallet's own handle, and create it once when neither the
 * journal nor the directory has one. The caller ends it with `close()`. Refuses runtime_unsupported first, then purchase_store_option_invalid
 * with the `option`. A file and a journal that do not belong together refuse until a person moves the file aside. */
export async function openPurchaseStore({owner, journal, keystoreRealPath, clock} = {}) {
  assertPurchaseRuntime();
  const methods = ['withLock', 'update', 'liveView', 'approvalView', 'archivedApproval', 'isLive', 'isInOwnerCallback'];
  requireOptions({owner: owner !== null && typeof owner === 'object', journal: methods.every(name => typeof journal?.[name] === 'function'),
    keystoreRealPath: isText(keystoreRealPath) && isAbsolute(keystoreRealPath), clock: typeof clock?.now === 'function'});
  const {DatabaseSync} = await import('node:sqlite');
  if (!journal.isInOwnerCallback(owner)) throw refusal('purchase_lane_owner_required');
  const {revision, store: named} = journal.liveView(), path = storeFile(keystoreRealPath);
  if (existsSync(path) !== !!named) throw refusal(MISSING);
  if (!named) closeSync(openSync(path, 'wx', 0o600));
  else readable(() => {
    const view = new DatabaseSync(path, {readOnly: true, timeout: 5_000});
    try { checkIdentity(view, named.identity); } finally { view.close(); }
  });
  const db = readable(() => new DatabaseSync(path));
  try {
    const store = readable(() => {
      for (const pragma of ['busy_timeout = 5000', 'journal_mode = WAL', 'synchronous = FULL', 'foreign_keys = ON']) db.exec(`PRAGMA ${pragma}`);
      return createSqlitePurchaseStore();
    });
    const identity = readable(() => settleIdentity(db, store, named));
    if (!named) await journal.update(document => { document.store = {identity}; }, {expectedRevision: revision, owner});
    const coordinates = createCoordinateStore({db, now: () => clock.now()}), savedPurchases = createSavedPurchases({db, store, journal});
    openHandles.add(db);
    return Object.freeze({db, store, coordinates, identity, path, savedPurchases, close() { if (openHandles.delete(db)) db.close(); }});
  } catch (error) { db.close(); throw error; }
}

/** Runs one read of the saved view. No cause is kept: a parser's error quotes the text it read. */
function readSaved(work) {
  try { return work(); } catch (error) { throw refusal(busy(error) ? 'purchase_store_busy' : 'purchase_store_unavailable'); }
}
/** A saved JSON object. Any other JSON value is not a purchase. */
function savedObject(text) {
  const value = JSON.parse(text);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('not an object');
  return value;
}
// The members of the client's own operation, by its private table. The hash of the handoff value is not among them.
const SAVED_PURCHASE = `SELECT id, account_id AS accountId, kind, idempotency_key AS idempotencyKey, request_hash AS requestHash, status, subject_id AS subjectId,
  terms, terms_hash AS termsHash, state, expires_at AS expiresAt, created_at AS createdAt, updated_at AS updatedAt
  FROM operations WHERE id = ? AND account_id = ? AND kind = 'purchase'`;
const OF_LISTING = `SELECT id, status, expires_at AS expiresAt FROM operations WHERE account_id = ? AND kind = 'purchase' AND json_extract(terms, '$.listing.listingId') = ?
    AND json_extract(terms, '$.listing.version') = ? AND json_extract(terms, '$.seller.claim') = ? ORDER BY rowid`;
const SAVED_ID = "SELECT id FROM operations WHERE account_id = ? AND kind = 'purchase' AND (id = ? OR idempotency_key = ?)";
const LINK_END = "SELECT handoff_expires_at AS end FROM operations WHERE account_id = ? AND id = ? AND kind = 'purchase'";
function hasEnded(end, now) {
  const expiry = Date.parse(end);
  return Number.isSafeInteger(expiry) && new Date(expiry).toISOString() === end && expiry <= now;
}
/** Open the saved purchases of one keystore to read them, without the wallet lock and without the handoff secret. The handle cannot write.
 * It creates no file except SQLite's own `-wal` and `-shm`. Resolves `{operation(accountId, purchaseId), history(purchaseId), idOf(accountId, purchaseId, key), overdueStart(accountId, listing, now), close()}`, or null when neither the journal nor the
 * directory has a store. The caller ends a non-null handle with `close()`. Refuses runtime_unsupported first, then
 * purchase_store_option_invalid with the `option`, then with the journal's own refusal, then like openPurchaseStore for a file and a journal
 * that do not belong together, purchase_store_busy while the store is in use, and purchase_store_unavailable for other read errors. */
export async function openSavedPurchases({journal, keystoreRealPath} = {}) {
  assertPurchaseRuntime();
  requireOptions({journal: typeof journal?.read === 'function', keystoreRealPath: isText(keystoreRealPath) && isAbsolute(keystoreRealPath)});
  // With the journal and its marker both gone there is nothing to read. With one of them gone the journal refuses by itself.
  const hasJournal = ['.purchases.json', '.purchase-initialized'].some(suffix => existsSync(keystoreRealPath + suffix));
  const named = hasJournal ? (await journal.read()).store : undefined, path = storeFile(keystoreRealPath);
  if (existsSync(path) !== !!named) throw refusal(MISSING);
  if (!named) return null;
  const {DatabaseSync} = await import('node:sqlite');
  const db = readSaved(() => new DatabaseSync(path, {readOnly: true, timeout: 1_000}));
  try {
    const rows = readSaved(() => db.prepare('SELECT identity FROM stdio_store_identity').all());
    if (rows.length !== 1 || rows[0].identity !== named.identity) throw refusal(MISSING);
    const [purchase, events, link] = readSaved(() => [SAVED_PURCHASE, 'SELECT seq, at, type, data FROM operation_events WHERE operation_id = ? ORDER BY seq', LINK_END].map(sql => db.prepare(sql)));
    return Object.freeze({
      operation: (accountId, purchaseId) => readSaved(() => {
        const row = purchase.get(purchaseId, accountId);
        // A saved status has no live service. Read only the end time, never the link value.
        if (row?.status === 'settled_verified' && hasEnded(link.get(accountId, purchaseId)?.end, Date.now())) row.linkEnded = true;
        return row ? {...row, terms: savedObject(row.terms), state: savedObject(row.state)} : null;
      }),
      history: purchaseId => readSaved(() => events.all(purchaseId).map(row => ({...row, data: JSON.parse(row.data)}))),
      // The ID of the purchase saved under this ID or this request key, or null. A null in either place finds nothing.
      idOf: (accountId, purchaseId, key) => readSaved(() => db.prepare(SAVED_ID).get(accountId, purchaseId, key)?.id ?? null),
      overdueStart: (accountId, {listingId, version, seller}, now) => readSaved(() => db.prepare(OF_LISTING).all(accountId, listingId, version, seller)
        .find(row => row.status === 'agreement_pending' && Date.parse(row.expiresAt) <= now)?.id ?? null),
      close() { db.close(); },
    });
  } catch (error) { db.close(); throw error; }
}

const GUARD_ISSUED = 'protocol_native_wallet_guard_issued', HANDOFF_EVENTS = ['payment_handoff', GUARD_ISSUED, 'handoff_not_issued', 'handoff_refused'];
/** Whether the client's saved purchase and its whole history show a payment that may be out. A payload alone does not. */
export function paymentIssued({status, state}, events) {
  if (!events.some(({type}) => type === 'payment_handoff')) return false;
  if (['broadcast_reported', 'payment_uncertain', 'settled_verified'].includes(status)) return true;
  if (status !== 'payment_handoff') return false;
  // Without a protocol there is no wallet guard to wait for.
  return !state?.protocol || (state.protocol.nativePaymentLaneIssued === true
    && events.findLast(({type}) => HANDOFF_EVENTS.includes(type)).type === GUARD_ISSUED);
}
/** The client's operations, where a handoff value opens a purchase only until it is finished or its time is over. */
function narrowHandoff({db, store, ops, clock}) {
  const late = {open: false}, ended = db.prepare('SELECT 1 FROM stdio_handoff_ended WHERE purchase_id = ?');
  const end = db.prepare('INSERT OR IGNORE INTO stdio_handoff_ended SELECT id FROM operations WHERE created_at <= ?');
  let seen = 0;
  // Both clocks count and neither may go back, so a purchase whose day is over stays over.
  function dayIsOver({id, createdAt}) {
    if (ended.get(id)) return true;
    const limit = (seen = Math.max(seen, clock.now(), Date.now())) - PURCHASE_HANDOFF_TTL_MS;
    if (Date.parse(createdAt) > limit) return false;
    try { store.transaction(db, () => { end.run(new Date(limit).toISOString()); }); } catch { /* This call is refused without the mark. */ }
    return true;
  }
  const issued = found => { try { return paymentIssued(found, ops.history(found.id)); } catch { return false; } };
  const handoffOps = Object.freeze({...ops, getByHandoff(id, token) {
    const found = ops.getByHandoff(id, token);
    return found && !operationIsOver(found) && (!dayIsOver(found) || (late.open && issued(found))) ? found : null;
  }});
  return {handoffOps, late};
}
function readHandoffSecret(db) {
  let rows = [];
  try { rows = db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').all(); } catch { /* Refused below. */ }
  if (rows.length === 1 && /^[0-9a-f]{64}$/.test(rows[0].secret)) return rows[0].secret;
  throw Object.assign(new Error('purchase store handoff secret missing or malformed'), {code: MISSING});
}

/** Build the client's purchase service and its protocol factory on an open store, which stays the caller's to close. `readers` need no
 * handoff value and write nothing; `readers.token(id)` answers a value for a service call only. `purchasesOf({listingId, version, seller})`
 * answers `{id, status, expiresAt}` of each saved purchase of one Listing, the oldest first, and `openStarts()` the same of each purchase
 * whose Start has not finished and whose time is not over. `useRetainedPayment(operation, candidate)` selects the account read for
 * an issued payment whose stored link has expired on either clock. Throws TypeError('stop_seam_invalid') first,
 * then purchase_store_option_invalid with the `option`, the refusal of a missing handoff secret, or the client's own construction errors. */
export function buildPurchaseService({db, store, coordinates, admission, wallet, origin, stopped, chain, verifier, service: listingService,
  config, dacsProtocol, buyerAccess, clock, feeCeilingOs, receiptFeeCeilings, buyerMandateCapOs, walletClose, orderWallet} = {}) {
  if (Object.prototype.toString.call(stopped) !== '[object Function]') throw new TypeError('stop_seam_invalid');
  requireOptions({clock: typeof clock?.now === 'function', wallet: isText(wallet), origin: isText(origin)});
  const handoffSecret = readHandoffSecret(db), now = () => clock.now();
  const ops = createPurchaseOperations({db, store, handoffSecret, handoffTtlMs: PURCHASE_ROW_TTL_MS, now});
  const accounts = createLocalPurchaseAccount({db, store, wallet, now}), {accountId} = accounts;
  const challenges = createPurchaseChallenges({db, store, origin, purpose: APPROVAL_CHALLENGE_PURPOSE, ttlMs: APPROVAL_CHALLENGE_TTL_MS, now});
  const {handoffOps, late} = narrowHandoff({db, store, ops, clock});
  const shared = {db, store, coordinates, ops: handoffOps, admission, stopped, chain, now, feeCeilingOs};
  const protocolFor = sources => createProtocolPurchases({...shared, dacsProtocol: sources, buyerAccess, listingVerifier: verifier, service: listingService, receiptFeeCeilings, buyerMandateCapOs});
  const serviceFor = protocol => createPurchaseService({...shared, config, accounts, challenges, purposes: {APPROVE_PURCHASE: APPROVAL_CHALLENGE_PURPOSE}, protocol, verifier});
  const protocol = protocolFor(dacsProtocol), service = serviceFor(protocol);
  // The client and its bridge must see the very same source. Never retain a step's service for another pass.
  const submitOrder = orderWallet && (request => {
    const walletAgreement = orderWallet();
    return serviceFor(protocolFor({...dacsProtocol, walletAgreement, nativeAgreementPayment: walletAgreement.sourceCapability})).agreementSubmit(request);
  });
  const walletEnding = walletClose && createWalletEnding({db, coordinates, ops, accountId, wallet, stopped, source: dacsProtocol.nativeAgreementPayment,
    cancel(hooks, request) {
      return serviceFor(protocolFor({...dacsProtocol, ...hooks})).cancel(request);
    }});
  // A service with a member nobody reviewed keeps no purchase open after its day.
  const reviewed = candidate => candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate) && Object.keys(candidate).every(name => PURCHASE_SERVICE_MEMBERS.includes(name) || name === 'acknowledgePaidOrders');
  late.open = reviewed(service);
  const link = db.prepare(LINK_END);
  const linkEnded = id => hasEnded(link.get(accountId, id)?.end, Math.max(now(), Date.now()));
  // After the stored link ends, the client can still check an issued transfer by account alone.
  function useRetainedPayment(operation, candidate) {
    if (!late.open || !PAYMENT_OUT.includes(operation?.status) || !reviewed(candidate)) return false;
    return linkEnded(operation.id) && paymentIssued(operation, ops.history(operation.id));
  }
  if (openHandles.has(db)) feeTies.set(service, {db, chain});
  const purchasesOf = ({listingId, version, seller}) => db.prepare(OF_LISTING).all(accountId, listingId, version, seller);
  const ofOpenStarts = "SELECT id, status, expires_at AS expiresAt FROM operations WHERE account_id = ? AND kind = 'purchase' AND status IN ('agreement_pending', 'awaiting_approval') AND expires_at > ? ORDER BY rowid";
  const openStarts = () => db.prepare(ofOpenStarts).all(accountId, new Date(now()).toISOString());
  return Object.freeze({service, protocol, accountId, purchasesOf, openStarts, useRetainedPayment, ...(submitOrder && {submitOrder}), readers: Object.freeze({
    linkEnded, ...(walletEnding && {walletEnding}), operation: id => ops.get(accountId, id), history: id => ops.history(id), token: id => ops.handoffTokenFor(id),
    operationByKey(key) {
      if (!isText(key)) throw refusal('buy_input_invalid');
      return ops.findByKey(accountId, 'purchase', key);
    },
  })});
}

// The unique index over the job alone, which the client keeps so that no two purchases share a job.
const UNIQUE_JOB = `SELECT 1 FROM pragma_index_list('operations') AS found WHERE found."unique" = 1 AND found.partial = 0
  AND (SELECT group_concat(name) FROM pragma_index_info(found.name)) = 'job_id'`;
/** Whether a saved purchase is for this job, this buyer and one exact Listing of the seller that Listing names. */
function isOwnJob({terms, state}, jobId, ownClaim) {
  try {
    const pin = exactListingPin({...terms.listing, seller: terms.seller.claim});
    return terms.protocol.jobId === jobId && claimForAddress(terms.buyer.wallet) === ownClaim
      && pin !== null && state.protocol.listing.seller.identity.presentedBy === pin.seller;
  } catch { return false; }
}
/** Read one wallet's saved purchases by their job, on the `db` of an open store. `findByJobId` answers `{id, accountId, status, expiresAt, terms, state}`
 * as saved, or null for a job that is unknown, another buyer's or not saved in full. The client's wallet signs only while the purchase has the
 * status and the time for that signature. It writes nothing and asks no handoff value. Throws
 * purchase_store_option_invalid with the `option`, the refusal of a store that cannot be read, or purchase_record_refused. */
export function createAuthorityJobLookup({db, accountId, ownClaim} = {}) {
  requireOptions({db: openHandles.has(db), accountId: isText(accountId), ownClaim: claimIdentity(ownClaim) !== null});
  const find = readable(() => {
    if (!db.prepare(UNIQUE_JOB).get()) throw refusal(MISSING);
    return db.prepare("SELECT id, account_id AS accountId, status, expires_at AS expiresAt, terms, state FROM operations WHERE job_id = ? AND account_id = ? AND kind = 'purchase' LIMIT 2");
  });
  // The parser's error quotes the text it read, so it is not kept.
  const parse = text => { try { return JSON.parse(text); } catch { throw refusal('purchase_record_refused'); } };
  return Object.freeze({findByJobId(jobId) {
    if (!isCanonicalJobId(jobId)) return null;
    const rows = readable(() => find.all(jobId, accountId));
    if (rows.length !== 1) return null;
    const saved = {...rows[0], terms: parse(rows[0].terms), state: parse(rows[0].state)};
    return isOwnJob(saved, jobId, ownClaim) ? saved : null;
  }});
}

/** Read the network fee once, in OS, from the chain this exact service was built with. Rejects with the chain's own error,
 * payment_fee_service_invalid for another service or a closed store, or payment_network_fee_invalid. */
export async function readPaymentNetworkFeeOs(service) {
  const {db, chain} = feeTies.get(service) ?? {}, requireOpen = () => { if (!openHandles.has(db)) throw refusal('payment_fee_service_invalid'); };
  requireOpen();
  const fee = await chain.getTransactionFees();
  requireOpen();
  if (typeof fee !== 'bigint' || fee < 0n) throw refusal('payment_network_fee_invalid');
  return fee;
}

// A passive read selects orders for cancellation. Only the client's saved operation and events prove the end.
export const canReadIssuance = typeof client.readPurchaseIssuance === 'function';

function fields(value, keys) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'));
}

/** The finalized order for this buyer and job, including the nonce of its signed CREATE. */
function recorded(operation) {
  const agreement = operation.state?.protocol?.agreement, receipt = agreement?.anchorReceipt, signed = agreement?.signedProjection;
  const hash = receipt?.transactionRef?.value, content = signed?.content;
  const wallet = operation.terms?.buyer?.wallet, jobId = operation.terms?.protocol?.jobId;
  return receipt?.state === 'finalized' && receipt.observationDisposition === 'established'
    && typeof hash === 'string' && /^(?:0x)?[0-9a-f]{64}$/i.test(hash) && signed?.hash === hash
    && [agreement.hash, wallet, jobId].every(value => typeof value === 'string' && value.trim().length > 0)
    && receipt.contentHash === agreement.hash && content?.from === wallet
    && content.data?.[1]?.data?.jobId === jobId
    && Number.isSafeInteger(content.nonce) && content.nonce > 0 ? signed : null;
}

/** Never treat a snapshot as permission to pay, settle or release a wallet. */
export async function mayCancelRecorded(protocol, operation, history) {
  try {
    const order = recorded(operation);
    if (!order || !unpaid(operation, history)) return false;
    const answer = await client.readPurchaseIssuance({ protocol, accountId: operation.accountId, operationId: operation.id });
    if (!fields(answer, ['agreementCreate', 'payment'])) return false;
    const { agreementCreate, payment } = answer;
    return fields(agreementCreate, ['status', 'txHash', 'nonce']) && agreementCreate.status === 'on-chain'
      && agreementCreate.txHash === order.hash && agreementCreate.nonce === order.content.nonce
      && fields(payment, ['status']) && ['never-issued', 'proven-unsent'].includes(payment.status);
  } catch { return false; }
}

function unpaid({ state: { protocol } }, history) {
  return !protocol.nativePaymentLaneIssued && !protocol.payment?.txHash && !protocol.settlement?.txHash
    && history.length > 0 && history.every(({ seq, type, data }, i) => seq === i + 1
      && !['protocol_native_wallet_guard_issued', 'protocol_native_transfer_observed', 'broadcast_reported', 'reported_hash_replaced', 'payment_uncertain'].includes(type)
      && !(['payment_failed', 'cancelled'].includes(type) && data?.txHash));
}

/** Match the one issued guard to the recorded order and handoff. This alone proves no withdrawal. */
export function recordedGuard(operation, history) {
  const order = recorded(operation), p = operation.state.protocol;
  const [handoff, another] = history.filter(event => event.type === 'payment_handoff');
  const [guard, extra] = history.filter(event => event.type === 'protocol_native_wallet_guard_issued');
  return !!order && p.nativePaymentLaneIssued === true && !p.payment?.txHash && !p.settlement?.txHash
    && history.every(({seq}, i) => seq === i + 1) && !!handoff && !another && !!guard && !extra
    && guard.seq > handoff.seq && guard.data.createHash === order.hash && guard.data.createNonce === order.content.nonce
    && typeof p.nativePaymentRequestHash === 'string' && p.nativePaymentRequestHash === handoff.data.payloadHash
    && Number.isSafeInteger(handoff.data.nonceFence) && handoff.data.nonceFence >= order.content.nonce
    && handoff.data.expectedNonce === handoff.data.nonceFence + 1
    && !history.some(({type, data}) => ['protocol_native_transfer_observed', 'broadcast_reported', 'reported_hash_replaced',
      'payment_uncertain', 'payment_failed', 'wallet_error'].includes(type) || data?.hashNamed || (type === 'cancelled' && data?.txHash));
}

/** The client's atomic close of a transfer after the guard. Local withdrawal and wallet evidence are checked separately. */
export function recordedWithdrawal(operation, history) {
  if (!canReadIssuance || operation?.status !== 'cancelled' || !operation.state?.protocol?.nativePaymentLaneIssued
    || !recordedGuard(operation, history)) return false;
  const [guard, checked, end] = history.slice(-3);
  const {payloadHash, nonceFence} = history.find(row => row.type === 'payment_handoff').data;
  return guard?.type === 'protocol_native_wallet_guard_issued' && checked.type === 'payment_close_checked'
    && isDeepStrictEqual(checked.data, {payloadHash, nonceFence}) && end.type === 'cancelled'
    && isDeepStrictEqual(end.data, {reason: 'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer', nonceFence})
    && !history.slice(0, -2).some(({type, data}) => type === 'payment_close_checked' || type === 'payment_nonce_used'
      || type === 'handoff_nonce_consumed' || (type === 'commitment_recheck_refused' && data?.stage === 'wallet-native-lane-read'));
}

/** A terminal Listing change before any handoff cannot use either approval again. */
export function recordedTermsChange(operation, history) {
  return operation.status === 'terms_changed' && history.at(-1)?.type === 'terms_changed'
    && recorded(operation) !== null && unpaid(operation, history) && !history.some(event => event.type === 'payment_handoff');
}

/** A complete saved end for this order, without a payment hash or a guard issued to the wallet. */
export function recordedEnd(operation, history) {
  return ['cancelled', 'expired'].includes(operation.status) && history.at(-1)?.type === operation.status
    && recorded(operation) !== null && unpaid(operation, history);
}
