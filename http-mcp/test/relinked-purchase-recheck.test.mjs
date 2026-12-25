// Which check of a paid purchase passes after its wallet was linked to the same account again, over the enabled app with the
// installed client: the plain check of the delivery alone. A resume, which ends a saved pause, and an attach, which puts a payment
// hash on the purchase, are asked for beside it. Nothing in this world answers for a seller.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { CHANGED, finished, HELD, newLink, outside, paidOrder, rows } = await import('./helpers/relinked-purchase-world.mjs');
const { pageWallet } = await import('./helpers/page-wallet.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');
const { RESTART_BOUNDS } = await import('../src/sdk/restart-readback.mjs');

const SUSPENSION = 'TEST-suspension', OTHER_HASH = 'ab'.repeat(32);
const answered = ({ status, body }) => [status, body.error ?? body.status];
const refused = (code) => [409, code];
const pauses = (w) => rows(w, 'stop_suspensions');
const kept = async (w, p) => ({ saved: await w.saved(), outside: outside(w), asked: p.requests().length });
const click = async (w, order, given) => answered(await finished(() => w.route(order, 'protocol/recheck', given), () => w.route(order, 'protocol/recheck')));
/** The page's automatic check, with the hash that its wallet returned. */
const automatic = async (w, order, txHash) => answered(await finished(() => w.route(order, 'auto/recheck', txHash ? { txHash } : {}), () => w.route(order, 'auto/recheck')));
const events = (w, name) => w.h.logs.map((line) => JSON.parse(line)).filter(({ event }) => event === name);

/** Saves a pause of `order` as the stop file leaves it. */
function pause(w, { id }) {
  w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'report')").run(id, new Date().toISOString());
}
/** Saves the suspension of a seller that stopped its work on `order`, as the client does; null removes it. */
function suspend(w, { id }, suspension = { id: SUSPENSION, cause: 'seller_stopped', at: new Date().toISOString() }) {
  const { state } = w.h.app.services.ops.get(w.buyer.accountId, id);
  if (suspension) state.protocol.sellerSuspension = suspension;
  else delete state.protocol.sellerSuspension;
  w.h.app.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
}
async function paidWorld(t, settings) {
  const w = await startToDeliveryWorld(t, { settings });
  return { w, ...await paidOrder(w) };
}
/** An attach of `txHash` through the purchase service, as the page's report and the readback after a restart ask for it. */
const attach = (w, order, txHash) => w.h.app.services.purchases.verifyDeal({ accountId: w.buyer.accountId, operationId: order.id, attachOnly: true, ...(txHash ? { txHash } : {}) })
  .then(({ operation, verification }) => [operation.status, verification.outcome], (error) => error.code);

test('after the same wallet is linked again a resume of a paid purchase is refused and every saved pause stays', async (t) => {
  for (const restart of [undefined, 'after']) await t.test(restart ? 'and a restart' : 'without a restart', async (t) => {
    const { w, p, order } = await paidWorld(t), plain = await click(w, order), expected = refused(await newLink(w, restart));
    assert.deepEqual(plain, [200, 'settled_verified']);
    const assertRefused = async (given, what) => {
      const before = await kept(w, p);
      assert.deepEqual(await click(w, order, given), expected, what);
      assert.deepEqual(await kept(w, p), before, what);
    };
    await assertRefused({ resume: true }, 'with no pause');
    assert.deepEqual(pauses(w), []);

    pause(w, order);
    await assertRefused({ resume: true }, 'with a pause of its own');
    assert.deepEqual(await click(w, order), refused('writes_suspended'), 'the plain check waits for the pause');
    assert.equal(pauses(w).length, 1);

    suspend(w, order);
    await assertRefused({ resume: true, resumeSuspensionId: SUSPENSION }, 'with the suspension of its seller');
    const { purchases } = w.h.app.services, before = await kept(w, p);
    await assert.rejects(purchases.protocolRecheck({ operationId: order.id, token: order.token, resumeSuspensionId: SUSPENSION }), { code: expected[1] }, 'the service call itself');
    assert.deepEqual(await kept(w, p), before);
    assert.deepEqual([pauses(w).length, w.purchase(order).operation.state.protocol.sellerSuspension.id], [1, SUSPENSION]);

    // Without a pause and a suspension the plain check passes as before.
    suspend(w, order, null);
    w.h.app.db.prepare('DELETE FROM stop_suspensions').run();
    assert.deepEqual(await click(w, order), plain);
  });

  await t.test('while its payment is held after a restart and not read back yet', async (t) => {
    for (const linked of [true, false]) {
      const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), p = await pageWallet(w), { data: { hash } } = await p.pay(order), payment = w.node.applied.get(hash);
      // The node shows the payment only after the readback of the restart asked for it.
      w.node.applied.delete(hash);
      await w.restartApp();
      await until(() => events(w, 'purchase_restart_readback').length > 0);
      if (linked) await w.relinkBuyer();
      w.node.applied.set(hash, payment);
      pause(w, order);
      const before = await kept(w, p), resumed = await click(w, order, { resume: true });
      if (linked) {
        assert.deepEqual(resumed, refused(HELD));
        assert.deepEqual(await kept(w, p), before);
        w.h.app.db.prepare('DELETE FROM stop_suspensions').run();
        assert.deepEqual(await click(w, order), [200, 'settled_verified'], 'the plain check reads the payment back');
      } else assert.deepEqual([resumed, pauses(w)], [[200, 'settled_verified'], []], 'on an unchanged link the resume does');
      p.close();
    }
  });

  await t.test('and on an unchanged link a resume ends the pause', async (t) => {
    const { w, order } = await paidWorld(t);
    pause(w, order);
    assert.deepEqual(await click(w, order), refused('writes_suspended'));
    assert.equal(pauses(w).length, 1);
    assert.deepEqual([await click(w, order, { resume: true }), pauses(w)], [[200, 'settled_verified'], []]);
    pause(w, order);
    suspend(w, order);
    assert.deepEqual([await click(w, order, { resume: true, resumeSuspensionId: SUSPENSION }), pauses(w)], [[200, 'settled_verified'], []]);
    assert.equal(w.purchase(order).operation.state.protocol.sellerSuspension ?? null, null);
  });
});

test('a resume that is already waiting when the wallet is linked again is refused late and the pause stays', async (t) => {
  await t.test('before the purchase client is asked', async (t) => {
    const { w, p, order } = await paidWorld(t), { delivery } = w.h.app.services.switchOn, { askClient } = delivery, gate = Promise.withResolvers();
    pause(w, order);
    delivery.askClient = async (given) => { await gate.promise; return askClient(given); };
    t.after(gate.resolve);
    const { status, body } = await w.route(order, 'protocol/recheck', { resume: true });
    assert.deepEqual([status, body.poll.pending], [200, true]);
    await w.relinkBuyer();
    const before = await kept(w, p);
    gate.resolve();
    assert.deepEqual(await click(w, order, { resume: true }), refused(CHANGED), 'the waiting click gets its own answer');
    assert.deepEqual(await kept(w, p), before);
    assert.equal(pauses(w).length, 1);
  });

  await t.test('while the purchase client opens its session', async (t) => {
    const { w, order } = await paidWorld(t), gate = Promise.withResolvers();
    pause(w, order);
    // The readback after the restart ends the hold and starts no delivery for a paused purchase, so the click opens the session.
    await w.restartApp();
    await until(() => events(w, 'purchase_restart_readback').length > 0);
    t.after(gate.resolve);
    w.hooks.beforeSource = () => gate.promise;
    const { status, body } = await w.route(order, 'protocol/recheck', { resume: true });
    assert.deepEqual([status, body.poll.pending], [200, true]);
    await w.relinkBuyer();
    const before = w.purchase(order), quiet = outside(w);
    w.hooks.beforeSource = null;
    gate.resolve();
    assert.deepEqual(await click(w, order, { resume: true }), [404, 'not_found'], 'the session of the earlier link ended');
    assert.deepEqual([w.purchase(order), outside(w)], [before, quiet]);
    assert.deepEqual(pauses(w).map(({ operation_id: id }) => id), [order.id]);
  });
});

test('after the same wallet is linked again nothing is attached to a paid purchase', async (t) => {
  // The page's automatic check needs the Start of the page off.
  const AUTOMATIC = { portalAutoAdvance: 'on', intentApproval: 'off' };
  const hashes = (hash) => ({ 'the hash of its payment': hash, 'no hash': undefined, 'another hash': OTHER_HASH });

  await t.test('without a restart every attach is refused', async (t) => {
    const { w, p, order, hash } = await paidWorld(t, AUTOMATIC);
    await newLink(w);
    for (const paused of [false, true]) {
      if (paused) { pause(w, order); suspend(w, order); }
      for (const [name, txHash] of Object.entries(hashes(hash))) {
        const before = await kept(w, p);
        assert.deepEqual(await automatic(w, order, txHash), refused(paused ? 'writes_suspended' : CHANGED), name);
        assert.equal(await attach(w, order, txHash), CHANGED, name);
        assert.deepEqual(await kept(w, p), before, name);
      }
    }
  });

  await t.test('on a purchase that is held after a restart the same call only reads', async (t) => {
    const { w, p, order, hash } = await paidWorld(t, AUTOMATIC);
    await newLink(w, 'after');
    for (const paused of [false, true]) {
      if (paused) { pause(w, order); suspend(w, order); }
      for (const [name, txHash] of Object.entries(hashes(hash))) {
        const before = await kept(w, p), read = txHash === OTHER_HASH ? refused('invalid_state') : [200, 'settled_verified'];
        assert.deepEqual(await automatic(w, order, txHash), paused ? refused('writes_suspended') : read, name);
        assert.deepEqual(await attach(w, order, txHash), txHash === OTHER_HASH ? 'invalid_state' : ['settled_verified', 'readback_only'], name);
        assert.deepEqual(await kept(w, p), before, `${name}: nothing is written, sent or ended`);
      }
    }
  });

  await t.test('on an unchanged link it is checked as before', async (t) => {
    const { w, order, hash } = await paidWorld(t, AUTOMATIC);
    assert.deepEqual(await automatic(w, order, hash), [200, 'settled_verified']);
    assert.deepEqual(await attach(w, order), ['settled_verified', 'verified']);
  });

  await t.test('a resume with a recorded hash of an open payment', async (t) => {
    for (const restart of [undefined, 'after']) {
      const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), p = await pageWallet(w), { data: { hash } } = await p.pay(order);
      w.h.app.db.prepare('INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)').run(order.id, OTHER_HASH, hash, new Date().toISOString());
      await newLink(w, restart);
      pause(w, order);
      const before = await kept(w, p);
      // On a held purchase the call only reads, and the reader takes no hash that the purchase does not have yet.
      assert.deepEqual(await click(w, order, { resume: true }), refused(restart ? 'invalid_state' : CHANGED));
      assert.deepEqual(await kept(w, p), before);
      p.close();
    }
  });
});

test('the readback after a restart leaves the delivery of a purchase whose wallet was linked again to the page, once and without a warning', async (t) => {
  const { w, order } = await paidWorld(t);
  await newLink(w, 'before');
  await until(() => events(w, 'purchase_restart_readback').length > 0 && events(w, 'purchase_restart_delivery_failed').length > 0);
  await new Promise((resolve) => { setTimeout(resolve, RESTART_BOUNDS.pauseMs + 500); });
  assert.deepEqual(events(w, 'purchase_restart_readback').map(({ outcome }) => outcome), ['verified']);
  assert.deepEqual(events(w, 'purchase_restart_delivery_failed').map(({ level, operationId, cause }) => [level, operationId, cause]), [['info', order.id, CHANGED]]);
  const { status, recoveryHeld } = w.h.app.services.purchases.status(w.buyer.accountId, order.id);
  assert.deepEqual([status ?? w.status(order), recoveryHeld], ['settled_verified', false]);
  assert.equal(w.history(order).filter((type) => type === 'restart_delivery_started').length, 1);
  assert.deepEqual(await click(w, order), [200, 'settled_verified'], 'the plain check of the page goes on');
  // Another start neither reads the purchase again nor starts its delivery: its hold names the changed link.
  await w.restartApp();
  await new Promise((resolve) => { setTimeout(resolve, RESTART_BOUNDS.pauseMs + 500); });
  assert.deepEqual([events(w, 'purchase_restart_readback').length, events(w, 'purchase_restart_delivery_failed').length], [1, 1]);
  assert.deepEqual(await click(w, order, { resume: true }), refused(HELD));
});
