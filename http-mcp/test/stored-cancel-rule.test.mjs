// The stored cancel rule on a connection that SQLite alone opens: the saved admissions, the event numbers and the signing time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../src/store/database.mjs';
import { BASES, CASES, ID, UNPROVEN, cancel, saveRecord, savePurchase, undone } from './helpers/cancel-record-cases.mjs';

const status = db => db.prepare('SELECT status FROM operations WHERE id=?').get(ID).status;

function plainConnection(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cancel-rule-')), path = join(dir, 'purchases.sqlite'), created = openDatabase(path);
  savePurchase(created);
  created.close();
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return db;
}

test('a plain connection cancels each record that proves its cancellation', async t => {
  const db = plainConnection(t);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_temp_schema').get().n, 0);
  for (const base of Object.keys(BASES)) await t.test(base, () => undone(db, () => {
    saveRecord(db, base);
    cancel(db);
    assert.equal(status(db), 'cancelled');
  }));
});

test('a plain connection refuses a cancellation whose record differs in one thing', async t => {
  const db = plainConnection(t);
  for (const [name, base, changes, trigger = 'native_payment_record'] of CASES) await t.test(name, () => undone(db, () => {
    saveRecord(db, base, changes);
    assert.throws(() => cancel(db), UNPROVEN);
    assert.equal(status(db), 'payment_handoff');
    // Drop only the rule under test. The other trigger must accept the same record.
    db.exec(`DROP TRIGGER ${trigger}`);
    cancel(db);
    assert.equal(status(db), 'cancelled');
  }));
});

test('the stored rule holds for a purchase in doubt and for one that a wallet request has signed under another profile', t => {
  const db = plainConnection(t), gap = { events: [[1, 'created'], [2, 'payment_handoff'], [4, 'payment_close_checked']] };
  undone(db, () => {
    saveRecord(db, 'closed', gap);
    db.exec("UPDATE operations SET status='payment_uncertain'");
    assert.throws(() => cancel(db), UNPROVEN);
  });
  undone(db, () => {
    saveRecord(db, 'closed', gap);
    db.exec("UPDATE operations SET terms=json_remove(terms, '$.protocol'), status='broadcast_reported'");
    assert.throws(() => cancel(db), UNPROVEN);
  });
});

test('the opening code adds no rule of its own to a connection', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cancel-rule-')), path = join(dir, 'purchases.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [path, path, ':memory:']) {
    const db = openDatabase(name);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_temp_schema').get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name='native_payment_record'").get().n, 1);
    db.close();
  }
});
