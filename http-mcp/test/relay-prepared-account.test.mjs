import test from 'node:test';
import assert from 'node:assert/strict';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';
import { prepareMany } from './helpers/more-buyers.mjs';
import { checkJournalRoom, PURCHASE_EB_BYTES } from '../src/wallet/relay-journal-room.mjs';

const refusal = { code: 'prepared_purchase_limit', message: 'You already have 8 prepared purchases awaiting an Agreement. Cancel one or wait until it expires.' };

test('each account can keep eight preparations until their Agreement begins, they close or their time ends', async t => {
  const purchaseLimits = { maxUnpaidPerAccount: 20, maxUnpaidPerWallet: 20, maxStartsPerHour: 20 };
  const w = await admittedSessionWorld(t, { settings: { purchaseLimits } });
  const a = await w.linkBuyer(), b = await w.linkBuyer();
  const { db, services: { purchases } } = w.h.app;
  const prepare = (key, buyer = a) => purchases.prepare(w.prepareArgs(buyer, key));
  const ids = [];
  for (let i = 0; i < 7; i += 1) ids.push((await prepare('order-' + i)).operation.id);
  const last = await Promise.allSettled([prepare('left'), prepare('right')]);
  assert.equal(last.filter(r => r.status === 'fulfilled').length, 1);
  const { code, message } = last.find(r => r.status === 'rejected').reason;
  assert.deepEqual({ code, message }, refusal);
  const count = () => db.prepare("SELECT count(*) AS n FROM operations WHERE account_id=? AND kind='purchase'").get(a.accountId).n;
  assert.equal(count(), 8);
  assert.equal((await prepare('order-0')).operation.id, ids[0]);
  assert.equal((await prepare('other', b)).created, true);
  await assert.rejects(prepare('full'), refusal);
  assert.equal(count(), 8);
  db.prepare("UPDATE operations SET state=json_set(state, '$.protocol.signatures', json('{}')) WHERE id=?").run(ids[0]);
  assert.equal((await prepare('begun')).created, true);
  await assert.rejects(prepare('full-again'), refusal);
  db.prepare("UPDATE operations SET status='cancelled' WHERE id=?").run(ids[1]);
  assert.equal((await prepare('closed')).created, true);
  db.prepare("UPDATE operations SET expires_at=? WHERE id=?").run(new Date(0).toISOString(), ids[2]);
  assert.equal((await prepare('expired')).created, true);
});

test('open preparations across accounts leave room for both steps of a begun purchase', async t => {
  const w = await admittedSessionWorld(t), buyer = await w.linkBuyer();
  const { db, services: { purchases, clientJournal: journal } } = w.h.app;
  const { operation } = await purchases.prepare(w.prepareArgs(buyer));
  db.prepare("UPDATE operations SET state=json_set(state, '$.protocol.signatures', json('{}')) WHERE id=?").run(operation.id);
  const number = Math.floor(checkJournalRoom({ journal, db }).usage.history.freeBytes / PURCHASE_EB_BYTES);
  const save = db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)");
  const account = id => save.run(id, id, new Date().toISOString());
  account('acct-relay');
  prepareMany({ db, wallet: buyer.user.wallet, clock: { now: Date.now } }, number);
  const assign = db.prepare('UPDATE operations SET account_id=? WHERE id=?');
  for (let i = 0; i < number; i += 1) {
    const id = 'other-' + Math.floor(i / 8);
    if (i % 8 === 0) account(id);
    assign.run(id, 'prepared-' + i);
  }
  await assert.rejects(purchases.prepare(w.prepareArgs(buyer, 'extra')), { code: 'journal_capacity' });
  for (const phase of ['create', 'pay']) {
    assert.equal(checkJournalRoom({ journal, db, operationId: operation.id, accountId: buyer.accountId, phase }).ok, true);
  }
});
