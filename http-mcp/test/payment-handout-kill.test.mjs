// A real server process ends itself with SIGKILL at each point of a payment handout. What was saved then decides alone: what the
// reader says, whether the payment can still go out, and whether a cancel frees the wallet, before and after a restart.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { FREED, HELD, assertPageHeldUnknown, handOutWithoutGrant, handoffInChild, readPage, relayRows, unresolved } = await import('./helpers/ungranted-handout.mjs');

const NONE = { grants: 0, capabilities: 0 }, ONE = { grants: 1, capabilities: 1 };
const laneOf = (w, { id }) => createSignedLaneReader({ db: w.h.app.db })({ operationId: id, kind: 'pay' });
const typesOf = (w, { id }) => w.h.app.services.ops.history(id).map(({ type }) => type).filter((type) => type.startsWith('payment_'));
const approved = (w, key) => handOutWithoutGrant(w, key, { status: 'approved' });
const handoff = (w, { id, token }) => postJson(w.h, `/portal/api/purchase/${id}/handoff`, { token });
const without = ({ status, body }) => [status, body.error, body.payload, body.relayAccess];
const REFUSED = [409, 'signed_relay_recovery_unavailable', undefined, undefined];

async function restartedCancel(w, order) {
  const answer = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: order.id });
  assert.equal(answer.isError, true, JSON.stringify(answer.content));
  return JSON.parse(answer.content[0].text).error;
}

// Where another server process ended, and what holds then.
const STOPS = [
  { stop: 'asked', text: 'after the mark and before the client saved the handout', status: 'approved', rows: NONE, events: ['payment_handout_marked'] },
  { stop: 'handed-out', text: 'after the handout and before the grant', status: 'payment_handoff', rows: NONE, events: ['payment_handout_marked', 'payment_handoff'] },
  { stop: 'answering', text: 'after the grant and before the answer', status: 'payment_handoff', rows: ONE, events: ['payment_handout_marked', 'payment_handoff'] },
];
for (const { stop, text, status, rows, events } of STOPS) {
  test(`a server process killed ${text}: the lane is unsigned, one payment at most is given out, and a restart holds the purchase`, async (t) => {
    const w = await declinedPaymentWorld(t), order = await approved(w, 'killed');
    await handoffInChild(t, w, order, { stop });
    assert.deepEqual([w.status(order), laneOf(w, order), relayRows(w, order), typesOf(w, order)], [status, 'unsigned', rows, events]);

    // Another server process on the same database goes on: it gives the payment out only when nobody did.
    const next = await handoffInChild(t, w, order);
    if (stop === 'asked') assert.deepEqual([next.status, next.body.payload, relayRows(w, order)], [200, order.payload, ONE]);
    else if (stop === 'handed-out') assert.deepEqual([without(next), relayRows(w, order)], [REFUSED, NONE]);
    else assert.deepEqual([next.status, next.body.payload, next.body.relayAccess, relayRows(w, order)], [200, null, undefined, ONE]);
    const after = { status: w.status(order), rows: relayRows(w, order), events: typesOf(w, order) };
    assert.equal(events.filter((type) => type === 'payment_handoff').length <= 1 && after.events.filter((type) => type === 'payment_handoff').length, 1);

    // After a restart the purchase is held: no payment is given out, no cancel frees the wallet, and the reader says the same.
    await w.restart();
    assert.equal(laneOf(w, order), 'unsigned');
    const held = await handoff(w, order);
    assert.equal(held.status, 409, JSON.stringify(held.body));
    assert.deepEqual([held.body.payload, held.body.relayAccess], [undefined, undefined]);
    assert.equal(await restartedCancel(w, order), 'recovery_held');
    await assert.rejects(w.prepare('after-restart'), unresolved(order));
    assert.deepEqual({ status: w.status(order), rows: relayRows(w, order), events: typesOf(w, order) }, after);
    assert.deepEqual(w.seen(), { dialogs: 0, signatures: 0, relayed: 0, confirms: [], broadcasts: [] });
  });
}

test('while the server goes on, a cancel frees the wallet of a payment whose handout another process never granted', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'cancelled');
  await handoffInChild(t, w, order, { stop: 'handed-out' });
  const read = await readPage(w, order);
  assert.equal(read.view.evidence.outcomeUnknown, undefined);
  assert.equal(read.buttons.some((text) => /pay|approve/i.test(text)), false, read.buttons.join());
  assert.deepEqual(await w.cancel(order), FREED);
  assert.deepEqual([typesOf(w, order), relayRows(w, order), laneOf(w, order)], [['payment_handout_marked', 'payment_handoff', 'payment_handout_closed', 'payment_close_checked'], NONE, 'unsigned']);
  // A close check that is not this payment's own says nothing about the lane.
  const { db } = w.h.app, [check] = w.events(order, 'payment_close_checked');
  const save = (data) => db.prepare("UPDATE operation_events SET data=? WHERE operation_id=? AND type='payment_close_checked'").run(JSON.stringify(data), order.id);
  for (const changed of [{ nonceFence: check.nonceFence + 1 }, { nonceFence: undefined }, { payloadHash: 'f'.repeat(64) }]) {
    save({ ...check, ...changed });
    assert.equal(laneOf(w, order), 'unknown', JSON.stringify(changed));
  }
  save(check);
  assert.equal(laneOf(w, order), 'unsigned');
  assert.notEqual((await w.prepare('next')).operation.id, order.id);
});

test('a mark from an earlier run does not speak for a later handout without a grant: it reads unknown and stays held', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'earlier-mark');
  await handoffInChild(t, w, order, { stop: 'asked' });
  assert.deepEqual([typesOf(w, order), laneOf(w, order)], [['payment_handout_marked'], 'unsigned']);
  const given = await handoffInChild(t, w, order, { granted: false });
  assert.deepEqual([given.status, given.body.payload], [200, order.payload]);
  assert.deepEqual([typesOf(w, order), relayRows(w, order).grants], [['payment_handout_marked', 'payment_handoff', 'payment_handout_ungranted'], 0]);
  assert.equal(laneOf(w, order), 'unknown');
  assertPageHeldUnknown(await readPage(w, order), order.id, 'payment_handoff');
  assert.deepEqual(await w.cancel(order), HELD);
  assertPageHeldUnknown(await readPage(w, order), order.id, 'payment_uncertain');
  assert.deepEqual(await w.cancel(order), HELD);
  assert.deepEqual([w.events(order, 'payment_uncertain').length, w.events(order, 'cancelled').length], [1, 0]);
  await assert.rejects(w.prepare('after-cancel'), unresolved(order));
  await w.restart();
  assert.equal(laneOf(w, order), 'unknown');
  assert.equal(await restartedCancel(w, order), 'recovery_held');
  await assert.rejects(w.prepare('after-restart'), unresolved(order));
});
