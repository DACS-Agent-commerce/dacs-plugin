import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { movableNode, OTHER_ORIGIN } = await import('./helpers/node-change-world.mjs');
const { closeInput, recordOf } = await import('./helpers/payment-close-world.mjs');
const { HASH, recoveredPayment } = await import('./helpers/recovered-payment-world.mjs');
const { signedNode } = await import('./helpers/signed-relay-world.mjs');
const { recoveryRow } = await import('./helpers/switch-on-world.mjs');
const { FREED, unresolved } = await import('./helpers/ungranted-handout.mjs');

const CHANGED = 'recovery_binding_changed';
const HELD = { code: 'recovery_held', details: { cause: CHANGED } };
const GUIDANCE = /earlier settings.*node (?:on|of) the same chain/i;

test('after a node address change a bound unsigned payment ends once through chat and the next purchase starts', async (t) => {
  const settings = {};
  let node = signedNode();
  const moved = movableNode({ fetch: (...args) => node.fetch(...args) });
  const w = await declinedPaymentWorld(t, { settings, appOptions: { fetchImpl: moved.fetchImpl },
    link(world) { node = world.node; return world.linkBuyer(); } });
  const order = await w.handedOut('before-move'), { id } = order, { h, buyer } = w;
  assert.equal((await order.steps.bind()).status, 200);
  const saved = recoveryRow(h, id);
  moved.move();
  settings.chain = moved.configure(h.config).chain;
  await w.restart();
  assert.ok(moved.origins.includes(OTHER_ORIGIN));
  assert.deepEqual(recoveryRow(h, id), saved);
  const { purchases } = h.app.services;
  await assert.rejects(purchases.prepareHandoff({ accountId: buyer.accountId, operationId: id, address: buyer.user.wallet.address }), HELD);
  assert.equal((await order.steps.bind()).status, 403);
  await assert.rejects(w.prepare('while-held'), unresolved(order));

  const before = w.seen();
  assert.deepEqual(await w.cancel(order), FREED);
  assert.deepEqual(await w.cancel(order), FREED);
  assert.deepEqual(w.seen(), before);
  assert.equal(w.events(order, 'payment_close_checked').length, 1);
  assert.equal(w.events(order, 'cancelled').length, 1);
  assert.equal(recoveryRow(h, id).state, 'terminal');
  assert.equal(h.app.db.prepare("SELECT expires_at FROM signed_relay_grants WHERE operation_id=? AND kind='pay'").get(id).expires_at, 0);
  assert.equal((await order.steps.bind()).status, 403);
  assert.notEqual((await w.prepare('after-move')).operation.id, id);
});

// Give the restart reader and the cancel the same holds and store, as at startup.
async function changedNode(t, p, serverChain) {
  const copy = p.open(), { db } = copy, { id } = p;
  const { network, chainIdentity } = await closeInput(db, id), pins = { network, chainIdentity: serverChain ?? chainIdentity };
  const held = new Map([[id, CHANGED]]), node = { answer: pins };
  copy.state.binding = HASH;
  const parts = { chain: { network, pinnedIdentity: pins.chainIdentity },
    openSource: async () => ({ pins, observeBinding: async () => node.answer, close() {} }) };
  const check = createRestartCheck({ parts, db, held, now: Date.now, paused: () => false, stopped: () => false });
  t.after(() => check.close());
  const cancel = (inputs) => p.cancel(copy, { held, ...inputs });
  async function refused(message, inputs) {
    const before = recordOf(db);
    await assert.rejects(cancel(inputs), { ...HELD, message });
    assert.equal(held.get(id), CHANGED);
    assert.equal(recordOf(db), before);
  }
  return { copy, pins, node, cancel, refused };
}

test('a change of address keeps the payment checks under both journal locks', async (t) => {
  const p = await recoveredPayment(t);

  await t.test('the node must prove the saved chain on each cancel and again after the journal read', async (t) => {
    const { copy, pins, node, cancel, refused } = await changedNode(t, p);
    const other = { ...pins, chainIdentity: HASH };
    node.answer = other;
    await refused(GUIDANCE);
    const another = await changedNode(t, p, HASH);
    await another.refused(GUIDANCE);
    node.answer = undefined;
    await refused(GUIDANCE);
    node.answer = pins;
    await refused(GUIDANCE, { entries() { node.answer = other; return []; } });
    assert.equal(node.answer, other);
    node.answer = pins;
    const input = await closeInput(copy.db, p.id);
    assert.throws(() => copy.closePayment(input), { code: 'payment_close_refused' });
    const locks = [];
    assert.equal((await cancel({ locks })).cancelled, true);
    assert.deepEqual(locks, [`plugin/agreement/${p.id}`, p.laneKey]);
  });

  await t.test('the saved terms and their digest must agree at the final read after a node change', async (t) => {
    const { copy, cancel } = await changedNode(t, p);
    const before = copy.grant(p.id);
    await assert.rejects(cancel({ entries() {
      copy.run('UPDATE operations SET terms_hash=? WHERE id=?', HASH, p.id);
      return [];
    } }), { ...HELD, message: GUIDANCE });
    assert.deepEqual(copy.grant(p.id), before);
    assert.equal(copy.status(p.id), 'payment_handoff');
  });

  await t.test('a signed journal record or a payment lease keeps a payment held on the same chain at a new address', async (t) => {
    const { copy, refused } = await changedNode(t, p);
    await refused(/holds a signed transaction/, { entries: [[p.laneKey, p.native('observed')]] });
    copy.run("UPDATE signed_relay_grants SET lease_hash=? WHERE operation_id=? AND kind='pay'", HASH, p.id);
    await refused(/never released for signing/);
  });
});
