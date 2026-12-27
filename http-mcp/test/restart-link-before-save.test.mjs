// A click that resumes a held purchase is bound to the wallet link that it came under: every path that saves asks for the link again
// after its last wait. The new link comes at each turn of the event loop in which the check can still wait.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';

const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { isPaused, keepRelayCopy, movableNode, recheckClick } = await import('./helpers/node-change-world.mjs');
const { paidPurchase, paymentNode, until } = await import('./helpers/paid-readback-world.mjs');

const READBACK = 'recovery_readback_only', CHANGED = 'recovery_binding_changed';

// The check over the app's own parts. `linked` says whether the wallet still has the link of the click, and `saves` lists each saved
// step of the purchase with the link at that moment.
function checkOver(t, p, cause, parts = {}) {
  const { db, services } = p.w.h.app, held = new Map([[p.operationId, cause]]), delivered = [], saves = [], now = { linked: true };
  const noted = name => (...args) => { saves.push([name, now.linked]); return services.ops[name](...args); };
  const ops = { ...services.ops, transition: noted('transition'), record: noted('record') };
  const check = createRestartCheck({ parts: { ...services.switchOn.restartParts, ...parts }, db, ops, coordinates: services.coordinates, journal: services.clientJournal, held,
    deliver: async ({ operationId }) => { delivered.push(operationId); }, now: Date.now, paused: () => false, stopped: () => false, linkCurrent: () => now.linked });
  t.after(() => check.close());
  return { check, held, delivered, saves, now };
}

for (const cause of [READBACK, CHANGED]) {
  test(`a payment that a click checks is saved only under the link of the click, held as ${cause}`, async t => {
    const p = await paidPurchase(t), before = await p.state(), operation = p.services().ops.get(p.accountId, p.operationId);
    // Each answer of the node takes a turn, as a read over the network does.
    p.node.during = () => turn();
    let refused = 0;
    for (let turns = 0; ; turns += 1) {
      assert.ok(turns < 400, 'the check did not end');
      const { check, held, delivered, saves, now } = checkOver(t, p, cause);
      let over = false;
      const click = check.recheck(operation, { resume: true }).finally(() => { over = true; });
      for (let left = turns; left > 0 && !over; left -= 1) await turn();
      const early = over;
      now.linked = false;
      const { outcome } = await click;
      assert.deepEqual(saves.filter(([, linked]) => !linked), [], `after ${turns} turns`);
      if (saves.length > 0) {
        assert.equal(outcome, early ? 'verified' : 'link_changed');
        break;
      }
      assert.equal(outcome, 'link_changed', `after ${turns} turns`);
      assert.deepEqual([await p.state(), held.get(p.operationId), delivered], [before, cause, []]);
      refused += 1;
      await check.close();
    }
    assert.ok(refused > 1);
    assert.equal((await p.state()).status, 'settled_verified');
  });
}

/**
 * A paid purchase at a changed node: its payment is verified, its hold stays, and it carries a pause that a click can end. `read` runs
 * after each answer of the node, and `kept()` is what is saved of the purchase.
 */
async function pausedDelivery(t, delivery) {
  const node = paymentNode(), answer = node.fetch, on = { read: null };
  node.fetch = async (...args) => { const given = await answer(...args); on.read?.(); return given; };
  const moved = movableNode(node, { intentApproval: 'on', portalAutoAdvance: 'off' });
  const p = await paidPurchase(t, { node, delivery, configure: moved.configure, fetchImpl: moved.fetchImpl, retained: false }), { h } = p.w, id = p.operationId;
  keepRelayCopy(p);
  h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(id, new Date().toISOString());
  moved.move();
  assert.equal(await p.restart(), 'verified');
  assert.deepEqual([(await p.state()).status, p.deliveries], ['settled_verified', []]);
  const kept = () => JSON.stringify([['operations', 'id'], ['operation_events', 'operation_id'], ['purchase_session_recovery', 'operation_id'], ['write_coordinates', 'operation_id'], ['stop_suspensions', 'operation_id']]
    .map(([table, key]) => h.app.db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).all(id)));
  let links = 0;
  const relink = () => assert.equal(h.app.db.prepare('UPDATE wallets SET link_challenge_id = ? WHERE address = ?').run(`new-link-${links += 1}`, p.wallet).changes, 1);
  return { p, on, kept, relink, click: () => recheckClick(h, id, { resume: true }) };
}

test('a click on a paid purchase at a changed node starts no delivery step once the new link came while the node proved its chain', async t => {
  const { p, on, kept, relink, click } = await pausedDelivery(t), before = kept();
  on.read = () => { on.read = null; relink(); };
  const { status, body } = await click();
  assert.equal(on.read, null);
  assert.deepEqual([status, body.error], [409, 'recovery_held']);
  assert.ok(kept() === before, 'nothing of the purchase is saved');
  assert.deepEqual([p.deliveries, p.node.sent], [[], []]);
});

test('a click ends no pause once the new link came during its delivery step', async t => {
  const gate = Promise.withResolvers();
  t.after(gate.resolve);
  const { p, kept, relink, click } = await pausedDelivery(t, () => gate.promise), before = kept();
  const clicked = click();
  await until(() => p.deliveries.length === 1);
  relink();
  gate.resolve();
  await clicked;
  assert.equal(isPaused(p.w.h, p.operationId), true);
  const { status, body } = await click();
  assert.deepEqual([status, body.error], [409, 'recovery_held']);
  assert.ok(kept() === before, 'nothing of the purchase is saved');
  assert.deepEqual([p.deliveries, p.node.sent], [[p.operationId], []]);
});

test('a resumed delivery keeps its pause until the wallet link can be read', async t => {
  const { p, kept, click } = await pausedDelivery(t, () => {
    t.mock.method(p.services().accounts, 'walletLinkGeneration', () => { throw new Error('link unavailable'); });
  });
  const before = kept();
  const { status, body } = await click();
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual([p.deliveries, p.node.sent], [[p.operationId], []]);
  assert.equal(isPaused(p.w.h, p.operationId), true);
  assert.ok(kept() === before, 'the saved purchase and pause stay unchanged');
});
