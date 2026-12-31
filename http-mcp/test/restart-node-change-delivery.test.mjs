// A paid purchase after the server's node address was changed on the same chain, over the enabled app's own routes and database:
// its payment is read back, the buyer's click reaches the delivery check as for any paid purchase, and every other step stays refused.
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidPurchase, paymentNode, until } = await import('./helpers/paid-readback-world.mjs');
const { OTHER_ORIGIN, assertOthersRefused, isPaused, keepRelayCopy, movableNode, recheckClick, stopFile } = await import('./helpers/node-change-world.mjs');
const { recoveryRow } = await import('./helpers/switch-on-world.mjs');

const CAUSE = 'recovery_binding_changed';
const settings = { intentApproval: 'on', portalAutoAdvance: 'off' };

/** A paid purchase whose payment is out, over a node whose address `move()` changes for the next start. */
async function movedWorld(t, options = {}) {
  const node = paymentNode(), moved = movableNode(node, settings);
  const p = await paidPurchase(t, { node, configure: moved.configure, fetchImpl: moved.fetchImpl, retained: false, ...options });
  // The signed relay kept the payment, as it does for the page's wallet.
  keepRelayCopy(p);
  const { h } = p.w, purchase = { accountId: p.accountId, operationId: p.operationId, wallet: p.wallet };
  const rowBefore = recoveryRow(h, p.operationId);
  return { p, h, moved, stop: stopFile(h), click: (given) => recheckClick(h, p.operationId, given), paused: () => isPaused(h, p.operationId),
    refused: (code) => assertOthersRefused(h, purchase, code),
    started: () => h.app.services.ops.history(p.operationId).filter(({ type }) => type === 'restart_delivery_started').length,
    /** The hold and the recovery row are those that the start left, and no wallet or node was asked to sign or send. */
    async assertHeld() {
      const { recoveryHeld } = h.app.services.purchases.status(p.accountId, p.operationId);
      assert.equal(recoveryHeld, true);
      await assert.rejects(h.app.services.purchases.prepareHandoff({ accountId: p.accountId, operationId: p.operationId, address: p.wallet }), { code: 'recovery_held', details: { cause: CAUSE } });
      assert.deepEqual(recoveryRow(h, p.operationId), rowBefore, 'the recovery row stays as it was');
      assert.deepEqual([p.node.sent, p.w.captured.walletRequests], [[], []]);
    } };
}
const shown = ({ status, body }) => [status, body.error ?? body.status, body.writesSuspended ?? null];

test('a changed node must prove the chain before a saved stop allows automatic delivery or the buyer resumes', async (t) => {
  const { p, h, moved, stop, click, paused, refused, assertHeld } = await movedWorld(t);
  stop.put();
  moved.move();
  assert.equal(await p.restart(), 'readback_only', 'under the stop the node is not asked for its chain');
  assert.ok(moved.origins.includes(OTHER_ORIGIN), 'the server reads the node at its new address');
  assert.deepEqual([(await p.state()).status, paused()], ['broadcast_reported', true]);
  await refused('writes_stopped');
  assert.deepEqual(shown(await click({ resume: true })).slice(0, 2), [409, 'writes_stopped']);
  assert.equal(paused(), true);

  stop.remove();
  await until(() => p.outcomes().at(-1) === 'verified');
  await p.services().switchOn.routeInputs.portal.restartCheck.drain();
  assert.deepEqual([(await p.state()).status, (await p.state()).verified, paused(), p.deliveries], ['settled_verified', true, true, [p.operationId]]);
  await refused();
  assert.deepEqual(shown(await click()), [200, 'settled_verified', false]);
  assert.deepEqual([p.deliveries, paused()], [[p.operationId], true], 'a plain read ends no pause and starts no second delivery');

  assert.deepEqual(shown(await click({ resume: true })), [200, 'settled_verified', false]);
  assert.deepEqual([p.deliveries, paused()], [[p.operationId, p.operationId], false]);
  for (const given of [undefined, { resume: true }, undefined]) assert.deepEqual(shown(await click(given)), [200, 'settled_verified', false]);
  assert.equal(p.deliveries.length, 5, 'each later click checks the delivery again');
  await refused();
  await assertHeld();

  // One more start at the same address keeps the hold and the way of the click.
  assert.equal(await p.restart(), 'verified');
  assert.equal(p.deliveries.length, 5, 'the existing reservation survives restart');
  assert.deepEqual(shown(await click()), [200, 'settled_verified', false]);
  assert.equal(p.deliveries.length, 6);
  await refused();
  await assertHeld();
  assert.equal(h.app.services.coordinates.get(p.operationId).reportedTxHash, p.signed.hash);
});

test('after a first delivery check that failed, and after one more start, the click still reaches the delivery check', async (t) => {
  let failing = true;
  const { p, moved, click, paused, refused, started, assertHeld } = await movedWorld(t, { delivery: async () => { if (failing) throw Object.assign(new Error('TEST-seller-away'), { code: 'seller_agent_unavailable' }); } });
  moved.move();
  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.length === 1);
  assert.deepEqual([started(), (await p.state()).status], [1, 'settled_verified']);
  assert.notEqual((await click()).status, 200, 'the failed check is answered as the failure that it is');
  assert.equal(p.deliveries.length, 2);

  // The next start begins no second automatic delivery, and the click goes on once the seller answers.
  assert.equal(await p.restart(), 'verified');
  assert.deepEqual([p.deliveries.length, started()], [2, 1]);
  p.w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(p.operationId, new Date().toISOString());
  assert.notEqual((await click({ resume: true })).status, 200);
  assert.deepEqual([p.deliveries.length, paused()], [3, true], 'a click whose check failed leaves the pause');
  failing = false;
  assert.deepEqual(shown(await click({ resume: true })), [200, 'settled_verified', false]);
  assert.deepEqual([p.deliveries.length, paused()], [4, false]);
  await refused();
  await assertHeld();
});

test('two clicks at once start one delivery check', async (t) => {
  const gate = Promise.withResolvers();
  let waitForClick = false;
  const { p, h, moved, stop, click, paused, assertHeld } = await movedWorld(t, { delivery: () => waitForClick ? gate.promise : undefined });
  t.after(gate.resolve);
  stop.put();
  moved.move();
  await p.restart();
  stop.remove();
  await until(() => p.outcomes().at(-1) === 'verified');
  await p.services().switchOn.routeInputs.portal.restartCheck.drain();
  assert.deepEqual([p.deliveries, paused()], [[p.operationId], true]);
  waitForClick = true;
  const clicks = Promise.all([click({ resume: true }), click({ resume: true })]);
  await until(() => p.deliveries.length === 2);
  for (const { status, body } of await clicks) assert.deepEqual([status, body.poll.pending], [200, true]);
  assert.equal(paused(), true, 'the pause stays saved while the client works on the click');
  gate.resolve();
  await until(() => !isPaused(h, p.operationId));
  assert.deepEqual(p.deliveries, [p.operationId, p.operationId]);
  assert.deepEqual(shown(await click()), [200, 'settled_verified', false], 'the next poll collects the outcome');
  assert.deepEqual(p.deliveries, [p.operationId, p.operationId]);
  await assertHeld();
});

test('a click ends no pause and checks no delivery while the payment, the chain or the stop does not allow it', async (t) => {
  const { p, h, moved, stop, click, paused, refused, assertHeld } = await movedWorld(t);
  const { db } = h.app, included = p.node.tx;
  stop.put();
  moved.move();
  await p.restart();
  // The node does not show the payment yet.
  p.node.tx = null;
  stop.remove();
  await until(() => p.outcomes().length > 1);
  const early = await click({ resume: true });
  assert.equal(early.status, 200, 'the click reads the payment and is not refused');
  assert.deepEqual([early.body.verification?.outcome === 'verified', (await p.state()).status, paused(), p.deliveries], [false, 'broadcast_reported', true, []]);
  await refused();
  p.node.tx = included;
  await p.restart();
  assert.equal((await p.state()).status, 'settled_verified');

  await p.services().switchOn.routeInputs.portal.restartCheck.drain();
  assert.deepEqual([p.deliveries, paused()], [[p.operationId], true], 'the verified restart already checked delivery once');

  // The node no longer proves the chain.
  const { chainIdentity } = p.node;
  p.node.chainIdentity = 'f'.repeat(64);
  await click({ resume: true });
  assert.deepEqual([p.deliveries, paused()], [[p.operationId], true]);
  p.node.chainIdentity = chainIdentity;

  // The saved terms name another chain than the server's, or no longer match their saved digest.
  const { terms } = h.app.db.prepare('SELECT terms FROM operations WHERE id = ?').get(p.operationId), named = JSON.parse(terms);
  for (const [what, changed] of [['another chain', { ...named, domain: { ...named.domain, chainIdentity: 'e'.repeat(64) } }], ['another text', { ...named, note: 'TEST' }]]) {
    h.app.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(changed), p.operationId);
    assert.deepEqual(shown(await click({ resume: true })).slice(0, 2), [409, 'recovery_held'], what);
    assert.deepEqual([p.deliveries, paused()], [[p.operationId], true], what);
  }
  h.app.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(terms, p.operationId);

  // A stop is on again.
  stop.put();
  assert.deepEqual(shown(await click({ resume: true })).slice(0, 2), [409, 'writes_stopped']);
  assert.deepEqual([p.deliveries, paused()], [[p.operationId], true]);
  stop.remove();
  assert.deepEqual(shown(await click({ resume: true })), [200, 'settled_verified', false]);
  assert.deepEqual([p.deliveries, paused(), db === h.app.db], [[p.operationId, p.operationId], false, false]);

  // Each click asks for the chain, also while the buyer session of the last one is open.
  p.node.chainIdentity = 'f'.repeat(64);
  const elsewhere = await click();
  assert.deepEqual([elsewhere.status, elsewhere.body.verification?.outcome, p.deliveries], [200, 'chain_unproven', [p.operationId, p.operationId]]);
  await assertHeld();
});
