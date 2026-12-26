// Room in the wallet journal through the enabled app's own `prepare`, with the installed client.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { releaseWorld, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');
const { prepareMany } = await import('./helpers/more-buyers.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { JOURNAL_FULL_CODE, JOURNAL_FULL_MESSAGE, PURCHASE_EB_BYTES, checkJournalRoom } = await import('../src/wallet/relay-journal-room.mjs');

const HOUR = 3_600_000, MANY = 480;

/** The enabled app with one linked buyer. `others(count, options)` saves open purchases of another account. */
async function world(t) {
  const w = await releaseWorld(t), buyer = await w.linkBuyer(), { db } = w.h.app, count = sql => db.prepare(sql).get().n;
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-relay', 'wallet', 'acct-relay', ?)").run(new Date().toISOString());
  const store = { db, clock: { now: () => Date.now() }, wallet: createEphemeralWallet() };
  return { w, buyer, db, others: (number, options) => prepareMany(store, number, options), prepare: key => w.h.app.services.purchases.prepare(w.prepareArgs(buyer, key)),
    left: () => [count("SELECT count(*) AS n FROM operations WHERE account_id<>'acct-relay'"), count('SELECT count(*) AS n FROM operation_events'), w.counters.sellerRequests] };
}

test('a new purchase is refused while the open ones need the whole journal, and starts once their time ended', async t => {
  const { db, others, prepare, left } = await world(t);
  others(MANY, { expiresAt: Date.now() + HOUR });
  const before = left();
  await assert.rejects(prepare('full'), { code: JOURNAL_FULL_CODE, message: JOURNAL_FULL_MESSAGE });
  assert.deepEqual(left(), before, 'nothing is saved and no seller is asked');
  db.prepare("UPDATE operations SET expires_at=? WHERE account_id='acct-relay'").run(new Date(Date.now() - 1).toISOString());
  assert.equal((await prepare('room')).operation.status, 'agreement_pending');
});

test('the end of the own purchase that ran out is saved first, so its room counts for the new one', async t => {
  const { w, buyer, others, prepare } = await world(t), ended = await strandedAgreement(w, buyer, { expiresAt: Date.now() - 1 });
  const { db, services: { clientJournal } } = w.h.app, { usage } = checkJournalRoom({ journal: clientJournal, db });
  // Room for the signed purchases of others and one more. The one that ran out is signed too, so it counts until its end is saved.
  others(Math.floor(usage.history.freeBytes / PURCHASE_EB_BYTES) - 1, { protocol: { signatures: { agreement: 'x' } } });
  assert.deepEqual([w.stored(buyer, ended).status, checkJournalRoom({ journal: clientJournal, db }).ok], ['agreement_pending', false]);
  const { operation, walletRelease } = await prepare('after the own end');
  assert.deepEqual([operation.status, walletRelease], ['agreement_pending', { state: 'free', purchaseId: ended.operationId }]);
  assert.equal(w.stored(buyer, ended).status, 'expired');
  // The new purchase took the last room.
  await assert.rejects(prepare('no room'), { code: JOURNAL_FULL_CODE });
});

test('the time of the open purchases is asked of the clock of the app', async t => {
  const { w, others, prepare } = await world(t);
  others(MANY, { expiresAt: Date.now() + HOUR });
  await assert.rejects(prepare('within their time'), { code: JOURNAL_FULL_CODE });
  w.clock.at = Date.now() + HOUR + 1_000;
  assert.equal((await prepare('after their time')).operation.status, 'agreement_pending');
});
