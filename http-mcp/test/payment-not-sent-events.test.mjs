// `paymentNotSent` in the answers of a purchase page: which saved events of a purchase keep it away, and that a locked or busy wallet that
// stopped before any signed step gets it as well.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');

const shown = (answer) => (Object.hasOwn(answer, 'paymentNotSent') ? answer.paymentNotSent : 'absent');

for (const code of ['locked', 'busy']) {
  test(`a payment that a ${code} wallet stopped before any signed step is answered as not sent`, async (t) => {
    const w = await declinedPaymentWorld(t), order = await w.handedOut('first');
    assert.deepEqual((await w.pay(order, { fails: { step: 'dialog', code } })).refused, ['dialog', null, code]);
    assert.deepEqual([shown(await w.report(order, code)), shown(await w.view(order))], [true, true]);
    assert.deepEqual([w.seen().confirms, w.seen().broadcasts], [[], []]);
  });
}

test('an event after the handoff that names a transaction hash keeps the member away, and one before the handoff does not', async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first'), { db } = w.h.app;
  await w.pay(order, { fails: { step: 'dialog', code: 'user_rejected' } });
  assert.equal(shown(await w.report(order, 'user_rejected')), true);
  const events = () => db.prepare('SELECT seq, type, data FROM operation_events WHERE operation_id = ? ORDER BY seq').all(order.id);
  const set = (seq, data) => db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?').run(data, order.id, seq);
  const all = events(), handoff = all.findLastIndex(({ type }) => type === 'payment_handoff'), after = all.at(-1);
  // The mark of a handout names nothing but itself, so the last other event before the handoff gets the hash.
  const before = all.slice(0, handoff).findLast(({ type }) => type !== 'payment_handout_marked');
  assert.ok(before && all.indexOf(after) > handoff, 'the wallet error came after the handoff');

  const named = ({ data }) => JSON.stringify({ ...JSON.parse(data), txHash: 'd'.repeat(64) });
  set(after.seq, named(after));
  assert.equal(w.coordinates(order).reportedTxHash, null, 'only the event names the hash');
  assert.equal(shown(await w.view(order)), 'absent');
  set(after.seq, after.data);
  assert.equal(shown(await w.view(order)), true, 'only that event kept the member away');
  set(before.seq, named(before));
  assert.equal(shown(await w.view(order)), true, 'an earlier event tells nothing of this payment');
});
