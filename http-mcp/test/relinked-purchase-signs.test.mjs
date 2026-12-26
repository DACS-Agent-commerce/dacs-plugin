// The cancel of a purchase whose wallet was linked to the same account again, while a record of a payment is saved beside a status
// from before the payment: a relay grant, the event of a handout, a wallet report, or a record that cannot be read. Each is written
// by the test, because no step of the app leaves it there. Also a saved pause, and the open mark of a handout that was not made.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { cancel, committedOrder, HELD, newLink, outside } = await import('./helpers/relinked-purchase-world.mjs');
const { createHandoutMarks } = await import('../src/wallet/payment-handout-mark.mjs');

// Saves a relay grant for `order` as no step of the app leaves it beside this status.
function saveGrant(w, order, kind, stage) {
  const at = Date.now(), signed = stage === 'signed';
  w.h.app.db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('c1'.repeat(32), order.id, w.buyer.accountId, w.buyer.wallet, kind, 'c2'.repeat(32), kind === 'pay' ? 'handoff' : 'claim',
    at + 600_000, stage, signed ? 'bind' : null, signed ? at : null);
}
const saveReport = (w, order, { hash = null, error = null }) => w.h.app.db.prepare(`INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, wallet_error, recorded_at)
  VALUES (?, 1, ?, ?, ?, ?)`).run(order.id, 'd1'.repeat(32), hash, error, new Date().toISOString());
const pause = (w, id) => w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'TEST')").run(id, new Date().toISOString());

test('after the same wallet is linked again, a purchase with a sign of a payment beside its status stays as it is', async (t) => {
  const approved = (w) => committedOrder(w, 'first', 'approved'), unfetched = (w) => w.issued('first');
  // The payment of a marked handout that got no grant: the lane reads as unsigned, so its saved coordinates are the one sign of it.
  const marked = async (w) => {
    const order = await w.handedOut('first');
    w.h.app.db.prepare("DELETE FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'").run(order.id);
    w.saveCommitment(order, 'approved');
    assert.equal(w.laneOf(order), 'unsigned');
    return order;
  };
  const signs = {
    'the saved payment of a marked handout that got no grant': [marked, () => {}],
    'a grant of its payment that no wallet request signed': [approved, (w, order) => saveGrant(w, order, 'pay', 'unsigned')],
    'a grant of its payment that a wallet request signed': [approved, (w, order) => saveGrant(w, order, 'pay', 'signed')],
    'the event of a handed-out payment': [approved, (w, order) => { w.h.app.services.ops.record(order.id, 'payment_handoff', {}); }],
    'a reported hash': [approved, (w, order) => saveReport(w, order, { hash: 'e'.repeat(64) })],
    'a reported wallet error': [approved, (w, order) => saveReport(w, order, { error: 'TEST the wallet stopped' })],
    'grants that cannot be read': [approved, (w) => w.h.app.db.exec('ALTER TABLE signed_relay_grants RENAME TO unreadable_grants')],
    'reports that cannot be read': [approved, (w) => w.h.app.db.exec('ALTER TABLE purchase_wallet_reports RENAME TO unreadable_reports')],
    'a grant of its CREATE beside a request that was not fetched': [unfetched, (w, order) => saveGrant(w, order, 'create', 'unsigned')],
    'a signed grant of its CREATE beside a request that was not fetched': [unfetched, (w, order) => saveGrant(w, order, 'create', 'signed')],
  };
  for (const [name, [arrange, change]] of Object.entries(signs)) for (const restart of [undefined, 'after']) await t.test(`${name}${restart ? ', after a restart' : ''}`, async (t) => {
    const w = await startToDeliveryWorld(t), order = await arrange(w), expected = await newLink(w, restart), status = w.status(order);
    change(w, order);
    const before = await w.saved(), quiet = outside(w);
    await assert.rejects(cancel(w, order), { code: expected });
    assert.deepEqual([await w.saved(), outside(w), w.status(order)], [before, quiet, status]);
  });

  await t.test('a saved state that cannot be read, after a restart', async (t) => {
    const w = await startToDeliveryWorld(t), order = await approved(w);
    await newLink(w, 'after');
    w.h.app.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(order.id);
    const before = await w.saved(), quiet = outside(w);
    await assert.rejects(cancel(w, order), { code: HELD });
    assert.deepEqual([await w.saved(), outside(w)], [before, quiet]);
  });

  // The restart names a link that changed before it as the cause of the hold, and that cause answers ahead of the pause.
  for (const [scope, restart, code] of [['this purchase', 'before', 'writes_suspended'], ['every purchase and of this one', 'before', 'writes_suspended'], ['this purchase', 'after', HELD]]) await t.test(`a saved pause of ${scope}, with a restart ${restart} the new link`, async (t) => {
    const w = await startToDeliveryWorld(t), order = await unfetched(w);
    await newLink(w, restart);
    pause(w, order.id);
    if (scope !== 'this purchase') pause(w, '*');
    const before = await w.saved(), quiet = outside(w);
    await assert.rejects(cancel(w, order), { code });
    assert.deepEqual([await w.saved(), outside(w)], [before, quiet]);
    w.h.app.db.exec('DELETE FROM stop_suspensions');
    assert.equal((await cancel(w, order)).cancelled, true, 'without the pause the same cancel passes');
  });

  await t.test('a saved pause of every purchase, with a restart before the new link: only the purchase\'s own pause counts', async (t) => {
    const w = await startToDeliveryWorld(t), order = await unfetched(w);
    await newLink(w, 'before');
    pause(w, '*');
    const quiet = outside(w);
    assert.equal((await cancel(w, order)).cancelled, true);
    assert.deepEqual([w.status(order), outside(w)], ['cancelled', quiet]);
    assert.deepEqual(w.h.app.db.prepare('SELECT operation_id FROM stop_suspensions').all().map((row) => row.operation_id), ['*'], 'the general row stays as it was');
  });

  // The mark says that a handout was about to ask the client. Nothing was handed out, and once it is closed nothing gets a grant.
  for (const restart of [undefined, 'after']) await t.test(`the open mark of a handout that was not made is closed before the purchase ends${restart ? ', after a restart' : ''}`, async (t) => {
    const w = await startToDeliveryWorld(t), order = await approved(w), markId = createHandoutMarks({ db: w.h.app.db, now: Date.now }).mark(order.id);
    await newLink(w, restart);
    const quiet = outside(w), { cancelled } = await cancel(w, order);
    assert.deepEqual([cancelled, w.status(order), outside(w)], [true, 'cancelled', quiet]);
    assert.deepEqual(w.history(order).slice(-3), ['payment_handout_marked', 'payment_handout_closed', 'cancelled']);
    assert.equal(createHandoutMarks({ db: w.h.app.db, now: Date.now }).grantable(order.id, markId), false);
    assert.throws(() => saveGrant(w, order, 'pay', 'unsigned'), /payment_handout_closed/);
  });
});
