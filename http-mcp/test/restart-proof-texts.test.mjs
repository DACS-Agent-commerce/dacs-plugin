// What the texts of a held or paused purchase say about its Agreement request and its payment: "no" only when the records that decide
// a release of the wallet say so, and "not known" for every record that is missing, damaged or in doubt.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import { separateConnections } from './fixtures/purchase-record.mjs';
import assert from 'node:assert/strict';

separateConnections();

const { releaseWorld, strandedAgreement, openPurchase } = await import('./helpers/stranded-agreement.mjs');
const { tool } = await import('./helpers/flows.mjs');

const NOT_FETCHED = 'No wallet fetched the Agreement request.', FETCH_UNKNOWN = 'It is not known whether a wallet fetched the Agreement request.';
const NOT_PAID = 'No payment was handed out.', PAYMENT_UNKNOWN = 'It is not known whether a payment was handed out.';

let grants = 0;
const saveGrant = (db, { accountId, wallet }, id, stage) => {
  const at = Date.now(), signed = stage === 'signed';
  const key = String(grants += 1).padStart(64, 'c');
  db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at)
    VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', ?, ?, ?, ?)`).run(key, id, accountId, wallet, 'c2'.repeat(32), at + 600_000, stage, signed ? 'bind' : null, signed ? at : null);
  if (signed) db.prepare("INSERT INTO signed_relay_auth VALUES (?,?,?,'bind',?)").run(key, key, key, at);
};

// [the state, its purchase, what changes its records, the sentences about the request and the payment]
const STATES = [
  ['only prepared', (w, buyer) => openPurchase(w, buyer, { planned: false }), null, NOT_FETCHED, NOT_PAID],
  ['its request waits for the wallet', (w, buyer) => strandedAgreement(w, buyer, { read: null }), null, NOT_FETCHED, NOT_PAID],
  ['a saved state without its protocol', (w, buyer) => openPurchase(w, buyer, { planned: false }),
    ({ db, id }) => db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol') WHERE id = ?").run(id), FETCH_UNKNOWN, NOT_PAID],
  ['a mark for a request that is not saved', (w, buyer) => openPurchase(w, buyer, { planned: false }),
    ({ db, id }) => db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.walletAnchorClaimed', json('true')) WHERE id = ?").run(id), FETCH_UNKNOWN, NOT_PAID],
  ['a saved request that does not match its hash', (w, buyer) => strandedAgreement(w, buyer, { read: null }),
    ({ db, id }) => db.prepare('UPDATE agreement_create_deliveries SET request_hash = ? WHERE operation_id = ?').run('f'.repeat(64), id), FETCH_UNKNOWN, NOT_PAID],
  ['a payment handout in its history without the payment', (w, buyer) => openPurchase(w, buyer, { planned: false }),
    ({ db, id }) => db.prepare("INSERT INTO operation_events (operation_id, seq, at, type, data) SELECT ?, MAX(seq) + 1, ?, 'payment_handoff', '{}' FROM operation_events WHERE operation_id = ?").run(id, new Date().toISOString(), id), FETCH_UNKNOWN, PAYMENT_UNKNOWN],
  ['an unsigned grant of its payment', (w, buyer) => openPurchase(w, buyer, { planned: false }), ({ db, buyer, id }) => saveGrant(db, buyer, id, 'unsigned'), FETCH_UNKNOWN, PAYMENT_UNKNOWN],
  ['a signed grant of its payment', (w, buyer) => openPurchase(w, buyer, { planned: false }), ({ db, buyer, id }) => saveGrant(db, buyer, id, 'signed'), FETCH_UNKNOWN, PAYMENT_UNKNOWN],
];

test('the texts say "no" only when the records that decide a release say so', async (t) => {
  const w = await releaseWorld(t), purchases = [];
  for (const [, seed] of STATES) {
    const buyer = await w.linkBuyer();
    purchases.push({ buyer, id: (await seed(w, buyer)).operationId });
  }
  await w.restart();
  // The store refuses to change a saved request, so its rules are lifted for the damaged one. No later start opens this file.
  const { db } = w.h.app;
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'agreement_create_deliveries'").all()) db.exec(`DROP TRIGGER ${name}`);
  for (const [index, [state, , change, request, payment]] of STATES.entries()) await t.test(state, () => {
    const { buyer, id } = purchases[index], { services } = w.h.app;
    change?.({ db: w.h.app.db, buyer, id });
    const handoff = { operationId: id, token: services.ops.handoffTokenFor(id), address: buyer.wallet };
    return assert.rejects(services.purchases.prepareHandoff(handoff), (error) => {
      assert.equal(error.code, 'recovery_held', error.message);
      const unknown = request === FETCH_UNKNOWN || payment === PAYMENT_UNKNOWN ? ' It is not known whether anything was signed or sent.' : '';
      assert.equal(error.message, `This purchase is on hold after a restart. ${request} ${payment}${unknown} Do not start or pay it a second time.`);
      return true;
    });
  });

  await t.test('the refused cancel of a paused purchase says the same', async () => {
    const [{ buyer, id }] = purchases;
    w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(id, new Date().toISOString());
    const told = async () => (await tool(w.h, buyer.user, 'cancel_wallet_handoff', { operationId: id })).message;
    assert.ok((await told()).includes(`${NOT_FETCHED} ${NOT_PAID}`));
    saveGrant(w.h.app.db, buyer, id, 'unsigned');
    assert.ok((await told()).includes(`${FETCH_UNKNOWN} ${PAYMENT_UNKNOWN} It is not known whether anything was signed or sent.`));
  });
});
