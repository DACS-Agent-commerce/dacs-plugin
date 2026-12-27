import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {test} from 'node:test';
import {openSavedPurchases} from '../../src/purchase-store.mjs';
import {refusal, storeWorld} from './store-fixture.mjs';

for (const kind of ['empty', 'foreign']) {
  test(`opening a named store preserves the bytes of the ${kind} file`, async t => {
    const w = await storeWorld(t);
    (await w.open()).close();
    writeFileSync(w.file, '');
    if (kind === 'foreign') w.sql(db => db.exec("CREATE TABLE stdio_store_identity (identity TEXT); INSERT INTO stdio_store_identity VALUES ('other')"));
    const bytes = () => [readFileSync(w.file), w.journalBytes()], before = bytes();
    await assert.rejects(w.open(), refusal('purchase_store_missing_reconciliation_required'));
    assert.deepEqual(bytes(), before);
  });
}

test('opening a busy store reports contention and keeps the same identity on retry', async t => {
  const w = await storeWorld(t), first = await w.open(), before = w.journalBytes();
  first.db.exec('BEGIN IMMEDIATE');
  try {
    await assert.rejects(w.open(), refusal('purchase_store_busy'));
    assert.deepEqual(w.journalBytes(), before);
  } finally { first.db.exec('ROLLBACK'); }
  assert.equal((await w.open()).identity, first.identity);
});

test('the status reader reports a busy purchase store and reads it after the lock ends', async t => {
  const w = await storeWorld(t), first = await w.open(), before = w.journalBytes();
  const read = () => openSavedPurchases({journal: w.journal, keystoreRealPath: w.keystorePath});
  first.db.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
  try {
    await assert.rejects(read(), refusal('purchase_store_busy'));
    assert.deepEqual(w.journalBytes(), before);
  } finally { first.db.exec('ROLLBACK'); }
  const saved = await read();
  try { assert.equal(saved.operation('account', 'purchase'), null); }
  finally { saved.close(); }
});
