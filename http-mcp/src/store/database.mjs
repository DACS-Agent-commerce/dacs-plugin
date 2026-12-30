// Durable state for accounts, wallets, agents, operations, wallet reports, stop suspensions, challenges, relay
// capabilities and the OAuth provider, on node:sqlite (WAL, synchronous=FULL), so idempotency keys, one-use
// challenges and approvals are enforced by UNIQUE constraints and survive process restarts. The client's
// PurchaseStore owns every transaction, and the client's PURCHASE_STATE_SCHEMA is the only DDL for the
// purchase tables: a new file is created from it, and an existing file must match it exactly before
// anything is written.
import { AUTH_LIMIT, AUTH_RETENTION_MS, relayRecord, spentProofMatches } from '../wallet/relay-record.mjs';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PURCHASE_STATE_SCHEMA, createSqlitePurchaseStore } from '@kynesyslabs/dacs-client';

/**
 * The app's one client PurchaseStore, created at import before this module prepares any statement: the
 * client's statement guard only tracks statements prepared after the store exists. Client purchase
 * services take this instance rather than a second statement guard.
 */
export const purchaseStore = createSqlitePurchaseStore();

/** Runs a synchronous callback in the client's BEGIN IMMEDIATE transaction; a nested call is a savepoint. Rolls back and rethrows on any error. */
export const { transaction } = purchaseStore;

/** Whether a SQLite error is a UNIQUE or PRIMARY KEY violation. */
export const { isUniqueViolation } = purchaseStore;

/**
 * The app database's schema version, stored as its decimal text in meta.schema_version.
 * v3: the purchase tables are the client's schema (operations gains handoff_expires_at and job_id).
 * v4: also a fee limit with each CREATE delivery, the recovery table, the signed relay confirmation hash, the withdrawal and
 * delivery triggers, and those that keep a signed payment's grant, refuse one for a closed handout and prove a native cancellation.
 * v5: also when a grant was given back and when its lease ended, their order, and the whole cancel rule on every connection.
 * Pre-release: older files are refused rather than migrated.
 */
export const SCHEMA_VERSION = 5;
const BUSY_TIMEOUT_MS = 5000;
const IN_MEMORY = ':memory:';
// Persistent settings come after busy_timeout so a concurrent first open waits instead of failing.
const CONNECTION_PRAGMAS = [`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`, 'PRAGMA journal_mode = WAL', 'PRAGMA synchronous = FULL', 'PRAGMA foreign_keys = ON'];

// The profile in the terms of a purchase with a native payment: AGREEMENT_PROFILE of sdk/purchase-hold.mjs, which the store does
// not load. The tests of a native cancellation build their purchases with that constant, so they fail if the two differ.
const NATIVE_PROFILE = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';
// The one pay grant of a purchase that a wallet request has signed. Closed: it gave up its right to pay before any lease.
const HELD_PAYMENT = "SELECT 1 FROM signed_relay_grants WHERE kind = 'pay' AND lane_stage = 'signed'";
const CLOSED_PAYMENT = `${HELD_PAYMENT} AND expires_at = 0`;
const differs = (columns) => columns.map((column) => `NEW.${column} IS NOT OLD.${column}`).join(' OR ');
const latestEventIs = (type) => `(SELECT type FROM operation_events WHERE operation_id = OLD.id ORDER BY seq DESC LIMIT 1) = '${type}'`;
const NEVER_LEASED = ['lease_hash', 'confirmed_hash', 'confirmed_canonical_hash'].map((column) => `g.${column} IS NULL`).join(' AND ');
// The wallet gave the lease back without a confirmation, and after that the client ended it (wallet/lease-return.mjs).
const LEASE_RETURNED = "g.lane_stage = 'signed' AND g.lease_hash IS NOT NULL AND g.confirmed_hash IS NULL AND g.confirmed_canonical_hash IS NULL AND g.given_back_at <= g.lease_ended_at";

// How a payment was handed out, by the first and last place of each event (wallet/payment-handout-mark.mjs). 0: there is none.
const eventSeq = (pick, type, id) => `COALESCE((SELECT ${pick}(seq) FROM operation_events WHERE operation_id = ${id} AND type = '${type}'), 0)`;
const MARK_CLOSED = (id) => `${eventSeq('MAX', 'payment_handout_closed', id)} > ${eventSeq('MAX', 'payment_handout_marked', id)}`;
// The one handout came after a mark, nothing asked for one without a grant, there is no grant, and its marks are closed for good.
const NEVER_GRANTED = `NOT EXISTS (SELECT 1 FROM signed_relay_grants WHERE operation_id = OLD.id AND kind = 'pay')
         AND ${eventSeq('MIN', 'payment_handout_marked', 'OLD.id')} BETWEEN 1 AND ${eventSeq('MIN', 'payment_handoff', 'OLD.id')}
         AND ${eventSeq('MIN', 'payment_handoff', 'OLD.id')} = ${eventSeq('MAX', 'payment_handoff', 'OLD.id')}
         AND ${eventSeq('MAX', 'payment_handout_ungranted', 'OLD.id')} = 0 AND ${MARK_CLOSED('OLD.id')}`;
const UNREPORTED = 'c.reported_tx_hash IS NULL AND c.observation IS NULL AND c.verified_at IS NULL';

// What a native purchase needs before it may end as cancelled after its payment was handed over: the saved payment, and either
// the proof that it never got a grant, or its own pay grant and one of three proofs. Either no wallet request signed, or the
// signed grant, whose lease was never given or is returned, is closed and its close was checked in this same transaction, or the
// reported transaction was read back as failed and is the one that the signed grant confirmed: `confirmed_hash` is saved once, for
// the transaction that was checked for this payment. The failure check must still be the latest event.
const SAVED_PAYMENT = `c.operation_id = OLD.id AND c.kind = 'dem-transfer'
         AND lower(c.from_address) = lower(json_extract(OLD.terms, '$.buyer.wallet'))
         AND lower(c.target) = lower(json_extract(OLD.terms, '$.seller.payee'))
         AND c.amount_os = json_extract(OLD.terms, '$.price.amountOs')`;
const CANCEL_PROVEN = `(EXISTS (SELECT 1 FROM write_coordinates c WHERE ${SAVED_PAYMENT} AND ${UNREPORTED} AND ${NEVER_GRANTED})
       OR EXISTS (SELECT 1 FROM write_coordinates c JOIN signed_relay_grants g ON g.operation_id = c.operation_id
       WHERE ${SAVED_PAYMENT} AND g.kind = 'pay' AND g.account_id = OLD.account_id
         AND g.approved_hash = c.payload_hash AND lower(g.wallet) = lower(c.from_address)
         AND ((${UNREPORTED} AND ((${NEVER_LEASED}) OR (${LEASE_RETURNED}))
             AND (NOT EXISTS (${HELD_PAYMENT} AND operation_id = OLD.id)
               OR (g.lane_stage = 'signed' AND g.expires_at = 0 AND ${latestEventIs('payment_close_checked')}
                 AND NOT EXISTS (SELECT 1 FROM relay_capabilities WHERE capability_hash = g.capability_hash))))
           OR (json_extract(c.observation, '$.txHash') = c.reported_tx_hash AND json_extract(c.observation, '$.txStatus') = 'failed'
             AND c.verified_at IS NULL AND g.lane_stage = 'signed' AND g.confirmed_hash = c.reported_tx_hash
             AND ${latestEventIs('payment_failure_checked')}))))`;

// What the relay writes into a grant when it issues it and when a wallet request uses it.
const GRANT_FIELDS = ['capability_hash', 'operation_id', 'account_id', 'wallet', 'kind', 'approved_hash', 'issuer', 'lane_stage', 'first_signed_phase', 'signed_at',
  'lease_hash', 'confirmed_hash', 'confirmed_canonical_hash'];
const GIVEN_BACK_LANE = `given_back_at IS NOT NULL AND (capability_hash = NEW.capability_hash OR (operation_id = NEW.operation_id AND kind = NEW.kind))`;

// The plugin's own tables, and its triggers on the client's; the purchase tables come from PURCHASE_STATE_SCHEMA.
const PLUGIN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS wallets (
     address TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts(id),
     scheme TEXT NOT NULL,
     linked_at TEXT NOT NULL,
     link_challenge_id TEXT NOT NULL UNIQUE
   )`,
  `CREATE INDEX IF NOT EXISTS wallets_by_account ON wallets(account_id)`,
  `CREATE TABLE IF NOT EXISTS agents (
     id TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts(id),
     wallet_address TEXT NOT NULL REFERENCES wallets(address),
     listing_id TEXT NOT NULL,
     profile TEXT NOT NULL,
     status TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (account_id, listing_id),
     UNIQUE (wallet_address, listing_id)
   )`,
  `CREATE TABLE IF NOT EXISTS oidc_models (
     model TEXT NOT NULL,
     id TEXT NOT NULL,
     payload TEXT NOT NULL,
     grant_id TEXT,
     user_code TEXT,
     uid TEXT,
     expires_at INTEGER,
     consumed_at INTEGER,
     PRIMARY KEY (model, id)
   )`,
  `CREATE INDEX IF NOT EXISTS oidc_by_grant ON oidc_models(grant_id)`,
  `CREATE INDEX IF NOT EXISTS oidc_by_uid ON oidc_models(model, uid)`,
  `CREATE INDEX IF NOT EXISTS oidc_by_user_code ON oidc_models(model, user_code)`,
  // One-use wallet-link capabilities (start_wallet_link).
  `CREATE TABLE IF NOT EXISTS used_link_nonces (
     nonce TEXT PRIMARY KEY,
     account_id TEXT NOT NULL,
     used_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS secrets (
     name TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     created_at TEXT NOT NULL
   )`,
  // Native wallet relay capabilities (src/wallet/relay-access.mjs), stored only as their hash.
  `CREATE TABLE IF NOT EXISTS relay_capabilities (
     capability_hash TEXT PRIMARY KEY,
     account_id TEXT NOT NULL,
     operation_id TEXT NOT NULL,
     wallet TEXT NOT NULL,
     phases TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     created_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS relay_capabilities_by_operation ON relay_capabilities(operation_id)`,
  `CREATE TABLE IF NOT EXISTS signed_relay_grants (
    capability_hash TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    wallet TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pay','create')),
    approved_hash TEXT NOT NULL,
    issuer TEXT NOT NULL CHECK (issuer IN ('handoff','claim')),
    expires_at INTEGER NOT NULL,
    lane_stage TEXT NOT NULL DEFAULT 'unsigned' CHECK (lane_stage IN ('unsigned','signed')),
    first_signed_phase TEXT CHECK (first_signed_phase IN ('bind','signature','confirmTx','broadcastTx')),
    signed_at INTEGER,
    lease_hash TEXT,
    confirmed_hash TEXT,
    confirmed_canonical_hash TEXT,
    given_back_at INTEGER,
    lease_ended_at INTEGER,
    CHECK ((lane_stage = 'signed') = (first_signed_phase IS NOT NULL))
  )`,
  `CREATE TABLE IF NOT EXISTS returned_payment_reviews (
    operation_id TEXT PRIMARY KEY REFERENCES operations(id),
    tx_hash TEXT NOT NULL UNIQUE
  )`,
  `CREATE TABLE IF NOT EXISTS signed_relay_auth (
    auth_hash TEXT PRIMARY KEY,
    capability_hash TEXT NOT NULL REFERENCES signed_relay_grants(capability_hash),
    request_hash TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('bind','signature','confirmTx','broadcast','broadcastTx')),
    admitted_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS signed_relay_by_lane ON signed_relay_grants(operation_id, kind)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_signed_per_lane
    ON signed_relay_grants(operation_id, kind) WHERE lane_stage = 'signed'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_signature
    ON signed_relay_auth(capability_hash) WHERE phase = 'signature'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_broadcast_claim
    ON signed_relay_auth(capability_hash) WHERE phase = 'broadcast'`,
  `CREATE INDEX IF NOT EXISTS signed_relay_auth_by_time ON signed_relay_auth(admitted_at)`,
  // These rows are never deleted or replaced: "no row" proves that no wallet fetched the request, and that frees the wallet.
  `CREATE TABLE IF NOT EXISTS agreement_create_deliveries (
     delivery_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE,
     account_id TEXT NOT NULL, wallet TEXT NOT NULL, terms_hash TEXT NOT NULL, kind TEXT NOT NULL,
     request_bytes BLOB NOT NULL, request_hash TEXT NOT NULL, fee_ceiling_os TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('issued','claimed')),
     start_record_id TEXT, claim_expires_at TEXT, journal_capability_hash TEXT,
     created_at TEXT NOT NULL, claimed_at TEXT
   )`,
  `CREATE TRIGGER IF NOT EXISTS agreement_create_deliveries_no_delete BEFORE DELETE ON agreement_create_deliveries BEGIN SELECT RAISE(ABORT, 'agreement_create_deliveries row cannot be deleted'); END`,
  `CREATE TABLE IF NOT EXISTS agreement_create_events (
     delivery_id TEXT NOT NULL, seq INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('pass','browser-stage','result','retirement')),
     body TEXT NOT NULL, created_at TEXT NOT NULL,
     PRIMARY KEY (delivery_id, seq)
   )`,
  // Purchases whose automatic work stays paused after a stop was observed; operation_id '*' is the whole process.
  `CREATE TABLE IF NOT EXISTS stop_suspensions (
     operation_id TEXT PRIMARY KEY,
     observed_at TEXT NOT NULL,
     cause TEXT NOT NULL,
     route TEXT NOT NULL
   )`,
  // Unverified wallet payment reports, kept for display only (src/portal/purchase-report-evidence.mjs).
  `CREATE TABLE IF NOT EXISTS purchase_wallet_reports (
     operation_id TEXT NOT NULL REFERENCES operations(id),
     seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 8),
     report_digest TEXT NOT NULL CHECK (length(report_digest) = 64 AND report_digest NOT GLOB '*[^0-9a-f]*'),
     tx_hash TEXT CHECK (tx_hash IS NULL OR (length(tx_hash) = 64 AND tx_hash NOT GLOB '*[^0-9a-f]*')),
     wallet_error TEXT CHECK (wallet_error IS NULL OR (length(wallet_error) BETWEEN 1 AND 200)),
     wallet_error_code TEXT CHECK (wallet_error_code IS NULL OR (length(wallet_error_code) BETWEEN 1 AND 64)),
     recorded_at TEXT NOT NULL,
     PRIMARY KEY (operation_id, seq),
     UNIQUE (operation_id, report_digest),
     CHECK (tx_hash IS NOT NULL OR wallet_error IS NOT NULL),
     CHECK (wallet_error_code IS NULL OR wallet_error IS NOT NULL)
   )`,
  `CREATE TABLE IF NOT EXISTS purchase_session_recovery (
     operation_id TEXT PRIMARY KEY REFERENCES operations(id),
     account_id TEXT NOT NULL, wallet TEXT NOT NULL,
     binding_generation TEXT NOT NULL, startup_binding_digest TEXT NOT NULL,
     delivery_id TEXT NOT NULL, start_id TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('active','recovering','recovered','terminal')),
     revision INTEGER NOT NULL CHECK (revision >= 1),
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   )`,
  `CREATE TRIGGER IF NOT EXISTS purchase_session_recovery_fixed BEFORE UPDATE ON purchase_session_recovery
     WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.account_id IS NOT OLD.account_id OR NEW.wallet IS NOT OLD.wallet
       OR NEW.binding_generation IS NOT OLD.binding_generation OR NEW.startup_binding_digest IS NOT OLD.startup_binding_digest
       OR NEW.delivery_id IS NOT OLD.delivery_id OR NEW.revision IS NOT OLD.revision + 1 OR OLD.state = 'terminal'
     BEGIN SELECT RAISE(ABORT, 'purchase_session_recovery row is fixed'); END`,
  // A withdrawn purchase takes no approval, payment handoff, delivery insert or issued->claimed transition (src/sdk/approval-withdrawal.mjs).
  ...[['withdrawn_before_approval', 'approvals'], ['withdrawn_before_handoff', 'write_coordinates'], ['withdrawn_before_delivery', 'agreement_create_deliveries']].map(([name, table]) => `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE INSERT ON ${table} WHEN EXISTS (SELECT 1 FROM operations WHERE id = NEW.operation_id AND withdrawn_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'dacs_approval_withdrawn'); END`),
  `CREATE TRIGGER IF NOT EXISTS withdrawn_before_claim BEFORE UPDATE ON agreement_create_deliveries WHEN OLD.state = 'issued' AND NEW.state = 'claimed' AND EXISTS (SELECT 1 FROM operations WHERE id = NEW.operation_id AND withdrawn_at IS NOT NULL) BEGIN SELECT RAISE(ABORT, 'dacs_approval_withdrawn'); END`,
  // The signed pay grant is the only lasting record that a wallet request was answered, so every connection keeps it as it is,
  // whatever version of the code opened it. A closed payment also gets no new capability and no new grant.
  ...['INSERT', 'UPDATE'].map((event) => `CREATE TRIGGER IF NOT EXISTS closed_payment_capability_${event.toLowerCase()} BEFORE ${event} ON relay_capabilities
     WHEN EXISTS (${CLOSED_PAYMENT} AND (operation_id = NEW.operation_id OR capability_hash = NEW.capability_hash))
     BEGIN SELECT RAISE(ABORT, 'signed_payment_closed'); END`),
  `CREATE TRIGGER IF NOT EXISTS closed_payment_grant BEFORE INSERT ON signed_relay_grants
     WHEN EXISTS (${CLOSED_PAYMENT} AND operation_id = NEW.operation_id) OR (NEW.kind = 'pay' AND NEW.expires_at = 0)
     BEGIN SELECT RAISE(ABORT, 'signed_payment_closed'); END`,
  // A cancel closed every mark of this payment's handout, so a grant that was still on its way comes too late.
  `CREATE TRIGGER IF NOT EXISTS closed_handout_grant BEFORE INSERT ON signed_relay_grants
     WHEN NEW.kind = 'pay' AND ${MARK_CLOSED('NEW.operation_id')}
     BEGIN SELECT RAISE(ABORT, 'payment_handout_closed'); END`,
  // The unique indexes refuse a second holder too, but a REPLACE would first remove the one that is there. A row that breaks a
  // CHECK of its table is left to that CHECK.
  ...[['INSERT', ''], ['UPDATE', 'capability_hash IS NOT OLD.capability_hash AND ']].map(([event, other]) => `CREATE TRIGGER IF NOT EXISTS signed_payment_one_holder_${event.toLowerCase()} BEFORE ${event} ON signed_relay_grants
     WHEN EXISTS (${HELD_PAYMENT} AND ${other}(capability_hash = NEW.capability_hash
       OR (operation_id = NEW.operation_id AND NEW.kind = 'pay' AND NEW.lane_stage = 'signed'
         AND NEW.first_signed_phase IN ('bind','signature','confirmTx','broadcastTx'))))
     BEGIN SELECT RAISE(ABORT, 'signed payment holder: UNIQUE constraint failed'); END`),
  `CREATE TRIGGER IF NOT EXISTS signed_payment_kept BEFORE DELETE ON signed_relay_grants
     WHEN OLD.kind = 'pay' AND OLD.lane_stage = 'signed'
     BEGIN SELECT RAISE(ABORT, 'signed payment holder is fixed'); END`,
  `CREATE TRIGGER IF NOT EXISTS signed_payment_fixed BEFORE UPDATE ON signed_relay_grants
     WHEN OLD.kind = 'pay' AND OLD.lane_stage = 'signed' AND (OLD.expires_at = 0
       OR ${differs(['capability_hash', 'operation_id', 'account_id', 'wallet', 'kind', 'approved_hash', 'issuer', 'lane_stage', 'first_signed_phase', 'signed_at'])}
       OR ${['lease_hash', 'confirmed_hash', 'confirmed_canonical_hash'].map((column) => `(OLD.${column} IS NOT NULL AND ${differs([column])})`).join(' OR ')})
     BEGIN SELECT RAISE(ABORT, 'signed payment holder is fixed'); END`,
  // Only a signed grant without a confirmation, and without a lease or with a returned one, can close.
  `CREATE TRIGGER IF NOT EXISTS signed_payment_close_unleased BEFORE UPDATE ON signed_relay_grants
     WHEN NEW.kind = 'pay' AND NEW.expires_at = 0 AND (OLD.lane_stage IS NOT 'signed' OR NEW.lane_stage IS NOT 'signed'
       OR EXISTS (SELECT 1 FROM returned_payment_reviews WHERE operation_id=OLD.operation_id)
       OR (NEW.lease_hash IS NOT NULL AND (OLD.given_back_at IS NULL OR OLD.lease_ended_at IS NULL)) OR NEW.confirmed_hash IS NOT NULL OR NEW.confirmed_canonical_hash IS NOT NULL)
     BEGIN SELECT RAISE(ABORT, 'signed payment holder cannot close'); END`,
  `CREATE TRIGGER IF NOT EXISTS lease_return_evidence BEFORE UPDATE OF given_back_at ON signed_relay_grants
     WHEN OLD.given_back_at IS NOT NULL OR NEW.given_back_at > 9007199254740991
       OR (OLD.lease_hash IS NOT NULL AND (OLD.lane_stage IS NOT 'signed' OR OLD.first_signed_phase IS NOT 'bind'
         OR length(OLD.lease_hash)<>64 OR OLD.lease_hash GLOB '*[^0-9a-f]*'
         OR NOT EXISTS (SELECT 1 FROM signed_relay_auth WHERE capability_hash=OLD.capability_hash AND phase='signature')
         OR EXISTS (SELECT 1 FROM signed_relay_auth WHERE capability_hash=OLD.capability_hash AND admitted_at>NEW.given_back_at)))
       OR (OLD.kind='create' AND EXISTS (SELECT 1 FROM agreement_create_deliveries d JOIN agreement_create_events e USING (delivery_id)
         WHERE d.operation_id=OLD.operation_id AND (e.kind<>'retirement' OR json_extract(e.body,'$.hash') IS NOT NULL)))
       OR (OLD.kind='pay' AND (EXISTS (SELECT 1 FROM write_coordinates WHERE operation_id=OLD.operation_id
         AND (reported_tx_hash IS NOT NULL OR reported_at IS NOT NULL OR observation IS NOT NULL OR verified_at IS NOT NULL))
         OR EXISTS (SELECT 1 FROM purchase_wallet_reports WHERE operation_id=OLD.operation_id AND tx_hash IS NOT NULL)
         OR EXISTS (SELECT 1 FROM operation_events WHERE operation_id=OLD.operation_id AND type='payment_signed_copy_saved')))
     BEGIN SELECT RAISE(ABORT, 'lease_return_refused'); END`,
  `CREATE TRIGGER IF NOT EXISTS lease_end_once BEFORE UPDATE OF lease_ended_at ON signed_relay_grants
     WHEN OLD.lease_ended_at IS NOT NULL OR NEW.lease_ended_at > 9007199254740991
     BEGIN SELECT RAISE(ABORT, 'lease_return_refused'); END`,
  // A grant is given back once, with its expiry, while no confirmation and no send is saved. After that nothing uses it. Its lease
  // ends once, later. Then only the close of a payment changes the row.
  `CREATE TRIGGER IF NOT EXISTS given_back_grant_order BEFORE UPDATE ON signed_relay_grants
     WHEN COALESCE(OLD.given_back_at, OLD.lease_ended_at, NEW.given_back_at, NEW.lease_ended_at) IS NOT NULL AND (${differs(GRANT_FIELDS)} OR NOT COALESCE(
       (OLD.given_back_at IS NULL AND OLD.lease_ended_at IS NULL AND NEW.lease_ended_at IS NULL
         AND typeof(NEW.given_back_at) = 'integer' AND NEW.given_back_at >= COALESCE(OLD.signed_at, 1) AND NEW.expires_at BETWEEN 1 AND min(OLD.expires_at, NEW.given_back_at)
         AND OLD.confirmed_hash IS NULL AND OLD.confirmed_canonical_hash IS NULL
         AND NOT EXISTS (SELECT 1 FROM signed_relay_auth WHERE capability_hash = OLD.capability_hash AND phase NOT IN ('bind','signature')))
       OR (OLD.lease_ended_at IS NULL AND NEW.given_back_at = OLD.given_back_at AND NEW.expires_at = OLD.expires_at
         AND typeof(NEW.lease_ended_at) = 'integer' AND NEW.lease_ended_at >= OLD.given_back_at
         AND length(OLD.lease_hash) = 64 AND OLD.lease_hash NOT GLOB '*[^0-9a-f]*')
       OR (NEW.given_back_at = OLD.given_back_at AND NEW.lease_ended_at IS OLD.lease_ended_at AND NEW.expires_at IN (OLD.expires_at, 0)), 0))
     BEGIN SELECT RAISE(ABORT, 'lease_return_refused'); END`,
  ...[['INSERT', 'NEW.given_back_at IS NOT NULL OR NEW.lease_ended_at IS NOT NULL OR ', ''], ['UPDATE', '', 'capability_hash IS NOT OLD.capability_hash AND ']].map(([event, own, other]) => `CREATE TRIGGER IF NOT EXISTS given_back_grant_${event.toLowerCase()} BEFORE ${event} ON signed_relay_grants
     WHEN ${own}EXISTS (SELECT 1 FROM signed_relay_grants WHERE ${other}${GIVEN_BACK_LANE})
     BEGIN SELECT RAISE(ABORT, 'lease_given_back'); END`),
  `CREATE TRIGGER IF NOT EXISTS given_back_grant_kept BEFORE DELETE ON signed_relay_grants WHEN OLD.given_back_at IS NOT NULL
     BEGIN SELECT RAISE(ABORT, 'lease_given_back'); END`,
  // Every signed relay request saves its admission before it is sent, so this ends the later ones of a grant that was given back.
  `CREATE TRIGGER IF NOT EXISTS given_back_admission BEFORE INSERT ON signed_relay_auth
     WHEN EXISTS (SELECT 1 FROM signed_relay_grants WHERE capability_hash = NEW.capability_hash AND given_back_at IS NOT NULL)
     BEGIN SELECT RAISE(ABORT, 'lease_given_back'); END`,
  `CREATE TRIGGER IF NOT EXISTS native_payment_cancel_proven BEFORE UPDATE ON operations
     WHEN NEW.status = 'cancelled' AND OLD.status IS NOT 'cancelled'
       AND ((OLD.status IN ('payment_handoff','payment_uncertain') AND json_extract(OLD.terms, '$.protocol.profile') IS '${NATIVE_PROFILE}')
         OR EXISTS (${HELD_PAYMENT} AND operation_id = OLD.id))
       AND NOT COALESCE(${CANCEL_PROVEN}, 0)
     BEGIN SELECT RAISE(ABORT, 'native_payment_cancel_unproven'); END`,
];

// Thrown when an existing app database does not hold exactly the schema this build creates.
class PurchaseStateSchemaError extends Error {
  constructor(detail) {
    super(`purchase state schema mismatch: ${detail}. This app database was made by a different version, so this version cannot open it. ` +
      'Nothing in the file was changed. It may hold an unfinished purchase: keep the file, and check that purchase before buying again. ' +
      'To start without it, use a new data directory.');
    this.code = 'purchase_state_schema_mismatch';
  }
}

const keepAll = () => `Keep the whole data directory${process.env.DACS_DATABASE_PATH ? ' and the files at DACS_DATABASE_PATH' : ''}: ` +
  'the wallet journal in it (wallet-journal.sqlite) records what each wallet has already signed and sent, and without it an unfinished purchase can be neither checked nor finished.';

// Thrown when an existing app database stores a schema version other than this build's. `unfinished` is how many unfinished
// purchases the file holds, or null when that is not known. Only a short decimal version from the file is shown.
class UnsupportedStateSchemaVersionError extends Error {
  constructor(version, unfinished) {
    const label = typeof version === 'string' && /^[0-9]{1,10}$/.test(version) ? version : '(unreadable)';
    const earlier = isEarlierVersion(version), maker = earlier ? 'An earlier' : /^[1-9]/.test(label) ? 'A later' : 'Another';
    const held = unfinished === null ? `${earlier ? 'Its purchases could not be read' : 'This version cannot read its purchases'}, so treat it as holding an unfinished one.`
      : unfinished === 0 ? 'It holds no unfinished purchase.' : `It holds ${unfinished} unfinished ${unfinished === 1 ? 'purchase' : 'purchases'}.`;
    const start = `tart this version with a new data directory${process.env.DACS_DATABASE_PATH ? ' and unset or update DACS_DATABASE_PATH' : ''}.`;
    const next = unfinished === 0 ? `S${start}`
      : `First finish every open purchase with the version that made the file. If one cannot be finished, keep ${earlier ? 'the old folder and the old version' : 'the folder and the version that made it'} for it, ` +
        `and do not buy with that wallet in the new one. Then s${start}`;
    super(`unsupported state schema version ${label}; expected ${SCHEMA_VERSION}. ${maker} version made this app database, so this version cannot open it. ` +
      `Nothing in the file was changed. ${held} ${keepAll()} ${next}`);
    this.code = 'unsupported_state_schema_version';
  }
}

// The stored version is the exact text this build writes; "5.0", " 5" or "0x5" are other versions.
const isCurrentVersion = (stored) => stored === String(SCHEMA_VERSION);
const isEarlierVersion = (stored) => typeof stored === 'string' && /^[1-9][0-9]*$/.test(stored) && Number(stored) < SCHEMA_VERSION;
// Settings stored in the file header that a new file leaves at SQLite's defaults.
const HEADER_PRAGMAS = ['user_version', 'application_id'];

// SQLite evaluates this inside the status update. The client's statement guard permits no application callbacks.
const NOW_MS = "round(unixepoch('subsec') * 1000)";
const auth = 'FROM signed_relay_auth a WHERE a.capability_hash=g.capability_hash';
const validHash = name => `(typeof(${name})='text' AND length(${name})=64 AND ${name} NOT GLOB '*[^0-9a-f]*')`;
// Leased grants can outlive their admissions, of which only the one admitted broadcast stays. Only the stored rule's
// read-back failure proof can cancel one then. No unleased payment ever qualifies for this case.
const SWEPT = `(g.expires_at <= ${NOW_MS} AND g.signed_at < ${NOW_MS} - ${AUTH_RETENTION_MS}
  AND NOT EXISTS (SELECT 1 ${auth} AND a.phase<>'broadcastTx') AND (SELECT count(*) ${auth}) <= 1)`;
const FAILED_PAYMENT = `(${validHash('g.lease_hash')} AND ${validHash('g.confirmed_hash')} AND ${validHash('g.confirmed_canonical_hash')}
  AND (${SWEPT}
    OR (EXISTS (SELECT 1 ${auth} AND a.phase='confirmTx')
      AND NOT EXISTS (SELECT 1 ${auth} AND (
        (a.phase='confirmTx' AND NOT EXISTS (SELECT 1 FROM signed_relay_auth s
          WHERE s.capability_hash=g.capability_hash AND s.phase='signature' AND s.rowid<a.rowid))
        OR (a.phase='broadcast' AND a.rowid < (SELECT max(a.rowid) ${auth} AND a.phase='confirmTx'))
        OR (a.phase='broadcastTx' AND NOT EXISTS (SELECT 1 FROM signed_relay_auth b
          WHERE b.capability_hash=g.capability_hash AND b.phase='broadcast' AND b.rowid<a.rowid))))
      AND (SELECT count(*) ${auth} AND a.phase='broadcastTx') <= 1)))`;
// The sweep retains the signature admission of an unconfirmed grant, including a returned lease.
const RETURNED_ADMISSIONS = `(${LEASE_RETURNED} AND typeof(g.given_back_at)='integer' AND typeof(g.lease_ended_at)='integer' AND ${validHash('g.lease_hash')} AND g.signed_at <= g.given_back_at
  AND NOT EXISTS (SELECT 1 ${auth} AND a.phase NOT IN ('bind','signature'))
  AND EXISTS (SELECT 1 ${auth} AND a.phase='signature'))`;
const ADMISSIONS_PROVEN = `(g.issuer='handoff' AND ${validHash('g.capability_hash')} AND (
  (g.lane_stage='unsigned' AND g.expires_at>0 AND g.signed_at IS NULL AND NOT EXISTS (SELECT 1 ${auth}))
  OR (g.lane_stage='signed' AND g.first_signed_phase='bind' AND typeof(g.signed_at)='integer'
    AND g.signed_at BETWEEN 1 AND ${NOW_MS}
    AND (SELECT count(*) ${auth}) <= ${AUTH_LIMIT}
    AND NOT EXISTS (SELECT 1 ${auth} AND (NOT ${validHash('a.auth_hash')} OR NOT ${validHash('a.request_hash')}
      OR typeof(a.admitted_at)<>'integer' OR a.admitted_at NOT BETWEEN g.signed_at AND ${NOW_MS}
      OR EXISTS (SELECT 1 FROM signed_relay_auth p WHERE p.capability_hash=g.capability_hash
        AND p.rowid<a.rowid AND p.admitted_at>a.admitted_at)))
    AND (${SWEPT} OR (SELECT a.phase='bind' AND a.admitted_at=g.signed_at ${auth} ORDER BY a.rowid LIMIT 1))
    AND ((${NEVER_LEASED} AND EXISTS (SELECT 1 ${auth}) AND NOT EXISTS (SELECT 1 ${auth} AND a.phase NOT IN ('bind','signature')))
      OR ${RETURNED_ADMISSIONS} OR ${FAILED_PAYMENT}))))`;

// The rule above still requires the close, mark or failed transaction. This one also reads
// the grant's admissions and the purchase events in the transaction changing the status.
// SQL checks event counts and evidence types. The application also checks the event bodies,
// terms and approval hashes, transfer bytes, nonce use and report times before authorizing a close.
PLUGIN_SCHEMA.push(`CREATE TRIGGER IF NOT EXISTS native_payment_record BEFORE UPDATE ON operations
      WHEN NEW.status = 'cancelled' AND OLD.status IS NOT 'cancelled'
        AND ((OLD.status IN ('payment_handoff','payment_uncertain') AND json_extract(OLD.terms, '$.protocol.profile') IS '${NATIVE_PROFILE}')
          OR EXISTS (${HELD_PAYMENT} AND operation_id = OLD.id))
        AND (NOT EXISTS (SELECT 1 FROM operation_events WHERE operation_id=OLD.id
               GROUP BY operation_id HAVING min(seq)=1 AND max(seq)=count(*) AND sum(type='payment_handoff')=1)
          OR EXISTS (SELECT 1 FROM returned_payment_reviews WHERE operation_id=OLD.id)
          OR (SELECT count(*) FROM signed_relay_grants WHERE operation_id=OLD.id AND kind='pay') > 1
          OR (NOT EXISTS (SELECT 1 FROM signed_relay_grants WHERE kind='pay' AND operation_id=OLD.id AND lease_hash IS NOT NULL AND lease_ended_at IS NULL) AND (
            EXISTS (SELECT 1 FROM operation_events WHERE operation_id=OLD.id AND type='payment_signed_copy_saved')
            OR EXISTS (SELECT 1 FROM purchase_wallet_reports WHERE operation_id=OLD.id AND
              (tx_hash IS NOT NULL OR NOT EXISTS (SELECT 1 FROM signed_relay_grants WHERE operation_id=OLD.id AND kind='pay')))))
          OR EXISTS (SELECT 1 FROM signed_relay_grants g WHERE g.operation_id=OLD.id AND g.kind='pay'
            AND NOT COALESCE(${ADMISSIONS_PROVEN}, 0)))
      BEGIN SELECT RAISE(ABORT, 'native_payment_cancel_unproven'); END`);

// Keep missing and JSON-null deliveries in the retry scan. SQLite updates membership with the order.
const pendingIndex = `CREATE INDEX IF NOT EXISTS operations_pending_delivery ON operations(id)
  WHERE kind = 'purchase' AND status = 'settled_verified' AND json_extract(state, '$.protocol.delivery') IS NULL`;

function connect(path, initialize) {
  const db = new DatabaseSync(path);
  try {
    for (const pragma of CONNECTION_PRAGMAS) db.exec(pragma);
    if (initialize && !initialize(db)) {
      db.close();
      return null;
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

// One entry per schema object: its type, table and exact SQL text, plus the columns, foreign keys and
// indexes SQLite reports for it, and, in a separate map, one entry per header pragma. The SQL comparison is
// needed because a reversed partial-index predicate leaves the index's columns unchanged, and it is exact
// because the reference is built from the same statements as a new file.
function describeSchema(db) {
  const columns = db.prepare('SELECT * FROM pragma_table_xinfo(?)');
  const foreignKeys = db.prepare('SELECT * FROM pragma_foreign_key_list(?)');
  const indexes = db.prepare('SELECT name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY name');
  const indexColumns = db.prepare('SELECT * FROM pragma_index_xinfo(?)');
  const described = new Map();
  for (const { type, name, tbl_name: table, sql } of db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all()) {
    const entry = { type, table, sql: sql ?? null };
    if (type === 'table') Object.assign(entry, { columns: columns.all(name), foreignKeys: foreignKeys.all(name), indexes: indexes.all(name) });
    if (type === 'index') entry.indexColumns = indexColumns.all(name);
    described.set(name, JSON.stringify(entry));
  }
  const header = new Map(HEADER_PRAGMAS.map((pragma) => [`PRAGMA ${pragma}`, JSON.stringify(db.prepare(`PRAGMA ${pragma}`).get())]));
  return { objects: described, header };
}

// A key call is held even if the answer never reaches the page. A grant without this row
// has only the evidence older wallets recorded. Never manufacture a hash for one.
const KEY_SCHEMA = [
  `CREATE TABLE signed_relay_keys (
    capability_hash TEXT PRIMARY KEY NOT NULL REFERENCES signed_relay_grants(capability_hash),
    lease_hash TEXT NOT NULL, tx_hash TEXT NOT NULL, reference_block INTEGER NOT NULL,
    nonce INTEGER NOT NULL, key_called_at INTEGER NOT NULL
  )`,
  ...['UPDATE', 'DELETE'].map(event => `CREATE TRIGGER key_fixed_${event} BEFORE ${event} ON signed_relay_keys
    BEGIN SELECT RAISE(ABORT, 'wallet key use is fixed'); END`),
  `CREATE TRIGGER key_once BEFORE INSERT ON signed_relay_keys
    WHEN EXISTS (SELECT 1 FROM signed_relay_keys WHERE capability_hash=NEW.capability_hash)
      OR NOT EXISTS (SELECT 1 FROM signed_relay_grants WHERE capability_hash=NEW.capability_hash
        AND lease_hash=NEW.lease_hash AND lane_stage='signed' AND given_back_at IS NULL AND confirmed_hash IS NULL)
    BEGIN SELECT RAISE(ABORT, 'wallet key unavailable'); END`,
  `CREATE TRIGGER key_grant_fixed BEFORE UPDATE ON signed_relay_grants
    WHEN EXISTS (SELECT 1 FROM signed_relay_keys k WHERE k.capability_hash=OLD.capability_hash
      AND (NEW.given_back_at IS NOT NULL OR NEW.lease_hash IS NOT k.lease_hash
        OR NEW.confirmed_hash IS NOT NULL AND NEW.confirmed_hash IS NOT k.tx_hash
        OR ${differs(['capability_hash', 'operation_id', 'account_id', 'wallet', 'kind', 'approved_hash', 'lane_stage'])}))
    BEGIN SELECT RAISE(ABORT, 'wallet key grant is fixed'); END`,
  ...['INSERT', 'DELETE'].map(event => `CREATE TRIGGER key_grant_kept_${event} BEFORE ${event} ON signed_relay_grants
    WHEN EXISTS (SELECT 1 FROM signed_relay_keys WHERE capability_hash=${event === 'INSERT' ? 'NEW' : 'OLD'}.capability_hash)
    BEGIN SELECT RAISE(ABORT, 'wallet key grant is fixed'); END`),
];

function installKeySchema(db) {
  for (const statement of KEY_SCHEMA) db.exec(statement);
  db.exec("INSERT INTO meta VALUES ('signed_relay_keys', '1')");
}

function referenceSchema(withKeys, indexed) {
  const reference = new DatabaseSync(IN_MEMORY);
  try {
    reference.exec(PURCHASE_STATE_SCHEMA);
    for (const statement of PLUGIN_SCHEMA) reference.exec(statement);
    if (withKeys) installKeySchema(reference);
    if (indexed) reference.exec(pendingIndex);
    return describeSchema(reference);
  } finally {
    reference.close();
  }
}

// The first object that differs from the reference, or null when the two schemas are equal.
function mapDifference(actual, expected) {
  for (const [name, description] of expected) {
    if (actual.get(name) !== description) return actual.has(name) ? `${name} differs` : `${name} is missing`;
  }
  for (const name of actual.keys()) {
    if (!expected.has(name)) return `${name} is not part of the schema`;
  }
  return null;
}

function inspectRules(db, withKeys) {
  const actual = describeSchema(db);
  return schemaDifference(actual, referenceSchema(withKeys, actual.objects.has('operations_pending_delivery')));
}

function schemaDifference(actual, expected) {
  return mapDifference(actual.header, expected.header) ?? mapDifference(actual.objects, expected.objects);
}

// Expiry leaves saved Agreements and anchor claims open. A paid protocol purchase needs
// a completed buyer copy with readback or a final bundle rejection.
const FINISHED = new Set(['payment_failed', 'payment_mismatch', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function isOpen({ status, terms: rawTerms, state: rawState }) {
  const terms = JSON.parse(rawTerms), state = JSON.parse(rawState);
  if (!isRecord(terms) || !isRecord(state)) return true;
  if (FINISHED.has(status)) return false;
  if (state.protocol !== undefined && !isRecord(state.protocol)) return true;
  if (status === 'expired' && !state.protocol?.agreement && !state.protocol?.walletAnchorClaimed) return false;
  if (status === 'settled_verified') {
    if (terms.protocol === undefined && state.protocol === undefined) return false;
    if (!isRecord(terms.protocol)) return true;
    if (state.protocol?.stage === 'bundle-rejected') return false;
    if (state.protocol?.stage === 'completed' && state.protocol.bundle?.buyerCopyReadBack === true) return false;
  }
  return true;
}

// A purchase is finished when its own record is not open (isOpen) and, with a final status, no wallet request for its Agreement is still in doubt.
const PURCHASES = `SELECT o.id, o.status, o.terms, o.state,
  COALESCE(json_type(o.state, '$.protocol.walletAnchorReceipt') = 'object', 0) OR COALESCE(json_type(o.state, '$.protocol.agreement') = 'object', 0) AS recorded,
  COALESCE(json_extract(o.state, '$.protocol.walletAnchorClaimed'), 0) <> 0
    OR EXISTS (SELECT 1 FROM operation_events WHERE operation_id = o.id AND type = 'protocol_wallet_anchor_claimed') AS claimed,
  EXISTS (SELECT 1 FROM operation_events WHERE operation_id = o.id AND type = 'protocol_wallet_anchor_intent') AS planned,
  EXISTS (SELECT 1 FROM agreement_create_deliveries WHERE operation_id = o.id) AS requested
  FROM operations o WHERE o.kind = 'purchase'`;

// Whether a fetched request can never be included any more: its last mark names the whole proof, which portal/agreement-create-delivery.mjs
// asks for too. The caller has checked the request and its events. A request that names no transaction has no such proof.
function isSpent(db, { delivery_id: id, request_bytes: bytes }) {
  const mark = JSON.parse(db.prepare("SELECT body FROM agreement_create_events WHERE delivery_id = ? AND kind = 'retirement' ORDER BY seq DESC LIMIT 1").get(id)?.body ?? 'null');
  const content = JSON.parse(Buffer.from(bytes).toString('utf8'))?.transaction?.content;
  return mark?.state === 'retired' && isRecord(content) && spentProofMatches(mark.proofs, content);
}

// A claim that was saved without its request, and a record that the service's own reader does not accept, are in doubt.
function isFinished(db, { id, recorded, claimed, planned, requested, ...purchase }) {
  if (isOpen(purchase)) return false;
  if (purchase.status === 'settled_verified') return true;
  if (claimed && !requested) return false;
  if (recorded || !(planned || requested)) return true;
  const { lane, delivery } = relayRecord(db, id, 'create', { spent: request => isSpent(db, request) });
  if (lane === 'unknown' || relayRecord(db, id, 'pay').lane !== 'unsigned') return false;
  return delivery?.state !== 'claimed' || isSpent(db, delivery);
}

// How many unfinished purchases an earlier version's file holds, or null when it cannot be read. It only reads: the view, which gives
// the grants of version 4 the two columns that the reader expects, belongs to this connection alone.
function countUnfinished(db) {
  try {
    if (!db.prepare('SELECT 1 FROM operations LIMIT 1').get()) return 0;
    // A file from before the delivery tables holds no request, so only the purchase's own record can say that a wallet claimed one.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agreement_create_deliveries'").get()) {
      return db.prepare("SELECT status, terms, state FROM operations WHERE kind = 'purchase'").all()
        .filter(purchase => isOpen(purchase) || JSON.parse(purchase.state).protocol?.walletAnchorClaimed).length;
    }
    db.exec('CREATE TEMP VIEW signed_relay_grants AS SELECT *, NULL AS given_back_at, NULL AS lease_ended_at FROM main.signed_relay_grants');
    return db.prepare(PURCHASES).all().filter(purchase => !isFinished(db, purchase)).length;
  } catch { return null; }
}

// Reads an existing file through a read-only connection: closing a read-write one checkpoints a crashed
// WAL file into the database, so a refused file's bytes must never meet one. Returns the number of schema
// objects, the stored version (null when there is no version row), for a stored current version the first
// schema difference and for an earlier one its number of unfinished purchases. Throws an error carrying the cause
// when the file cannot be read.
function readState(path) {
  let db;
  try {
    const file = realpathSync(path);
    if (existsSync(`${file}-wal`) || existsSync(`${file}-journal`)) {
      // SQLite may maintain its shared WAL index while reading the committed frames.
      db = new DatabaseSync(file, { readOnly: true });
    } else {
      db = new DatabaseSync(`${pathToFileURL(file).href}?mode=ro&immutable=1`, { readOnly: true });
    }
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const objects = db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n;
    const hasMeta = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
    const versionRow = hasMeta ? db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() : undefined;
    const version = versionRow?.value ?? null;
    const legacy = isCurrentVersion(version) && !db.prepare("SELECT 1 FROM meta WHERE key='signed_relay_keys'").get();
    const difference = isCurrentVersion(version) ? inspectRules(db, !legacy) : null;
    const needsIndex = isCurrentVersion(version) && !db.prepare("SELECT 1 FROM sqlite_master WHERE name='operations_pending_delivery'").get();
    return { objects, version, difference, legacy: legacy || needsIndex, unfinished: isEarlierVersion(version) ? countUnfinished(db) : null };
  } catch (error) {
    throw new Error(`cannot read the state database ${path}: ${error.message}. Nothing in the file was changed. It may hold an unfinished purchase. ${keepAll()}`, { cause: error });
  } finally {
    if (db?.isOpen) db.close();
  }
}

// Creates the whole schema in one BEGIN IMMEDIATE, after re-checking under that lock that no other run
// created it first. A crash before COMMIT leaves no schema object, so the next open creates it again.
// Returns the open database, or null when another run's schema was already there.
function createDatabase(path) {
  return connect(path, db => {
    db.exec('BEGIN IMMEDIATE');
    if (db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get().n > 0) {
      db.exec('ROLLBACK');
      return false;
    }
    db.exec(PURCHASE_STATE_SCHEMA);
    for (const statement of PLUGIN_SCHEMA) db.exec(statement);
    installKeySchema(db);
    db.exec(pendingIndex);
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
    db.exec('COMMIT');
    return true;
  });
}

function permissionsError(message) {
  return Object.assign(new Error(message), { code: 'state_database_permissions' });
}

// Windows uses ACLs, so omit the POSIX ownership and mode checks there.
const POSIX = process.platform !== 'win32';

function checkDirectory(dir, setting = process.env.DACS_DATABASE_PATH ? 'The DACS_DATABASE_PATH directory' : 'The database directory') {
  if (!POSIX) return null;
  const info = statSync(dir, { throwIfNoEntry: false });
  if (!info) return null;
  const data = setting === 'DACS_DATA_DIR';
  const advice = data ? 'Use a directory owned by the server user with mode 0700.'
    : 'Give the database its own directory owned by the server user with mode 0700.';
  if (info.uid !== process.geteuid()) throw permissionsError(`${setting} belongs to another user. ${advice}`);
  if (info.mode & 0o022) throw permissionsError(`${setting} is writable by group or others. ${advice}`);
  if (!(info.mode & 0o077)) return null;
  return `${setting} allows group or other access. ${data ? 'Recommended mode is 0700.' : advice}`;
}

const storePath = path => existsSync(path) ? realpathSync(path) : path;

// Check the configured data directory even when the database lives elsewhere. Warn only after a successful start.
export function checkStoreDirectories({ dataDir, databasePath }) {
  const warning = checkDirectory(dataDir, 'DACS_DATA_DIR');
  if (databasePath === IN_MEMORY) return warning;
  const dir = dirname(storePath(databasePath));
  const other = checkDirectory(dir);
  if (warning && other && storePath(dataDir) !== storePath(dir)) return `${warning}\n${other}`;
  return warning ?? other;
}

function prepareFile(path) {
  const file = storePath(path);
  const dir = dirname(file);
  checkDirectory(dir);
  try {
    const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (created && POSIX) chmodSync(dir, 0o700);
  } catch (error) {
    throw permissionsError(`Cannot prepare the state directory with mode 0700 (${error.code}).`);
  }
  const entries = ['', '-wal', '-shm', '-journal'].map(suffix => {
    const name = file + suffix;
    const info = lstatSync(name, { throwIfNoEntry: false });
    if (info && !info.isFile()) throw permissionsError('The state database and its side files must be regular files.');
    if (POSIX && info && info.uid !== process.geteuid()) {
      throw permissionsError('The state database or a side file belongs to another user. Start as its owner. The server will then set existing files to mode 0600.');
    }
    return { name, info };
  });
  // Check every owner before changing any mode. SQLite uses the database mode for its WAL and shared index.
  for (const { name, info } of entries) {
    if (!POSIX || !info || (info.mode & 0o7777) === 0o600) continue;
    try {
      chmodSync(name, 0o600);
    } catch (error) {
      if (error.code === 'ENOENT' && name !== file) continue;
      throw permissionsError(`Cannot set the state database to 0600 (${error.code}).`);
    }
  }
  if (!entries[0].info) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      try {
        // A restrictive umask can also mask the owner's access.
        if (POSIX) fchmodSync(fd, 0o600);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (error.code === 'EEXIST') return prepareFile(path);
      throw permissionsError(`Cannot create the state database with mode 0600 (${error.code}).`);
    }
  }
  return file;
}

/**
 * Opens the app database at `path` (or ':memory:') for read and write: WAL, synchronous FULL, foreign keys on.
 * An absent, empty or schema-less file is created from the client's schema and the plugin's tables. Any other
 * file is read through a read-only connection first and opened only if its stored version text is exactly "5" and
 * its schema (SQL text, columns, indexes, PRAGMA user_version and application_id) equals the one a new file gets;
 * permissions are set before inspection. Only the shared index of an existing WAL may change on refusal.
 * Throws an error with code `unsupported_state_schema_version` for another version (no migration), whose message says whether an
 * earlier version's file holds an unfinished purchase and what to do, an error with
 * code `purchase_state_schema_mismatch` for a schema that differs, and an error carrying the cause when the
 * file cannot be read.
 */
export function openDatabase(path) {
  if (path !== IN_MEMORY) path = prepareFile(path);
  let state = path === IN_MEMORY || statSync(path).size === 0 ? null : readState(path);
  if (!state || state.objects === 0) {
    const created = createDatabase(path);
    if (created) return created;
    state = readState(path);
  }
  if (state.version === null) throw new PurchaseStateSchemaError('the schema has no version row');
  if (!isCurrentVersion(state.version)) throw new UnsupportedStateSchemaVersionError(state.version, state.unfinished);
  if (state.difference) throw new PurchaseStateSchemaError(state.difference);
  // Extend only an exact previous schema. Recheck under the write lock in case another opener got there first.
  if (state.legacy) return connect(path, db => {
    db.exec('BEGIN IMMEDIATE');
    if (!isCurrentVersion(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value)) {
      throw new PurchaseStateSchemaError('the schema version changed during open');
    }
    const installed = db.prepare("SELECT 1 FROM meta WHERE key='signed_relay_keys'").get();
    const difference = inspectRules(db, Boolean(installed));
    if (difference) throw new PurchaseStateSchemaError(difference);
    if (!installed) installKeySchema(db);
    db.exec(pendingIndex);
    db.exec('COMMIT');
    return true;
  });
  return connect(path);
}

/** Returns whether any signed relay grant row exists for `operationId`. */
export function hasSignedRelayGrant(db, operationId) {
  return Boolean(db.prepare('SELECT 1 FROM signed_relay_grants WHERE operation_id = ? LIMIT 1').get(operationId));
}
