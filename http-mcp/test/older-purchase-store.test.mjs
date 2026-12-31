import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PURCHASE_STATE_SCHEMA, PURCHASE_STATUS_HELP } from '@kynesyslabs/dacs-client';
import { openDatabase, SCHEMA_VERSION } from '../src/store/database.mjs';

const OPEN = ['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'payment_failed', 'payment_mismatch'];
const FINISHED = ['agreement_rejected', 'expired', 'terms_changed', 'cancelled', 'superseded', 'settled_verified'];
const reason = (version, held, { maker = 'An earlier', files = '' } = {}) => `unsupported state schema version ${version}; expected ${SCHEMA_VERSION}. ${maker} version made this app database, so this version cannot open it. ` +
  `Nothing in the file was changed. ${held} Keep the whole data directory${files}: the wallet journal in it (wallet-journal.sqlite) records what each wallet has already signed and sent, ` +
  'and without it an unfinished purchase can be neither checked nor finished.';
const HOLDS_ONE = 'It holds 1 unfinished purchase: open-order.', IN_USE = 'It holds no unfinished purchase, but it is still in use or its folder cannot be written, so it was not set aside.';
const SET_ASIDE = Symbol('set aside');
const UNREAD = 'Its purchases could not be read, so treat it as holding an unfinished one.';
const finish = (kept = 'the old folder and the old version') => `First finish every open purchase with the version that made the file. If one cannot be finished, keep ${kept} for it, ` +
  'and do not buy with that wallet in the new one.';
const openMessage = (version, held = HOLDS_ONE) => `${reason(version, held)} ${finish()} Then start this version with a new data directory.`;
const INSTRUCTION = openMessage(3);
const VERSION_CODE = 'unsupported_state_schema_version';

function storePath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'wallet-journal.sqlite'), 'retained wallet journal');
  return join(dir, 'state.sqlite');
}

function store(t, { version = 3, mode = 'DELETE' } = {}) {
  const path = storePath(t);
  const db = new DatabaseSync(path);
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec(`PRAGMA journal_mode = ${mode};
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE operations (id TEXT, kind TEXT, status TEXT, terms TEXT, state TEXT);
    CREATE TABLE operation_events (operation_id TEXT, type TEXT);
    CREATE TABLE write_coordinates (operation_id TEXT)`);
  db.prepare("INSERT INTO meta VALUES ('schema_version', ?)").run(String(version));
  const insert = db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?)');
  const add = (status, { id = 'open-order', kind = 'purchase', terms = '{}', state = '{}' } = {}) => insert.run(id, kind, status, terms, state);
  return { path, db, add };
}

// Another process reads the files. Reading one here would drop the locks that an open connection of this process holds on it.
const READ = `const fs = require('node:fs'), dir = process.argv[1];
  const names = fs.readdirSync(dir).filter(name => name !== 'state.sqlite-shm').sort();
  console.log(JSON.stringify(names.map(name => [name, fs.readFileSync(dir + '/' + name, 'base64')])));`;
function contents(path) {
  const child = spawnSync(process.execPath, ['-e', READ, dirname(path)], { encoding: 'utf8', maxBuffer: 2 ** 26 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

function unchanged(path, check) {
  const before = contents(path);
  try {
    check();
  } finally {
    const after = contents(path);
    assert.deepEqual(after.map(([name]) => name), before.map(([name]) => name));
    for (const [i, [name, bytes]] of before.entries()) assert.ok(bytes === after[i][1], name);
  }
}

// A file without an open order gets another name with the same rows, its wallet journal stays, and a new store is in its place.
function setAside(path, version = 3) {
  const dir = dirname(path), journal = readFileSync(join(dir, 'wallet-journal.sqlite'));
  const rows = file => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('SELECT * FROM operations').all(); } finally { db.close(); } };
  const before = rows(path), db = openDatabase(path);
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, String(SCHEMA_VERSION));
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  } finally { db.close(); }
  assert.deepEqual(rows(`${path}.v${version}.older`), before);
  assert.deepEqual(readFileSync(join(dir, 'wallet-journal.sqlite')), journal);
}

test('the start says what begins anew, what stays in use and where the old file is', t => {
  const { path, db, add } = store(t), lines = [];
  add('cancelled');
  db.close();
  t.mock.method(process.stderr, 'write', text => { lines.push(text); return true; });
  openDatabase(path).close();
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.level, 'warn');
  assert.equal(entry.event, 'older_database_set_aside');
  assert.equal(entry.version, '3');
  assert.equal(entry.kept, path + '.v3.older');
  assert.equal(entry.message, "No unfinished purchase was found; a new database was started. Accounts, wallet links and saved one-time keys start anew. The wallet's own record of payments (wallet-journal.sqlite) stays in use.");
});

function refused(path, message = INSTRUCTION) {
  if (message === SET_ASIDE) return setAside(path);
  unchanged(path, () => assert.throws(() => openDatabase(path), { code: VERSION_CODE, message }));
}

test('the store cases cover the purchase statuses of the installed client', () => {
  assert.deepEqual([...OPEN, ...FINISHED].sort(), Object.keys(PURCHASE_STATUS_HELP).sort());
});

for (const status of OPEN) {
  test(`an older store with a purchase in ${status} directs the operator to the version that made it`, t => {
    const { path, db, add } = store(t, { mode: 'PERSIST' });
    add('cancelled', { id: 'ended' });
    add(status);
    db.close();
    refused(path);
  });
}

for (const status of FINISHED) {
  test(`an older store with a finished ${status} purchase is set aside`, t => {
    const { path, db, add } = store(t);
    add(status);
    db.close();
    refused(path, SET_ASIDE);
  });
}

// These files have no table of Agreement requests or relay grants yet.
for (const [name, trace] of [['a saved payment', "INSERT INTO write_coordinates VALUES ('open-order')"],
  ['the event of its handout', "INSERT INTO operation_events VALUES ('open-order', 'payment_handoff')"]]) {
  test(`an older store with an ended purchase and ${name} is refused`, t => {
    for (const status of ['cancelled', 'superseded', 'expired', 'terms_changed']) {
      const { path, db, add } = store(t);
      add('cancelled', { id: 'ended' });
      add(status);
      db.exec(trace);
      db.close();
      refused(path);
    }
  });
}

test('an older store without the table of payments is refused as unread', t => {
  const { path, db, add } = store(t);
  add('cancelled');
  db.exec('DROP TABLE write_coordinates');
  db.close();
  refused(path, openMessage(3, UNREAD));
});

test('protocol settlement includes completion and readback of the buyer copy', t => {
  for (const [stage, buyerCopyReadBack, finished] of [['awaiting-countersignature', true, false], ['completed', false, false], ['completed', true, true]]) {
    const { path, db, add } = store(t);
    add('settled_verified', { terms: '{"protocol":{}}', state: JSON.stringify({ protocol: { stage, bundle: { buyerCopyReadBack } } }) });
    db.close();
    refused(path, finished ? SET_ASIDE : INSTRUCTION);
  }
});

test('an expired purchase needs a readable protocol record when present', t => {
  for (const [protocol, message] of [['bad', INSTRUCTION], [1, INSTRUCTION], [[], INSTRUCTION], [null, INSTRUCTION], [{}, SET_ASIDE]]) {
    const { path, db, add } = store(t);
    add('expired', { state: JSON.stringify({ protocol }) });
    db.close();
    refused(path, message);
  }
});

test('unknown and unreadable purchase states in earlier versions receive the same instructions', t => {
  for (const [status, details] of [[null], ['unknown'], ['CANCELLED'], ['expired', { state: '{' }], ['settled_verified', { terms: 'null' }],
    ['expired', { state: '{"protocol":{"walletAnchorClaimed":true}}' }], ['expired', { state: '{"protocol":{"agreement":{}}}' }],
    ['expired', { state: '{"protocol":{"walletAnchorReceipt":{}}}' }]]) {
    const { path, db, add } = store(t, { version: 2 });
    add(status, details);
    db.close();
    refused(path, openMessage(2, details?.state === '{' ? UNREAD : HOLDS_ONE));
  }
  const { path, db, add } = store(t, { version: 1 });
  add('approved');
  db.exec('ALTER TABLE operations DROP COLUMN status');
  db.close();
  refused(path, openMessage(1, UNREAD));
});

for (const [status, protocol, message] of [
  ['expired', { agreement: {} }, INSTRUCTION],
  ['expired', { agreement: {}, walletAnchorClaimed: true }, INSTRUCTION],
  ['settled_verified', { stage: 'delivery-rejected' }, INSTRUCTION],
  ['settled_verified', { stage: 'bundle-rejected' }, SET_ASIDE],
]) {
  test(`an older store with ${status} and ${protocol.stage ?? 'an Agreement'}${protocol.walletAnchorClaimed ? ' and an anchor claim' : ''}`, t => {
    const { path, db, add } = store(t);
    add(status, { terms: '{"protocol":{}}', state: JSON.stringify({ protocol }) });
    db.close();
    refused(path, message);
  });
}

test('a paid purchase with protocol progress needs matching protocol terms', t => {
  for (const protocol of [{ stage: 'completed', bundle: { buyerCopyReadBack: true } }, { stage: 'bundle-rejected' }]) {
    const { path, db, add } = store(t);
    add('settled_verified', { state: JSON.stringify({ protocol }) });
    db.close();
    refused(path);
  }
});

test('a paid protocol purchase without saved progress still needs attention', t => {
  const { path, db, add } = store(t);
  add('settled_verified', { terms: '{"protocol":{}}' });
  db.close();
  refused(path);
});

test('an empty operations table needs no purchase columns', t => {
  const { path, db } = store(t, { version: 1 });
  db.exec('ALTER TABLE operations DROP COLUMN status');
  db.close();
  setAside(path, 1);
});

// The last version 3 plugin schema (d4eac006), alongside the client tables before approval withdrawal.
const VERSION_THREE = `
CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS wallets (
     address TEXT PRIMARY KEY,
     account_id TEXT NOT NULL REFERENCES accounts(id),
     scheme TEXT NOT NULL,
     linked_at TEXT NOT NULL,
     link_challenge_id TEXT NOT NULL UNIQUE
   );
CREATE INDEX IF NOT EXISTS wallets_by_account ON wallets(account_id);
CREATE TABLE IF NOT EXISTS agents (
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
   );
CREATE TABLE IF NOT EXISTS oidc_models (
     model TEXT NOT NULL,
     id TEXT NOT NULL,
     payload TEXT NOT NULL,
     grant_id TEXT,
     user_code TEXT,
     uid TEXT,
     expires_at INTEGER,
     consumed_at INTEGER,
     PRIMARY KEY (model, id)
   );
CREATE INDEX IF NOT EXISTS oidc_by_grant ON oidc_models(grant_id);
CREATE INDEX IF NOT EXISTS oidc_by_uid ON oidc_models(model, uid);
CREATE INDEX IF NOT EXISTS oidc_by_user_code ON oidc_models(model, user_code);
CREATE TABLE IF NOT EXISTS used_link_nonces (
     nonce TEXT PRIMARY KEY,
     account_id TEXT NOT NULL,
     used_at TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS secrets (
     name TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS relay_capabilities (
     capability_hash TEXT PRIMARY KEY,
     account_id TEXT NOT NULL,
     operation_id TEXT NOT NULL,
     wallet TEXT NOT NULL,
     phases TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
CREATE INDEX IF NOT EXISTS relay_capabilities_by_operation ON relay_capabilities(operation_id);
CREATE TABLE IF NOT EXISTS signed_relay_grants (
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
    CHECK ((lane_stage = 'signed') = (first_signed_phase IS NOT NULL))
  );
CREATE TABLE IF NOT EXISTS signed_relay_auth (
    auth_hash TEXT PRIMARY KEY,
    capability_hash TEXT NOT NULL REFERENCES signed_relay_grants(capability_hash),
    request_hash TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('bind','signature','confirmTx','broadcast','broadcastTx')),
    admitted_at INTEGER NOT NULL
  );
CREATE INDEX IF NOT EXISTS signed_relay_by_lane ON signed_relay_grants(operation_id, kind);
CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_signed_per_lane
    ON signed_relay_grants(operation_id, kind) WHERE lane_stage = 'signed';
CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_signature
    ON signed_relay_auth(capability_hash) WHERE phase = 'signature';
CREATE UNIQUE INDEX IF NOT EXISTS signed_relay_one_broadcast_claim
    ON signed_relay_auth(capability_hash) WHERE phase = 'broadcast';
CREATE INDEX IF NOT EXISTS signed_relay_auth_by_time ON signed_relay_auth(admitted_at);
CREATE TABLE IF NOT EXISTS agreement_create_deliveries (
     delivery_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE,
     account_id TEXT NOT NULL, wallet TEXT NOT NULL, terms_hash TEXT NOT NULL, kind TEXT NOT NULL,
     request_bytes BLOB NOT NULL, request_hash TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('issued','claimed')),
     start_record_id TEXT, claim_expires_at TEXT, journal_capability_hash TEXT,
     created_at TEXT NOT NULL, claimed_at TEXT
   );
CREATE TABLE IF NOT EXISTS agreement_create_events (
     delivery_id TEXT NOT NULL, seq INTEGER NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('pass','browser-stage','result','retirement')),
     body TEXT NOT NULL, created_at TEXT NOT NULL,
     PRIMARY KEY (delivery_id, seq)
   );
CREATE TABLE IF NOT EXISTS stop_suspensions (
     operation_id TEXT PRIMARY KEY,
     observed_at TEXT NOT NULL,
     cause TEXT NOT NULL,
     route TEXT NOT NULL
   );
CREATE TABLE IF NOT EXISTS purchase_wallet_reports (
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
   );
CREATE TABLE IF NOT EXISTS purchase_session_recovery (
     operation_id TEXT PRIMARY KEY REFERENCES operations(id),
     account_id TEXT NOT NULL, wallet TEXT NOT NULL,
     binding_generation TEXT NOT NULL, startup_binding_digest TEXT NOT NULL,
     delivery_id TEXT NOT NULL, start_id TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('active','recovering','recovered','terminal')),
     revision INTEGER NOT NULL CHECK (revision >= 1),
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
CREATE TRIGGER IF NOT EXISTS purchase_session_recovery_fixed BEFORE UPDATE ON purchase_session_recovery
     WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.account_id IS NOT OLD.account_id OR NEW.wallet IS NOT OLD.wallet
       OR NEW.binding_generation IS NOT OLD.binding_generation OR NEW.startup_binding_digest IS NOT OLD.startup_binding_digest
       OR NEW.delivery_id IS NOT OLD.delivery_id OR NEW.revision IS NOT OLD.revision + 1 OR OLD.state = 'terminal'
     BEGIN SELECT RAISE(ABORT, 'purchase_session_recovery row is fixed'); END;
`;

for (const active of [false, true]) {
  test(`version 3 tables with ${active ? 'an active purchase' : 'no purchases'}`, t => {
    const path = storePath(t);
    const db = new DatabaseSync(path);
    try {
      db.exec('BEGIN');
      db.exec(PURCHASE_STATE_SCHEMA);
      db.exec('ALTER TABLE operations DROP COLUMN withdrawn_at');
      db.exec(VERSION_THREE);
      db.exec("INSERT INTO meta VALUES ('schema_version', '3')");
      if (active) db.exec(`
        INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('account', 'issuer', 'subject', 'then');
        INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash,
          state, handoff_token_hash, expires_at, created_at, updated_at)
        VALUES ('order', 'account', 'purchase', 'request', 'digest', 'payment_uncertain', '{}', 'terms',
          '{}', 'handoff', 'later', 'then', 'then')`);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    refused(path, active ? openMessage(3, 'It holds 1 unfinished purchase: order.') : SET_ASIDE);
  });
}

test('empty older stores and stores with other operations are set aside', t => {
  for (const [version, kind] of [[3], [3, 'publication']]) {
    const { path, db, add } = store(t, { version });
    if (kind) add('payment_uncertain', { kind });
    db.close();
    setAside(path, version);
  }
});

const possible = (version, maker, { files = '', setting = '' } = {}) => `${reason(version, 'This version cannot read its purchases, so treat it as holding an unfinished one.', { maker, files })} ` +
  `${finish('the folder and the version that made it')} Then start this version with a new data directory${setting}.`;
const ELSEWHERE = { files: ' and the files at DACS_DATABASE_PATH', setting: ' and unset or update DACS_DATABASE_PATH' };

test('a newer store may hold an open purchase', t => {
  const version = SCHEMA_VERSION + 1;
  const { path, db, add } = store(t, { version });
  add('payment_uncertain');
  db.close();
  refused(path, possible(version, 'A later'));
});

test('the version label is limited to ten decimal digits and the advice accounts for unknown versions', t => {
  for (const [version, label] of [['1234567890', '1234567890'], ['12345678901', '(unreadable)'], ['4.0', '(unreadable)'],
    ['3\nprivate value', '(unreadable)'], ['03', '03']]) {
    const { path, db } = store(t, { version });
    db.close();
    refused(path, possible(label, label === '1234567890' ? 'A later' : 'Another'));
  }
});

test('a damaged file is refused unchanged and a blank file receives the current schema', t => {
  const damaged = storePath(t);
  writeFileSync(damaged, 'unreadable store'.repeat(100));
  unchanged(damaged, () => assert.throws(() => openDatabase(damaged), /cannot read the state database/));
  const blank = storePath(t);
  writeFileSync(blank, '');
  const db = openDatabase(blank);
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, String(SCHEMA_VERSION));
  } finally {
    db.close();
  }
});

test('committed purchases in a retained WAL are read without a shared memory file', t => {
  const { path, db, add } = store(t, { mode: 'WAL' });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  add('payment_uncertain');
  const copy = storePath(t);
  for (const suffix of ['', '-wal']) copyFileSync(path + suffix, copy + suffix);
  refused(copy);
});

function startRefused(path, purchases, message) {
  const bin = fileURLToPath(new URL('../bin/dacs-chatgpt-plugin.mjs', import.meta.url));
  const system = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(TMP|TEMP|TMPDIR|SystemRoot)$/i.test(name)));
  unchanged(path, () => {
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin], {
      encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
      env: { ...system, DACS_PUBLIC_ORIGIN: 'https://example.invalid', DACS_OAUTH_COOKIE_KEYS: 'test-only-cookie-placeholder'.repeat(2),
        DACS_DATA_DIR: dirname(path), DACS_DATABASE_PATH: path, DACS_SDK_PURCHASES: purchases, PORT: '0',
        DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: 'https://node.invalid', DACS_CHAIN_NETWORK: 'demos-testnet',
        DACS_TP1_TRANSPORT_AUTHORITY: 'tp1-node', DACS_EMBEDDED_WALLET_WRITES: 'testnet-held' },
    });
    assert.ifError(child.error);
    assert.equal(child.status, 2, child.stderr);
    assert.equal(child.stdout, '');
    assert.equal(child.stderr, `startup error: ${message}\n`);
  });
}

test('startup names the database setting and gives one line for an unreadable version', t => {
  const { path, db } = store(t, { version: '4\nprivate value' });
  db.close();
  startRefused(path, 'off', possible('(unreadable)', 'Another', ELSEWHERE));
});

for (const purchases of ['off', 'on']) {
  test(`the start command reads committed WAL purchases during another process's write with SDK purchases ${purchases}`, t => {
    const { path, db, add } = store(t, { mode: 'WAL' });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    add('payment_handoff');
    db.exec("BEGIN IMMEDIATE; UPDATE operations SET status = 'cancelled'");
    const next = 'tart this version with a new data directory and unset or update DACS_DATABASE_PATH.';
    startRefused(path, purchases, `${reason(3, HOLDS_ONE, ELSEWHERE)} ${finish()} Then s${next}`);
    assert.equal(db.isTransaction, true);
    db.exec('COMMIT');
    // The other process still has the file open, so it keeps its name.
    startRefused(path, purchases, `${reason(3, IN_USE, ELSEWHERE)} Stop the version that made it and start this version again, or s${next}`);
  });
}
