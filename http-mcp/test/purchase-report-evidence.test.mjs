// Wallet payment reports kept as unverified evidence: who may record one, what is stored, and what survives a retry,
// a restart or a killed process. Every case runs the real recorder on a real app database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/store/database.mjs';
import { createAccountService } from '../src/accounts.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createPurchaseReportRecorder } from '../src/portal/purchase-report-evidence.mjs';

const WORKER = fileURLToPath(new URL('./fixtures/purchase-report-worker.mjs', import.meta.url));
const NOW = Date.UTC(2026, 0, 1);
const LATER = NOW + 60_000;
const FAR_FUTURE = '2999-01-01T00:00:00.000Z';
const HANDOFF_SECRET = 'h'.repeat(40);
const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const REPORT_LIMIT = 8;

const iso = (ms) => new Date(ms).toISOString();
const refusedWith = (code) => (error) => error.name === 'OperationError' && error.code === code;

function tempPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-purchase-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state.db');
}

// An app database with its operation store and report recorder, closed when the test ends.
function open(t, path, { now = () => NOW, wrapOps = (ops) => ops } = {}) {
  const db = openDatabase(path);
  t.after(() => { if (db.isOpen) db.close(); });
  const ops = createOperationStore({ db, handoffSecret: HANDOFF_SECRET, now: () => NOW });
  const recorder = createPurchaseReportRecorder({ db, ops: wrapOps(ops), now });
  const rows = () => db.prepare('SELECT * FROM purchase_wallet_reports ORDER BY operation_id, seq').all().map((row) => ({ ...row }));
  return { db, ops, recorder, rows };
}

// A new database holding one purchase whose payment handoff is open, and what its portal page would send.
function openPurchase(t, { kind = 'purchase', status = 'payment_handoff', terms = { buyer: { wallet: 'wallet-buyer' } }, ...options } = {}) {
  const path = tempPath(t);
  const world = open(t, path, options);
  const accountId = createAccountService({ db: world.db, builtinIssuer: 'builtin', now: () => NOW }).resolveFromToken({ issuer: 'external', subject: 'buyer' }).id;
  const create = (idempotencyKey) => {
    const { operation, handoffToken } = world.ops.createIdempotent({ accountId, kind, idempotencyKey, request: { key: idempotencyKey }, status,
      terms, termsHash: 'terms-hash', expiresAt: FAR_FUTURE });
    world.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(FAR_FUTURE, operation.id);
    return { operationId: operation.id, token: handoffToken };
  };
  return { ...world, path, accountId, create, handoff: create('first-key') };
}

const setColumn = (world, column, value) => world.db.prepare(`UPDATE operations SET ${column} = ? WHERE id = ?`).run(value, world.handoff.operationId);

const normalized = (sql) => sql.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')');
const REPORTS_DDL = `CREATE TABLE purchase_wallet_reports (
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
)`;
const SUSPENSIONS_DDL = 'CREATE TABLE stop_suspensions (operation_id TEXT PRIMARY KEY, observed_at TEXT NOT NULL, cause TEXT NOT NULL, route TEXT NOT NULL)';

test('a fresh version-3 database has both report and suspension tables', (t) => {
  const fresh = openDatabase(tempPath(t));
  t.after(() => fresh.close());
  assert.equal(fresh.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, '4');
  const ddl = (name) => normalized(fresh.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)?.sql ?? `no table ${name}`);
  assert.equal(ddl('purchase_wallet_reports'), normalized(REPORTS_DDL));
  assert.equal(ddl('stop_suspensions'), normalized(SUSPENSIONS_DDL));

  const { db, handoff: { operationId } } = openPurchase(t);
  const insert = db.prepare(`INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, wallet_error, wallet_error_code, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const digest = (seq) => String(seq).repeat(64);
  const refusals = {
    'an unknown purchase': ['no-such-purchase', 1, digest(1), HASH, null, null, 'then'],
    'a sequence below one': [operationId, 0, digest(1), HASH, null, null, 'then'],
    'an uppercase digest': [operationId, 1, 'A'.repeat(64), HASH, null, null, 'then'],
    'an uppercase hash': [operationId, 1, digest(1), 'A'.repeat(64), null, null, 'then'],
    'an error over 200 characters': [operationId, 1, digest(1), null, 'e'.repeat(201), null, 'then'],
    'neither a hash nor an error': [operationId, 1, digest(1), null, null, null, 'then'],
    'a code without an error': [operationId, 1, digest(1), HASH, null, 'code', 'then'],
  };
  for (const [label, values] of Object.entries(refusals)) assert.throws(() => insert.run(...values), /constraint failed/, label);
  for (let seq = 1; seq <= REPORT_LIMIT; seq += 1) insert.run(operationId, seq, digest(seq), HASH, null, null, 'then');
  assert.throws(() => insert.run(operationId, REPORT_LIMIT + 1, digest(9), HASH, null, null, 'then'), /CHECK constraint failed/, 'a ninth row');
  assert.throws(() => db.prepare("UPDATE purchase_wallet_reports SET report_digest = ? WHERE seq = 2").run(digest(1)), /UNIQUE constraint failed/, 'a repeated digest');
});

test('a version-3 database file without the report or suspension table is refused unchanged', (t) => {
  for (const table of ['purchase_wallet_reports', 'stop_suspensions']) {
    const path = tempPath(t);
    openDatabase(path).close();
    const raw = new DatabaseSync(path);
    raw.exec(`DROP TABLE ${table}`);
    raw.close();
    const before = readFileSync(path);
    assert.throws(() => openDatabase(path), (error) => error.code === 'purchase_state_schema_mismatch' && error.message.includes(`${table} is missing`), table);
    assert.deepEqual(readFileSync(path), before, table);
  }
});

test('live purchase handoff records one bounded unverified report', (t) => {
  const called = [];
  const wrapOps = (ops) => new Proxy(ops, { get: (target, name) => (...args) => { called.push(name); return target[name](...args); } });
  const { ops, accountId, handoff, recorder, rows } = openPurchase(t, { wrapOps });
  const history = ops.history(handoff.operationId);

  const result = recorder.record({ ...handoff, txHash: HASH, walletError: 'e'.repeat(201), walletErrorCode: 'wallet_timeout' });

  const stored = { txHash: HASH, walletError: 'e'.repeat(200), walletErrorCode: 'wallet_timeout' };
  assert.deepEqual(result, {
    operation: ops.get(accountId, handoff.operationId), verification: null,
    walletReports: [{ seq: 1, ...stored, recordedAt: iso(NOW) }],
  });
  // Canonical JSON orders the members by name.
  const canonical = `{"txHash":"${HASH}","walletError":"${stored.walletError}","walletErrorCode":"wallet_timeout"}`;
  assert.deepEqual(rows(), [{
    operation_id: handoff.operationId, seq: 1, report_digest: createHash('sha256').update(canonical).digest('hex'),
    tx_hash: HASH, wallet_error: stored.walletError, wallet_error_code: 'wallet_timeout', recorded_at: iso(NOW),
  }]);
  assert.equal(result.operation.status, 'payment_handoff');
  assert.deepEqual(ops.history(handoff.operationId), history, 'the report adds no operation event');
  assert.deepEqual(called, ['getByHandoff'], 'the recorder only reads the purchase');

  recorder.record({ ...handoff, txHash: OTHER_HASH });
  const hashOnly = `{"txHash":"${OTHER_HASH}","walletError":null,"walletErrorCode":null}`;
  assert.equal(rows()[1].report_digest, createHash('sha256').update(hashOnly).digest('hex'), 'absent members are hashed as null');
});

test('wallet error text with an unpaired or cut surrogate is recorded as well-formed text', (t) => {
  const { handoff, recorder } = openPurchase(t);
  recorder.record({ ...handoff, walletError: 'lost \ud800 half' });
  const { walletReports } = recorder.record({ ...handoff, walletError: `${'e'.repeat(199)}\u{1f512}` });
  assert.deepEqual(walletReports.map((report) => report.walletError), ['lost \ufffd half', 'e'.repeat(199)]);
});

test('invalid or expired capability writes no purchase report', (t) => {
  const refuses = (world, label, handoff = world.handoff, code = 'not_found') => {
    assert.throws(() => world.recorder.record({ ...handoff, txHash: HASH }), refusedWith(code), label);
    assert.deepEqual(world.rows(), [], label);
  };

  const live = openPurchase(t);
  const { operationId, token } = live.handoff;
  const presented = {
    'a wrong token': { operationId, token: `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}` },
    'a short token': { operationId, token: 'short' },
    'another purchase\'s token': { operationId, token: live.create('second-key').token },
    'an unknown id': { operationId: 'pur_unknown', token },
    'an empty id': { operationId: '', token },
    'an empty token': { operationId, token: '' },
    'an id that is not text': { operationId: 7, token },
    'a missing token': { operationId, token: undefined },
    'an overlong id': { operationId: 'i'.repeat(257), token },
    'an overlong token': { operationId, token: 't'.repeat(1025) },
    'an unpaired surrogate in the id': { operationId: `${operationId}\ud800`, token },
    'an unpaired surrogate in the token': { operationId, token: `${token}\ud800` },
  };
  for (const [label, handoff] of Object.entries(presented)) refuses(live, label, handoff);

  refuses(openPurchase(t, { kind: 'identity' }), 'an operation that is not a purchase');
  refuses(openPurchase(t, { terms: { buyer: { wallet: '' } } }), 'a purchase without a buyer wallet');
  const storedValues = [
    ['handoff_expires_at', null, 'a handoff that was never opened'],
    ['handoff_expires_at', '2999-01-01', 'an expiry that is not in the stored form'],
    ['handoff_expires_at', iso(NOW), 'a handoff that ends at the current time'],
    ['handoff_token_hash', 'not-a-hash', 'a malformed stored token hash'],
  ];
  for (const [column, value, label] of storedValues) {
    const world = openPurchase(t);
    setColumn(world, column, value);
    refuses(world, label);
  }
  // The business clock alone is behind this expiry; the machine's clock is past it.
  const early = openPurchase(t, { now: () => Date.UTC(2001, 0, 1) });
  setColumn(early, 'handoff_expires_at', '2002-01-01T00:00:00.000Z');
  refuses(early, 'a handoff the machine clock has passed');

  const clocks = { 'not a number': () => NaN, negative: () => -1, fractional: () => NOW + 0.5, text: () => String(NOW), throwing: () => { throw new Error('TEST clock'); } };
  for (const [label, now] of Object.entries(clocks)) refuses(openPurchase(t, { now }), `a clock that is ${label}`);

  const mismatches = { accountId: 'acct-other', id: 'pur_other', kind: 'identity' };
  for (const [member, value] of Object.entries(mismatches)) {
    const wrapOps = (ops) => ({ getByHandoff: (...args) => ({ ...ops.getByHandoff(...args), [member]: value }) });
    refuses(openPurchase(t, { wrapOps }), `a purchase read back with another ${member}`);
  }

  const closed = openPurchase(t);
  closed.db.close();
  assert.throws(() => closed.recorder.record({ ...closed.handoff, txHash: HASH }),
    (error) => refusedWith('not_configured')(error) && error.cause instanceof Error, 'an unreadable purchase');
  assert.deepEqual(open(t, closed.path).rows(), [], 'an unreadable purchase');
});

test('malformed report and closed status write no row', (t) => {
  const { handoff, recorder, rows } = openPurchase(t);
  const malformed = {
    'an uppercase hash': { txHash: 'A'.repeat(64) },
    'a short hash': { txHash: 'a'.repeat(63) },
    'a prefixed hash': { txHash: `0x${HASH}` },
    'a hash that is not text': { txHash: [HASH] },
    'an error that is not text': { walletError: { message: 'failed' } },
    'an error holding a NUL character': { walletError: '\0failed' },
    'an uppercase code': { walletError: 'failed', walletErrorCode: 'Timeout' },
    'an overlong code': { walletError: 'failed', walletErrorCode: 'c'.repeat(65) },
    'a code that is not text': { walletError: 'failed', walletErrorCode: 4001 },
    'a code without an error': { txHash: HASH, walletErrorCode: 'wallet_timeout' },
    'neither a hash nor an error': {},
    'null for both': { txHash: null, walletError: null },
    'an empty error alone': { walletError: '' },
  };
  for (const [label, report] of Object.entries(malformed)) {
    assert.throws(() => recorder.record({ ...handoff, ...report }), refusedWith('invalid_report'), label);
  }
  assert.deepEqual(rows(), []);

  for (const status of ['agreement_pending', 'awaiting_approval', 'approved', 'cancelled', 'completed']) {
    const world = openPurchase(t, { status });
    assert.throws(() => world.recorder.record({ ...world.handoff, txHash: HASH }), refusedWith('invalid_report'), status);
    assert.deepEqual(world.rows(), [], status);
  }
  for (const status of ['payment_handoff', 'payment_uncertain', 'broadcast_reported']) {
    const world = openPurchase(t, { status });
    assert.equal(world.recorder.record({ ...world.handoff, txHash: HASH }).operation.status, status);
    assert.equal(world.rows().length, 1, status);
  }
});

test('identical retry survives reopen and history stays in sequence', (t) => {
  const first = openPurchase(t);
  const { handoff, path } = first;
  const failed = { ...handoff, walletError: 'the wallet closed', walletErrorCode: 'wallet_closed' };
  first.recorder.record(failed);
  first.recorder.record({ ...handoff, txHash: HASH });
  const history = [
    { seq: 1, txHash: null, walletError: 'the wallet closed', walletErrorCode: 'wallet_closed', recordedAt: iso(NOW) },
    { seq: 2, txHash: HASH, walletError: null, walletErrorCode: null, recordedAt: iso(NOW) },
  ];
  assert.deepEqual(first.recorder.record(failed).walletReports, history);
  first.db.close();

  const reopened = open(t, path, { now: () => LATER });
  const retried = reopened.recorder.record(failed);
  assert.equal(retried.verification, null);
  assert.deepEqual(retried.walletReports, history, 'the retry keeps the first recorded time');
  assert.equal(reopened.rows().length, 2);

  for (let seq = 3; seq <= REPORT_LIMIT; seq += 1) reopened.recorder.record({ ...handoff, walletError: `failure ${seq}` });
  assert.throws(() => reopened.recorder.record({ ...handoff, walletError: 'failure 9' }), refusedWith('evidence_limit'));
  assert.equal(reopened.rows().length, REPORT_LIMIT);
  const full = reopened.recorder.record(failed).walletReports;
  assert.deepEqual(full.map((report) => report.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(full.slice(0, 2), history);
});

for (const [point, kept] of [['before-commit', 0], ['after-commit', 1]]) {
  test(`a process killed ${point} keeps whole reports only and the retry records it once`, (t) => {
    const { db, handoff, path } = openPurchase(t);
    db.close();
    const report = { ...handoff, txHash: HASH };
    const input = JSON.stringify({ handoffSecret: HANDOFF_SECRET, now: NOW, report });
    const worker = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', WORKER, point, path, input], { encoding: 'utf8' });
    assert.equal(worker.signal, 'SIGKILL', worker.stderr);

    const restarted = open(t, path, { now: () => LATER });
    assert.equal(restarted.rows().length, kept);
    const { operation, walletReports } = restarted.recorder.record(report);
    assert.equal(operation.status, 'payment_handoff');
    assert.deepEqual(walletReports, [{ seq: 1, txHash: HASH, walletError: null, walletErrorCode: null, recordedAt: iso(kept ? NOW : LATER) }]);
  });
}

test('a report refused by a locked database stores nothing and its retry records it once', (t) => {
  const { db, handoff, path, recorder, rows } = openPurchase(t);
  db.exec('PRAGMA busy_timeout = 0');
  const holder = new DatabaseSync(path);
  t.after(() => holder.close());
  holder.exec('BEGIN IMMEDIATE');
  assert.throws(() => recorder.record({ ...handoff, txHash: HASH }), /database is locked/);
  holder.exec('ROLLBACK');
  assert.deepEqual(rows(), []);
  assert.equal(recorder.record({ ...handoff, txHash: HASH }).walletReports.length, 1);
});
