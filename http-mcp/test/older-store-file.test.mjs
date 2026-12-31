// What the store does with a file of another version. One with an unfinished purchase is refused with its name and stays as it is. One without
// is set aside whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateSync } from 'node:zlib';
import { canonicalize } from '@kynesyslabs/dacs';
import { agreementRequestHash, DEVNET_AGREEMENT_KIND } from '@kynesyslabs/dacs-client';
import { CLOSED_PURCHASE_STATUSES, createAgreementCreateDelivery } from '../src/portal/agreement-create-delivery.mjs';
import { isRecoveryTerminal } from '../src/sdk/purchase-recovery.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { createSignedLaneReader } from '../src/wallet/signed-relay-admission.mjs';
import { BUYER, seedPurchase } from './helpers/relay-world.mjs';

// Lossless copy of a closed database made by the writer of version 4, with a purchase in each of four statuses.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/purchase-store.json', import.meta.url), 'utf8'));
const VERSION_FOUR = inflateSync(Buffer.from(fixture.deflate.join(''), 'base64'));
const KEEP = 'Keep the whole data directory: the wallet journal in it (wallet-journal.sqlite) records what each wallet has already signed and sent, ' +
  'and without it an unfinished purchase can be neither checked nor finished.';
const FINISH = 'First finish every open purchase with the version that made the file. If one cannot be finished, keep the old folder and the old version for it, ' +
  'and do not buy with that wallet in the new one. Then start this version with a new data directory.';
const refusedAs = (version, maker, held, next) => ({ code: 'unsupported_state_schema_version',
  message: `unsupported state schema version ${version}; expected 5. ${maker} version made this app database, so this version cannot open it. Nothing in the file was changed. ${held} ${KEEP} ${next}` });
const SET_ASIDE = Symbol('set aside');
const holding = (...ids) => refusedAs(4, 'An earlier', `It holds ${ids.length} unfinished ${ids.length === 1 ? 'purchase' : 'purchases'}: ${ids.join(', ')}.`, FINISH);

/** A folder with the version 4 file, a wallet journal beside it, and `edit` applied to the file by a plain connection. */
function folder(t, edit) {
  const dir = mkdtempSync(join(tmpdir(), 'older-store-')), path = join(dir, 'purchases.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path, VERSION_FOUR, { mode: 0o600 });
  writeFileSync(join(dir, 'wallet-journal.sqlite'), 'the journal', { mode: 0o600 });
  if (edit) {
    const db = new DatabaseSync(path);
    try { edit(db); } finally { db.close(); }
  }
  return { dir, path };
}
const contents = dir => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name)).toString('base64')]);

/** Opens the file twice. Each time it is refused with `expected`, and no file of the folder changes, appears or goes. */
function refused({ dir, path }, expected) {
  if (expected === SET_ASIDE) return setAside({ dir, path });
  const before = contents(dir);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => openDatabase(path), expected);
    assert.deepEqual(contents(dir), before);
  }
}
/** Opens a file without an open order twice. It gets another name with the same rows, a new store is in its place, and nothing else changes. */
function setAside({ dir, path }) {
  const rows = file => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('SELECT * FROM operations ORDER BY id').all(); } finally { db.close(); } };
  const before = rows(path);
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = openDatabase(path);
    try { assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0); } finally { db.close(); }
    assert.deepEqual(rows(path + '.v4.older'), before);
    assert.deepEqual(readdirSync(dir).sort(), ['purchases.sqlite', 'purchases.sqlite.v4.older', 'wallet-journal.sqlite']);
    assert.equal(readFileSync(join(dir, 'wallet-journal.sqlite'), 'utf8'), 'the journal');
  }
}
const finishAll = db => db.exec("UPDATE operations SET status='expired'");
/** The open orders of the version 4 file itself. */
function openIds(t) {
  const db = new DatabaseSync(folder(t).path, { readOnly: true });
  try { return db.prepare("SELECT id FROM operations WHERE status NOT IN ('expired', 'cancelled')").all().map(({ id }) => id); } finally { db.close(); }
}
/** The one purchase that `setOne` changes. */
const ONE = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'older-id-')), path = join(dir, 'purchases.sqlite');
  writeFileSync(path, VERSION_FOUR, { mode: 0o600 });
  const db = new DatabaseSync(path, { readOnly: true });
  try { return oneId(db); } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
})();
function oneId(db) { return db.prepare('SELECT id FROM operations ORDER BY id LIMIT 1').get().id; }
const setOne = (db, { status, terms = {}, state = {} }) => db.prepare('UPDATE operations SET status=?,terms=?,state=? WHERE id=?').run(status, JSON.stringify(terms), JSON.stringify(state), oneId(db));

test('an earlier file with open orders is refused, names them, says what to do, and stays as it is', t => {
  refused(folder(t), holding(...openIds(t)));
  refused(folder(t, db => { finishAll(db); setOne(db, { status: 'payment_handoff' }); }), holding(ONE));
});

test('an earlier file with a paid purchase whose delivery is open holds an unfinished purchase', t => {
  for (const protocol of [{ stage: 'awaiting-delivery' }, { stage: 'awaiting-delivery', bundle: { buyerCopyReadBack: true } }, { stage: 'completed' }, { stage: 'completed', bundle: { buyerCopyReadBack: false } }, {}]) {
    refused(folder(t, db => { finishAll(db); setOne(db, { status: 'settled_verified', terms: { protocol: { jobId: 'job' } }, state: { protocol } }); }), holding(ONE));
  }
});

test('an earlier file whose purchases are all finished is set aside once', t => {
  refused(folder(t, finishAll), SET_ASIDE);
  refused(folder(t, db => { finishAll(db); setOne(db, { status: 'settled_verified', terms: { protocol: { jobId: 'job' } }, state: { protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true } } } }); }), SET_ASIDE);
});

test('an earlier file never takes the name of another one that was set aside', t => {
  const { dir, path } = folder(t, finishAll);
  writeFileSync(path + '.v4.older', 'the first one');
  openDatabase(path).close();
  assert.equal(readFileSync(path + '.v4.older', 'utf8'), 'the first one');
  assert.deepEqual(readdirSync(dir).sort(), ['purchases.sqlite', 'purchases.sqlite.v4.older', 'purchases.sqlite.v4.older-2', 'wallet-journal.sqlite']);
  const kept = new DatabaseSync(path + '.v4.older-2', { readOnly: true });
  try { assert.equal(kept.prepare("SELECT count(*) AS n FROM operations WHERE status='expired'").get().n, 4); } finally { kept.close(); }
});

test('each status counts as the purchase service sees it, but a failed or mismatched payment stays open', t => {
  const complete = { protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true } } }, terms = { protocol: { jobId: 'job' } };
  for (const status of [...CLOSED_PURCHASE_STATUSES, 'agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'a status of its own']) {
    for (const state of [{}, complete]) {
      // A cancelled purchase has nothing to pay or deliver, though the service still reads its record at a start.
      // A failed or mismatched payment was handed out before it got its status.
      const finished = !['payment_failed', 'payment_mismatch'].includes(status) && (status === 'cancelled' || isRecoveryTerminal({ status, terms, state }));
      refused(folder(t, db => { finishAll(db); setOne(db, { status, terms, state }); }), finished ? SET_ASIDE : holding(ONE));
    }
  }
});

const at = "'2026-11-21T12:00:00.000Z'", hex = pair => `'${pair.repeat(32)}'`;
const grant = (kind, stage) => id => `INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at,lane_stage,first_signed_phase)
  VALUES (${hex('d1')},'${id}','account','wallet','${kind}',${hex('e1')},'handoff',5,'${stage}',${stage === 'signed' ? "'bind'" : 'NULL'})`;
/** What a payment request or a signed grant leaves in the file. */
const TRACES = {
  'a saved payment': id => `INSERT INTO write_coordinates (operation_id,kind,network,from_address,nonce_fence,expected_nonce,target,payload,payload_hash,saved_at) VALUES ('${id}','dem-transfer','testnet','from',1,2,'target','{}','hash',${at})`,
  'the event of a handout': id => `INSERT INTO operation_events (operation_id,seq,at,type,data) VALUES ('${id}',99,${at},'payment_handoff','{}')`,
  'a payment grant that was not signed yet': grant('pay', 'unsigned'),
  'a signed payment grant': grant('pay', 'signed'),
  'a signed Agreement grant': grant('create', 'signed'),
  'a wallet report': id => `INSERT INTO purchase_wallet_reports (operation_id,seq,report_digest,tx_hash,recorded_at) VALUES ('${id}',1,${hex('a1')},${hex('b1')},${at})`,
  'a used account number': id => `INSERT INTO wallet_nonce_consumptions VALUES ('from','testnet',2,${hex('b1')},'${id}',${at})`,
};
test('an ended purchase with a payment request or a signed grant is unfinished', async t => {
  for (const [name, trace] of Object.entries(TRACES)) await t.test(name, t => {
    // A recorded Agreement says nothing about the payment.
    for (const [status, state] of [['cancelled'], ['cancelled', { protocol: { agreement: { hash: 'h' } } }], ['superseded'], ['expired'], ['payment_failed'], ['payment_mismatch']]) {
      refused(folder(t, db => { finishAll(db); setOne(db, { status, state }); db.exec(trace(oneId(db))); }), holding(ONE));
    }
  });
});

test('an expired purchase with a wallet receipt alone is unfinished', t => {
  refused(folder(t, db => { finishAll(db); setOne(db, { status: 'expired', state: { protocol: { walletAnchorReceipt: { hash: 'h' } } } }); }), holding(ONE));
});

// The other process ends without closing, so its order stays in the write-ahead log.
test('an order that another process saves after the first reading is named, and the file stays as it is', t => {
  const { dir, path } = folder(t, finishAll), { close } = DatabaseSync.prototype;
  const late = `const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec("PRAGMA wal_autocheckpoint = 0; UPDATE operations SET status='approved' WHERE id='${ONE}'");
    process.kill(process.pid, 'SIGKILL');`;
  const saved = () => ['purchases.sqlite', 'purchases.sqlite-wal'].map(name => readFileSync(join(dir, name)).toString('base64'));
  let before;
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    close.call(this);
    if (before) return;
    spawnSync(process.execPath, ['--no-warnings', '-e', late, path]);
    before = saved();
  });
  assert.throws(() => openDatabase(path), holding(ONE));
  assert.notEqual(before[1], '');
  assert.deepEqual(saved(), before);
  assert.equal(readdirSync(dir).some(name => name.includes('.older')), false);
});

test('a finished purchase whose Agreement request a wallet fetched is unfinished until its outcome is saved', t => {
  const at = '2026-11-21T12:00:00.000Z';
  const claimed = (state = {}, event = null) => folder(t, db => {
    finishAll(db);
    setOne(db, { status: 'cancelled', state });
    db.exec('DROP TRIGGER agreement_create_deliveries_no_delete; DELETE FROM agreement_create_deliveries; DELETE FROM agreement_create_events');
    db.prepare(`INSERT INTO agreement_create_deliveries (delivery_id,operation_id,account_id,wallet,terms_hash,kind,request_bytes,request_hash,fee_ceiling_os,state,created_at)
      VALUES ('delivery',?,'account','wallet','terms','kind',x'00','request','1','claimed',?)`).run(oneId(db), at);
    if (event) db.prepare("INSERT INTO agreement_create_events VALUES ('delivery',1,?,?,?)").run(event.kind, JSON.stringify(event.body), at);
  });
  refused(claimed(), holding(ONE));
  refused(claimed({}, { kind: 'retirement', body: { state: 'pending' } }), holding(ONE));
  refused(claimed({}, { kind: 'browser-stage', body: {} }), holding(ONE));
  // A mark without its proof and a wallet's own unverified report are no outcome.
  refused(claimed({}, { kind: 'retirement', body: { state: 'retired' } }), holding(ONE));
  refused(claimed({}, { kind: 'result', body: {} }), holding(ONE));
  refused(claimed({ protocol: { walletAnchorReceipt: { hash: 'h' } } }), SET_ASIDE);
  refused(claimed({ protocol: { agreement: { hash: 'h' } } }), SET_ASIDE);
});

const REQUEST = { kind: DEVNET_AGREEMENT_KIND, jobId: 'job', network: 'testnet', owner: 'did:demos:agent:' + BUYER.slice(2), transaction: { content: { nonce: 7, to: 'address' } } };
const PROOFS = { nonce: { planned: 7, transaction: { hash: 'b1'.repeat(32), blockNumber: 11 } }, absence: { storageAddress: 'address', blockNumber: 12 } };
const retired = (proofs = PROOFS) => ['retirement', { state: 'retired', hash: null, proofs }], pending = ['retirement', { state: 'pending', hash: null }];

/** Writes a cancelled purchase whose `request` a wallet fetched, its delivery events, and then `change`. Version 4 and this one take the same rows. */
function writeFetched(db, events = [], change = '', request = REQUEST) {
  const id = 'cancelled', at = '2026-11-21T12:00:00.000Z', hash = agreementRequestHash(request);
  db.prepare("UPDATE operations SET status='cancelled',job_id='job',terms=json_set(terms,'$.network','testnet'),state=? WHERE id=?").run(JSON.stringify({ protocol: { walletAnchorClaimed: true } }), id);
  db.prepare('DELETE FROM operation_events WHERE operation_id=?').run(id);
  for (const [index, [type, data]] of [['created', {}], ['protocol_wallet_anchor_intent', {}], ['protocol_wallet_anchor_claimed', { requestHash: hash }]].entries()) {
    db.prepare('INSERT INTO operation_events (operation_id,seq,at,type,data) VALUES (?,?,?,?,?)').run(id, index + 1, at, type, JSON.stringify(data));
  }
  db.prepare(`INSERT INTO agreement_create_deliveries (delivery_id,operation_id,account_id,wallet,terms_hash,kind,request_bytes,request_hash,fee_ceiling_os,state,start_record_id,claim_expires_at,journal_capability_hash,created_at,claimed_at)
    VALUES ('delivery',?,'acct-relay',?,'terms',?,?,?,'1','claimed','start','5',?,?,?)`).run(id, BUYER, request.kind, Buffer.from(canonicalize(request)), hash, 'c'.repeat(64), at, at);
  db.prepare(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at) VALUES (?,?,'acct-relay',?,'create',?,'claim',5)`).run('d'.repeat(64), id, BUYER, hash);
  events.forEach(([kind, body], index) => db.prepare("INSERT INTO agreement_create_events VALUES ('delivery',?,?,?,?)").run(index + 1, kind, JSON.stringify(body), at));
  db.exec(change);
}

/** Whether the service, over the same rows in its own store, lets the wallet of that purchase go. */
function serviceFrees(t, ...rows) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  seedPurchase(db, { operationId: 'cancelled' });
  writeFetched(db, ...rows);
  const { releaseRecord } = createAgreementCreateDelivery({ db, starts: {}, gates: {}, signedLane: createSignedLaneReader({ db }) });
  const { complete, delivery } = releaseRecord({ accountId: 'acct-relay', operationId: 'cancelled' });
  return complete && delivery?.state !== 'claimed';
}

test('a request counts as open for as long as the service holds its wallet', async t => {
  const withoutRow = 'DROP TRIGGER agreement_create_deliveries_no_delete; DELETE FROM agreement_create_deliveries; DELETE FROM signed_relay_grants;';
  const { nonce, absence } = PROOFS, { transaction } = nonce;
  for (const [name, free, ...rows] of [
    ['no wallet fetched the request', true, [], "UPDATE agreement_create_deliveries SET state='issued',claimed_at=NULL,journal_capability_hash=NULL; DELETE FROM signed_relay_grants"],
    ['a plan without a claim and without a request', true, [], withoutRow + `UPDATE operations SET state='{"protocol":{}}' WHERE id='cancelled'; DELETE FROM operation_events WHERE type='protocol_wallet_anchor_claimed'`],
    ['the whole proof', true, [retired()]],
    ['the whole proof after an earlier mark', true, [pending, retired()]],
    ['nothing after the fetch', false],
    ['a pending mark', false, [pending]],
    ['a pending mark after the proof', false, [retired(), pending]],
    ['a wallet report', false, [['result', { state: 'submitted', hash: 'e'.repeat(64) }]]],
    ['a wallet report of an unknown outcome', false, [['result', { state: 'unknown' }]]],
    ['a mark without proofs', false, [retired(null)]],
    ['a mark of an account number alone', false, [retired({ nonce: { planned: 7, observed: 8 }, absence: null })]],
    ['the proof of another account number', false, [retired({ nonce: { ...nonce, planned: 8 }, absence })]],
    ['a transaction without its hash', false, [retired({ nonce: { ...nonce, transaction: { ...transaction, hash: 'x' } }, absence })]],
    ['a transaction without its block', false, [retired({ nonce: { ...nonce, transaction: { hash: transaction.hash } }, absence })]],
    ['no empty read', false, [retired({ nonce })]],
    ['an empty read of another address', false, [retired({ nonce, absence: { ...absence, storageAddress: 'other' } })]],
    ['an empty read before the transaction', false, [retired({ nonce, absence: { ...absence, blockNumber: 10 } })]],
    ['a missing event number', false, [retired()], 'UPDATE agreement_create_events SET seq=2'],
    ['an event that cannot be read', false, [retired(), pending], "UPDATE agreement_create_events SET body='{' WHERE seq=2"],
    ['a request that is not the hashed one', false, [retired()], "UPDATE agreement_create_deliveries SET request_bytes=x'7b7d'"],
    ['a request without its transaction', false, [retired()], '', { ...REQUEST, transaction: {} }],
    ['a request that names no transaction', false, [retired()], '', { ...REQUEST, transaction: undefined }],
    ['no relay grant', true, [retired()], 'DELETE FROM signed_relay_grants'],
    ['no relay grant and a pending mark', false, [pending], 'DELETE FROM signed_relay_grants'],
    ['no relay grant and a mark without proofs', false, [retired(null)], 'DELETE FROM signed_relay_grants'],
    ['a claim without its request', false, [], withoutRow],
    ['the event of a claim without its request', false, [], withoutRow + `UPDATE operations SET state='{"protocol":{}}' WHERE id='cancelled'`],
  ]) await t.test(name, t => {
    assert.equal(serviceFrees(t, ...rows), free);
    refused(folder(t, db => { finishAll(db); writeFetched(db, ...rows); }), free ? SET_ASIDE : holding('cancelled'));
  });
  await t.test('a claim without its request beside a recorded Agreement', t => refused(folder(t, db => {
    finishAll(db);
    writeFetched(db, [], withoutRow + `UPDATE operations SET state='{"protocol":{"walletAnchorClaimed":true,"agreement":{"hash":"h"}}}' WHERE id='cancelled'`);
  }), holding('cancelled')));
});

test('open orders that are still in the write-ahead log are counted, and the log stays as it is', t => {
  const { dir, path } = folder(t, finishAll), writer = new DatabaseSync(path);
  t.after(() => writer.close());
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
  setOne(writer, { status: 'approved' });
  const saved = () => ['purchases.sqlite', 'purchases.sqlite-wal', 'wallet-journal.sqlite'].map(name => readFileSync(join(dir, name)).toString('base64'));
  const before = saved(), names = readdirSync(dir).sort();
  assert.notEqual(before[1], '');
  assert.throws(() => openDatabase(path), holding(ONE));
  assert.deepEqual(saved(), before);
  assert.deepEqual(readdirSync(dir).sort(), names);
});

test('a damaged file is refused as one that may hold an open order', async t => {
  const unread = refusedAs(4, 'An earlier', 'Its purchases could not be read, so treat it as holding an unfinished one.', FINISH);
  await t.test('its purchases are unreadable', t => {
    const { dir, path } = folder(t), db = new DatabaseSync(path, { readOnly: true });
    const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_schema WHERE type='table' AND name='operations'").get(), { page_size: size } = db.prepare('PRAGMA page_size').get();
    db.close();
    const bytes = readFileSync(path);
    bytes.fill(0xff, (rootpage - 1) * size, rootpage * size);
    writeFileSync(path, bytes);
    refused({ dir, path }, unread);
  });
  await t.test('one purchase has a broken record', t => refused(folder(t, db => db.exec("UPDATE operations SET status='settled_verified',terms='{'")), unread));
  await t.test('it has no table of purchases', t => refused(folder(t, db => db.exec('PRAGMA foreign_keys = OFF; DROP TABLE operations')), unread));
  await t.test('it is cut off or no database', t => {
    for (const bytes of [VERSION_FOUR.subarray(0, 5000), Buffer.from('not a database, only text'.repeat(100))]) {
      const { dir, path } = folder(t);
      writeFileSync(path, bytes);
      refused({ dir, path }, error => error.message.startsWith(`cannot read the state database ${path}: `)
        && error.message.endsWith(`. Nothing in the file was changed. It may hold an unfinished purchase. ${KEEP}`));
    }
  });
});

test('a later file, or one with another version text, is refused without a claim about its purchases', t => {
  const unknown = 'This version cannot read its purchases, so treat it as holding an unfinished one.';
  const finish = FINISH.replace('the old folder and the old version', 'the folder and the version that made it');
  for (const [version, maker, label = '(unreadable)'] of [['6', 'A later', '6'], ['10', 'A later', '10'], ['4.0', 'Another'], ['', 'Another'], ['four', 'Another'], ['6\nmore text', 'Another'], ['6'.repeat(40), 'Another']]) {
    refused(folder(t, db => { finishAll(db); db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(version); }), refusedAs(label, maker, unknown, finish));
  }
});

test('the document says what to do with a purchase that cannot be finished', () => {
  const upgrade = readFileSync(new URL('../docs/agreement-create-delivery.md', import.meta.url), 'utf8').split('## Upgrade')[1].split('\n## ')[0].replace(/\s+/g, ' ');
  assert.ok(upgrade.includes('If one cannot be finished, keep the old folder and the old version for it, and do not buy with that wallet in the new one.'));
});

test('the new version starts in a new folder while the earlier file and its journal stay', t => {
  const earlier = folder(t), before = contents(earlier.dir), dir = mkdtempSync(join(tmpdir(), 'newer-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, 'purchases.sqlite'));
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '5');
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  db.close();
  assert.deepEqual(contents(earlier.dir), before);
});
