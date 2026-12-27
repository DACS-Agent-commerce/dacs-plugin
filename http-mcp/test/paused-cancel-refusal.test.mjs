// What the chat's cancel says of a purchase that is held after a restart and paused, beside what the page of that purchase shows
// and does in the same state, and a pause that is saved while the cancel waits. Over the enabled app and the installed client.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import { separateConnections } from './fixtures/purchase-record.mjs';
import assert from 'node:assert/strict';

separateConnections();

const { createRestartCancel } = await import('../src/sdk/restart-readback.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { fetchedPurchase } = await import('./helpers/spent-request.mjs');
const { tool } = await import('./helpers/flows.mjs');
const { openPurchase, releaseWorld, strandedAgreement, wireCounts } = await import('./helpers/stranded-agreement.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

const pausedFor = (fetched) => `this purchase is paused, so it was not cancelled; ${fetched ? 'A wallet fetched the Agreement request.' : 'No wallet fetched the Agreement request.'} No payment was handed out. The purchase page shows where it stands, and No there ends it only while that button is shown and no wallet has fetched the Agreement request`;
const pause = (db, id) => db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(id, new Date().toISOString());
const statusOf = (db, id) => db.prepare('SELECT status FROM operations WHERE id = ?').get(id).status;
const expire = (db, id) => db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1).toISOString(), id);

const recordAgreement = (db, id) => db.prepare("UPDATE operations SET status = 'awaiting_approval', state = json_set(state, '$.protocol.agreement', json(?)) WHERE id = ?")
  .run(JSON.stringify({ hash: 'a'.repeat(64) }), id);
// [the state, its purchase, what changes it after the restart, whether its page shows No, whether a No ends it (null: none is sent), whether a wallet fetched the request]
const STATES = [
  ['its request is not made yet', (w, buyer) => openPurchase(w, buyer, { planned: false }), null, true, true, false],
  ['its request waits for the wallet', (w, buyer) => strandedAgreement(w, buyer, { read: null }), null, true, true, false],
  ['its time to approve is over', (w, buyer) => openPurchase(w, buyer, { planned: false }), expire, true, true, false],
  ['a wallet fetched its request', fetchedPurchase, null, false, false, true],
  ['its Agreement is recorded and it is not paid', fetchedPurchase, recordAgreement, false, null, true],
];

test('the refusal to cancel a paused purchase says what its page can do: No ends it only while that button is shown and no wallet has fetched the request', async (t) => {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } }), purchases = [];
  for (const [, seed] of STATES) purchases.push({ buyer: await w.linkBuyer(), seed });
  for (const purchase of purchases) purchase.id = (await purchase.seed(w, purchase.buyer)).operationId;
  await w.restart();
  const { db, services } = w.h.app;
  for (const [index, [state, , change, shown, ends, fetched]] of STATES.entries()) await t.test(state, async () => {
    const { buyer, id } = purchases[index], token = services.ops.handoffTokenFor(id), page = (action, body) => postJson(w.h, `/portal/api/purchase/${id}/${action}`, { token, ...body });
    change?.(db, id);
    pause(db, id);
    const before = databaseRows(db), { error, message } = await tool(w.h, buyer.user, 'cancel_wallet_handoff', { operationId: id });
    assert.deepEqual([error, message.includes(JSON.stringify(pausedFor(fetched)))], ['writes_suspended', true], message);
    assert.equal(databaseRows(db), before, 'the cancel wrote nothing');

    const wires = wireCounts(w), releases = [...w.asked], journal = change === expire ? await w.journal() : null;
    const view = await page('view');
    if (change === expire) assert.deepEqual([view.body.status, view.body.writesSuspended, view.body.evidence.protocol.stage], ['expired', true, 'identity']);
    assert.deepEqual([view.status, view.body.canDecline === true], [200, shown], JSON.stringify(view.body));
    if (ends === null) return;
    const no = await page('decline', { page: view.body.evidence.protocol.stage === 'identity' ? 'start' : 'agreement' });
    assert.deepEqual([no.status, no.body.ended.state, statusOf(db, id)], ends ? [200, 'ended', 'cancelled'] : [200, 'already-started', 'agreement_pending']);
    if (change === expire) {
      assert.deepEqual([no.body.status, no.body.writesSuspended, no.body.walletRelease], ['cancelled', false, undefined]);
      assert.match(no.body.ended.text, /No transaction was signed and nothing was paid/);
      assert.equal(w.stored(buyer, { operationId: id }).state.protocol.signatures, undefined);
      assert.deepEqual(w.asked, releases);
      assert.deepEqual(await w.journal(), journal, 'no wallet plan to release');
    }
    assert.deepEqual(wireCounts(w), wires);
  });
});

test('a pause that is saved while the cancel waits refuses the cancel', async (t) => {
  const w = await admittedSessionWorld(t, { settings: { purchaseLimits: { maxUnpaidPerAccount: 999, maxUnpaidPerWallet: 999, maxStartsPerHour: 999 } } }), buyer = await w.linkBuyer(), ids = [];
  for (const key of ['one', 'two', 'three']) ids.push((await w.openSession(buyer, { idempotencyKey: `TEST-order-${key}` })).prepared.id);
  await w.restart();
  const { db, services: { ops, accounts, clientJournal, switchOn: { currentBindingDigest, readRestartProof } } } = w.h.app, { accountId, wallet } = buyer;
  const cancel = (operationId, held, journal) => createRestartCancel({ db, ops, accounts, held, starts: null, journalOf: () => ({ entries: () => clientJournal.entries(),
    withWalletLock: (...args) => clientJournal.withWalletLock(...args), ...journal }), currentBindingDigest, readRestartProof, stopped: () => false, now: Date.now })({ accountId, operationId, wallet });
  const WAITS = {
    'for the lock of the purchase': (id) => ({ withWalletLock: (...args) => { pause(db, id); return clientJournal.withWalletLock(...args); } }),
    'for the entries of the wallet journal': (id) => ({ entries: async () => { const entries = await clientJournal.entries(); pause(db, id); return entries; } }),
  };
  for (const [index, [wait, journalOf]] of Object.entries(WAITS).entries()) await t.test(wait, async () => {
    const id = ids[index], held = new Map([[id, 'recovery_readback_only']]);
    await assert.rejects(cancel(id, held, journalOf(id)), { code: 'writes_suspended', message: pausedFor(false) });
    assert.deepEqual([statusOf(db, id), held.has(id)], ['agreement_pending', true]);
  });
  const id = ids.at(-1), held = new Map([[id, 'recovery_readback_only']]);
  assert.equal((await cancel(id, held)).cancelled, true, 'the same purchase without a pause is cancelled');
  assert.deepEqual([statusOf(db, id), held.has(id)], ['cancelled', false]);
});
