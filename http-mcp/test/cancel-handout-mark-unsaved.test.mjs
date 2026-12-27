// A cancel closes the open mark of a payment handout before it asks the client. When the mark cannot be closed the cancel stops
// there: the error reaches the caller, the client is not asked and nothing is saved.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createHandoutMarks } = await import('../src/wallet/payment-handout-mark.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { cancel, committedOrder, newLink, outside } = await import('./helpers/relinked-purchase-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

// Each lets `work` run while the store cannot do one step of the close.
const FAULTS = {
  'the closing event cannot be saved': async (db, work) => {
    db.exec("CREATE TEMP TRIGGER unclosed BEFORE INSERT ON main.operation_events WHEN NEW.type = 'payment_handout_closed' BEGIN SELECT RAISE(ABORT, 'TEST database or disk is full'); END");
    try { await work(/TEST database or disk is full/); } finally { db.exec('DROP TRIGGER unclosed'); }
  },
  'the saved marks cannot be read': async (db, work, code = 'recovery_held') => {
    // Only the mark's own data is not JSON, so nothing but the reader of the marks fails.
    const mark = db.prepare("SELECT rowid AS id, data FROM operation_events WHERE type = 'payment_handout_marked'").get(), set = db.prepare('UPDATE operation_events SET data = ? WHERE rowid = ?');
    set.run('{', mark.id);
    try { await work({ code }); } finally { set.run(mark.data, mark.id); }
  },
};
const markOf = (w, order) => createHandoutMarks({ db: w.h.app.db, now: Date.now }).mark(order.id);

test('a cancel stops when it cannot close the open mark of a payment handout, and passes once it can', async (t) => {
  const w = await startToDeliveryWorld(t), order = await committedOrder(w, 'first', 'approved');
  markOf(w, order);
  const stops = async (says) => {
    const before = await w.saved(), quiet = outside(w);
    await assert.rejects(cancel(w, order), says);
    assert.deepEqual([await w.saved(), outside(w), w.status(order)], [before, quiet, 'approved']);
  };
  for (const [name, fault] of Object.entries(FAULTS)) await t.test(name, () => fault(w.h.app.db, stops));
  await t.test('asked from the chat, the answer is an error without the text of the database', () => FAULTS['the closing event cannot be saved'](w.h.app.db, async () => {
    const { isError, content } = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: order.id });
    assert.equal(isError, true, JSON.stringify(content));
    assert.doesNotMatch(JSON.stringify(content), /disk is full/);
    assert.equal(w.status(order), 'approved');
  }));
  await newLink(w);
  for (const [name, fault] of Object.entries(FAULTS)) await t.test(`${name}, after the same wallet is linked again`, () => fault(w.h.app.db, stops, 'recovery_generation_changed'));

  assert.equal((await cancel(w, order)).cancelled, true);
  assert.deepEqual(w.history(order).slice(-3), ['payment_handout_marked', 'payment_handout_closed', 'cancelled']);
});

test('a payment that is handed out and waits for its grant keeps its status when its mark cannot be closed', async (t) => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first'), { db } = w.h.app;
  markOf(w, order);
  w.handOut(order);
  db.prepare("DELETE FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'").run(order.id);
  await FAULTS['the closing event cannot be saved'](db, async (says) => {
    const before = await w.saved(), quiet = outside(w);
    await assert.rejects(cancel(w, order), says);
    assert.deepEqual([await w.saved(), outside(w), w.status(order)], [before, quiet, 'payment_handoff']);
  });
});
