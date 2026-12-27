// What the store says about a file of another version: whether it holds an unfinished purchase and what to do. The file stays as it is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
const START = 'Start this version with a new data directory.';
const refusedAs = (version, maker, held, next) => ({ code: 'unsupported_state_schema_version',
  message: `unsupported state schema version ${version}; expected 5. ${maker} version made this app database, so this version cannot open it. Nothing in the file was changed. ${held} ${KEEP} ${next}` });
const holding = count => (count === 0 ? refusedAs(4, 'An earlier', 'It holds no unfinished purchase.', START)
  : refusedAs(4, 'An earlier', `It holds ${count} unfinished ${count === 1 ? 'purchase' : 'purchases'}.`, FINISH));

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
  const before = contents(dir);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => openDatabase(path), expected);
    assert.deepEqual(contents(dir), before);
  }
}
const finishAll = db => db.exec("UPDATE operations SET status='expired'");
const oneId = db => db.prepare('SELECT id FROM operations ORDER BY id LIMIT 1').get().id;
const setOne = (db, { status, terms = {}, state = {} }) => db.prepare('UPDATE operations SET status=?,terms=?,state=? WHERE id=?').run(status, JSON.stringify(terms), JSON.stringify(state), oneId(db));

test('an earlier file with open orders is refused, says how many it holds and what to do, and stays as it is', t => {
  refused(folder(t), holding(2));
  refused(folder(t, db => { finishAll(db); setOne(db, { status: 'payment_handoff' }); }), holding(1));
});

test('an earlier file with a paid purchase whose delivery is open holds an unfinished purchase', t => {
  for (const protocol of [{ stage: 'awaiting-delivery' }, { stage: 'awaiting-delivery', bundle: { buyerCopyReadBack: true } }, { stage: 'completed' }, { stage: 'completed', bundle: { buyerCopyReadBack: false } }, {}]) {
    refused(folder(t, db => { finishAll(db); setOne(db, { status: 'settled_verified', terms: { protocol: { jobId: 'job' } }, state: { protocol } }); }), holding(1));
  }
});

test('an earlier file whose purchases are all finished says so', t => {
  refused(folder(t, finishAll), holding(0));
  refused(folder(t, db => { finishAll(db); setOne(db, { status: 'settled_verified', terms: { protocol: { jobId: 'job' } }, state: { protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true } } } }); }), holding(0));
});

test('each status counts as the purchase service sees it', t => {
  const complete = { protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true } } }, terms = { protocol: { jobId: 'job' } };
  const { dir, path } = folder(t, finishAll);
  for (const status of [...CLOSED_PURCHASE_STATUSES, 'agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'a status of its own']) {
    for (const state of [{}, complete]) {
      const db = new DatabaseSync(path);
      setOne(db, { status, terms, state });
      db.close();
      // A cancelled purchase has nothing to pay or deliver, though the service still reads its record at a start.
      const finished = status === 'cancelled' || isRecoveryTerminal({ status, terms, state });
      const before = contents(dir);
      assert.throws(() => openDatabase(path), holding(finished ? 0 : 1), `${status} ${JSON.stringify(state)}`);
      assert.deepEqual(contents(dir), before);
    }
  }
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
  refused(claimed(), holding(1));
  refused(claimed({}, { kind: 'retirement', body: { state: 'pending' } }), holding(1));
  refused(claimed({}, { kind: 'browser-stage', body: {} }), holding(1));
  // A mark without its proof and a wallet's own unverified report are no outcome.
  refused(claimed({}, { kind: 'retirement', body: { state: 'retired' } }), holding(1));
  refused(claimed({}, { kind: 'result', body: {} }), holding(1));
  refused(claimed({ protocol: { walletAnchorReceipt: { hash: 'h' } } }), holding(0));
  refused(claimed({ protocol: { agreement: { hash: 'h' } } }), holding(0));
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
    refused(folder(t, db => { finishAll(db); writeFetched(db, ...rows); }), holding(free ? 0 : 1));
  });
  await t.test('a claim without its request beside a recorded Agreement', t => refused(folder(t, db => {
    finishAll(db);
    writeFetched(db, [], withoutRow + `UPDATE operations SET state='{"protocol":{"walletAnchorClaimed":true,"agreement":{"hash":"h"}}}' WHERE id='cancelled'`);
  }), holding(1)));
});

test('open orders that are still in the write-ahead log are counted, and the log stays as it is', t => {
  const { dir, path } = folder(t, finishAll), writer = new DatabaseSync(path);
  t.after(() => writer.close());
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
  setOne(writer, { status: 'approved' });
  const saved = () => ['purchases.sqlite', 'purchases.sqlite-wal', 'wallet-journal.sqlite'].map(name => readFileSync(join(dir, name)).toString('base64'));
  const before = saved(), names = readdirSync(dir).sort();
  assert.notEqual(before[1], '');
  assert.throws(() => openDatabase(path), holding(1));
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
