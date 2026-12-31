import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const command = fileURLToPath(new URL('../bin/dacs-check-v4-orders.mjs', import.meta.url));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/purchase-store.json', import.meta.url), 'utf8'));

function store(t, edit) {
  const dir = mkdtempSync(join(tmpdir(), 'check-orders-')), path = join(dir, 'private #1?.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = inflateSync(Buffer.from(fixture.deflate.join(''), 'base64'));
  // Keep the original WAL-mode file for the direct check. Build editable fixtures in
  // SQLite's single-file format (read and write versions 1) with journaling off.
  if (edit) bytes.fill(1, 18, 20);
  writeFileSync(path, bytes, { mode: 0o600 });
  if (edit) {
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA journal_mode = OFF');
      assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '4');
      edit(db);
    } finally { db.close(); }
  }
  return path;
}

function check(path, code, output, unreadable = false) {
  const dir = dirname(path);
  const files = () => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))]);
  const before = files();
  let result;
  if (unreadable) chmodSync(path, 0);
  try { result = spawnSync(process.execPath, ['--no-warnings', command, path], { encoding: 'utf8' }); }
  finally { if (unreadable) chmodSync(path, 0o600); }
  assert.deepEqual(files(), before);
  assert.equal(result.status, code, result.stderr);
  assert.equal(result.stdout, code === 1 ? '' : output);
  if (code === 1) assert.match(result.stderr, output);
  else assert.equal(result.stderr, '');
}

test('the original v4 file reports only open purchases by status without creating any side files', t => {
  check(store(t), 2, 'Open orders: 2\nagreement_pending: 1\napproved: 1\n');
});

test('only final orders, including a paid one with buyer copy readback, give exit zero', t => {
  check(store(t, db => {
    db.exec(`UPDATE operations SET status='expired';
      UPDATE operations SET status='settled_verified', terms='{"protocol":{}}',
        state='{"protocol":{"stage":"completed","bundle":{"buyerCopyReadBack":true}}}'
        WHERE id=(SELECT min(id) FROM operations)`);
  }), 0, 'Open orders: 0\n');
});

test('a retired wallet request closes a cancelled order only with the full proof', async t => {
  const { canonicalize } = await import('@kynesyslabs/dacs');
  const { agreementRequestHash, DEVNET_AGREEMENT_KIND } = await import('@kynesyslabs/dacs-client');
  const proof = {
    nonce: { planned: 7, transaction: { hash: 'b1'.repeat(32), blockNumber: 11 } },
    absence: { storageAddress: 'address', blockNumber: 12 },
  };
  const retired = proofs => store(t, db => {
    const at = '2026-11-21T12:00:00.000Z';
    const { wallet } = db.prepare("SELECT json_extract(terms,'$.buyer.wallet') AS wallet FROM operations WHERE id='cancelled'").get();
    const request = { kind: DEVNET_AGREEMENT_KIND, jobId: 'job', network: 'testnet', owner: 'did:demos:agent:' + wallet.slice(2),
      transaction: { content: { nonce: 7, to: 'address' } } };
    const hash = agreementRequestHash(request);
    db.exec(`UPDATE operations SET status='expired' WHERE id<>'cancelled';
      UPDATE operations SET job_id='job',terms=json_set(terms,'$.network','testnet'),
        state='{"protocol":{"walletAnchorClaimed":true}}' WHERE id='cancelled';
      DELETE FROM operation_events WHERE operation_id='cancelled'`);
    db.prepare(`INSERT INTO operation_events (operation_id,seq,at,type,data) VALUES
      ('cancelled',1,?,'created','{}'), ('cancelled',2,?,'protocol_wallet_anchor_intent','{}'),
      ('cancelled',3,?,'protocol_wallet_anchor_claimed',?)`).run(at, at, at, JSON.stringify({ requestHash: hash }));
    db.prepare(`INSERT INTO agreement_create_deliveries (delivery_id,operation_id,account_id,wallet,terms_hash,kind,request_bytes,
      request_hash,fee_ceiling_os,state,start_record_id,claim_expires_at,journal_capability_hash,created_at,claimed_at)
      SELECT 'delivery',id,account_id,?,terms_hash,?,?,?,'1','claimed','start','5',?,?,? FROM operations WHERE id='cancelled'`)
      .run(wallet, request.kind, Buffer.from(canonicalize(request)), hash, 'c'.repeat(64), at, at);
    db.prepare("INSERT INTO agreement_create_events VALUES ('delivery',1,'retirement',?,?)")
      .run(JSON.stringify({ state: 'retired', hash: null, proofs }), at);
  });
  check(retired(proof), 0, 'Open orders: 0\n');
  check(retired(null), 2, 'Open orders: 1\ncancelled: 1\n');
});

test('counts repeated states, an unfinished delivery and an expiry with an outstanding claim', t => {
  check(store(t, db => {
    db.exec(`UPDATE operations SET status='approved' WHERE status='agreement_pending';
      UPDATE operations SET status='settled_verified', terms='{"protocol":{}}',
        state='{"protocol":{"stage":"awaiting-delivery"}}' WHERE status='cancelled';
      UPDATE operations SET state='{"protocol":{"walletAnchorClaimed":true}}' WHERE status='expired'`);
  }), 2, 'Open orders: 4\napproved: 2\nexpired: 1\nsettled_verified: 1\n');
});

test('unrecognized statuses stay open without exposing their text or any other fields', t => {
  check(store(t, db => {
    db.prepare("UPDATE operations SET status=? WHERE status='approved'").run('private name\nhttps://example.invalid/?token=private');
    db.exec("UPDATE operations SET status='future_state' WHERE status='agreement_pending'");
  }), 2, 'Open orders: 2\nunknown: 2\n');
});

test('missing, unreadable, damaged and incomplete files give no count or private details', t => {
  const path = store(t);
  const error = /^Cannot read the store\. Check the file, permissions and database integrity\.\n$/;
  check(path + '.missing', 1, error);
  check(path, 1, error, true);
  writeFileSync(path, readFileSync(path).subarray(0, 5000));
  check(path, 1, error);
  check(store(t, db => db.exec("UPDATE operations SET terms='{' WHERE status='expired'")), 1, error);
  check(store(t, db => db.exec('PRAGMA foreign_keys = OFF; DROP TABLE operations')), 1, error);
});

test('version 5 and noncanonical version text cannot give an all-clear', t => {
  for (const version of ['5', '4.0', 'private version']) {
    check(store(t, db => {
      db.exec("UPDATE operations SET status='expired'");
      db.prepare("UPDATE meta SET value=? WHERE key='schema_version'").run(version);
    }), 1, /^Expected a version 4 store\.\n$/);
  }
});

test('pending SQLite files prevent a stale zero and are left alone', t => {
  const path = store(t, db => db.exec("UPDATE operations SET status='expired'"));
  for (const suffix of ['-wal', '-journal', '-shm']) {
    writeFileSync(path + suffix, 'pending data');
    check(path, 1, /^Store changed or has pending SQLite files\./);
    rmSync(path + suffix);
  }
});
