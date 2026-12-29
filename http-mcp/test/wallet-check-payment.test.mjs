// The server's check right before the wallet is asked for a payment, on the enabled app with the installed client: it says yes only to a
// handed-out payment of the purchase's own buyer that no side paused, and it saves nothing, sends nothing and hands nothing out.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

const SUSPENSION = { id: '5d1f0f5e-0000-4000-8000-000000000001', cause: 'writes_stopped', path: '/dacs/v1/agreements/proposals', at: '2026-01-01T00:00:00.000Z' };

/** The app with one handed-out payment. `check` asks the route and asserts that no row, journal entry or node call came from it. */
async function world(t) {
  const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), kill = join(w.h.dataDir, 'KILL');
  async function check(given = {}, from = order) {
    const before = [await w.saved(), w.node.calls.length, w.ledger()], { status, body } = await w.route(from, 'wallet-check', given);
    assert.deepEqual([await w.saved(), w.node.calls.length, w.ledger()], before, 'the check changes nothing');
    return [status, body.error ?? body];
  }
  return { w, order, check, yes: [200, { id: order.id, ready: true }], stop: () => writeFileSync(kill, ''), lift: () => rmSync(kill) };
}

test('the check of a payment says yes while the payment waits, no during a stop or a pause, and yes again after the re-check', async t => {
  const { w, order, check, yes, stop, lift } = await world(t);
  for (const time of ['first', 'second']) assert.deepEqual(await check(), yes, time);
  stop();
  assert.deepEqual(await check(), [409, 'writes_stopped']);
  // The check saves no pause; the next step that sends does.
  assert.equal((await w.route(order, 'view')).body.writesSuspended, false);
  assert.equal((await w.route(order, 'handoff')).body.error, 'writes_stopped');
  lift();
  assert.deepEqual(await check(), [409, 'writes_suspended']);
  const { body: resumed } = await w.route(order, 'protocol/recheck', { resume: true });
  assert.deepEqual([resumed.status, resumed.writesSuspended], ['payment_handoff', false]);
  assert.deepEqual(await check(), yes);

  const { operation: { state } } = w.purchase(order), save = saved => w.h.app.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(saved), order.id);
  save({ ...state, protocol: { ...state.protocol, sellerSuspension: SUSPENSION } });
  assert.deepEqual(await check(), [409, 'seller_suspended']);
  save(state);
  assert.deepEqual(await check(), yes);
});

test('the check of a payment refuses another purchase state, another token and a purchase on hold after a restart', async t => {
  const { w, order, check } = await world(t), status = value => w.h.app.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(value, order.id);
  assert.deepEqual(await check({}, { id: order.id, token: 'x'.repeat(43) }), [404, 'not_found']);
  assert.deepEqual(await check({ intent: 'rec_unknown' }), [409, 'intent_refused'], 'no Start of this server waits for a signature');
  for (const value of ['agreement_pending', 'awaiting_approval', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'cancelled', 'expired']) {
    status(value);
    assert.deepEqual(await check(), [409, 'invalid_state'], value);
  }
  status('payment_handoff');
  // The wallet was linked again since this purchase was prepared.
  const link = w.h.app.db.prepare('SELECT address, link_challenge_id AS id FROM wallets WHERE address = ?').get(w.purchase(order).operation.terms.buyer.wallet);
  const relink = id => w.h.app.db.prepare('UPDATE wallets SET link_challenge_id = ? WHERE address = ?').run(id, link.address);
  relink(link.id + '-2');
  assert.deepEqual(await check(), [409, 'recovery_held']);
  relink(link.id);
  assert.equal((await check())[0], 200);
  await w.restartApp();
  assert.deepEqual(await check(), [409, 'recovery_held']);
});

test('the last check before a payment ends with the payment window of the relay, before the Agreement deadline', async t => {
  const { w, order, check, yes } = await world(t), { db, services: { ops } } = w.h.app;
  const { terms, termsHash } = ops.get(w.buyer.accountId, order.id);
  const signature = { id: order.id, wallet: terms.buyer.wallet, termsHash, contentHash: terms.listing.contentHash, step: 'payment', payload: order.payload };
  // The relay ends a payment five minutes before the first saved end.
  const expires = left => db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() + left).toISOString(), order.id);
  expires(6 * 60_000);
  assert.deepEqual(await check({ signature }), yes);
  expires(5 * 60_000);
  assert.deepEqual(await check({ signature }), [409, 'invalid_state']);
});

test('the passive payment refresh matches the exact saved handoff and original link', async t => {
  const { w, order, check, yes } = await world(t);
  const { terms, termsHash } = w.h.app.services.ops.get(w.buyer.accountId, order.id);
  const signature = { id: order.id, wallet: terms.buyer.wallet, termsHash, contentHash: terms.listing.contentHash,
    step: 'payment', payload: order.payload };
  assert.deepEqual(await check({ signature }), yes);
  const payload = structuredClone(order.payload);
  payload.content.nonce++;
  assert.deepEqual(await check({ signature: { ...signature, payload } }), [409, 'invalid_state']);
  await w.relinkBuyer();
  assert.deepEqual(await check({ signature }), [409, 'recovery_held']);
});
