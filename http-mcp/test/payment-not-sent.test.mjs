// `paymentNotSent` in the answers of a purchase page: present only while saved facts prove that no signed step of a handed-off
// native payment was taken, over the enabled app with the installed client.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const client = await import('@kynesyslabs/dacs-client');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

const DECLINED = { fails: { step: 'dialog', code: 'user_rejected' } };
const shown = (answer) => (Object.hasOwn(answer, 'paymentNotSent') ? answer.paymentNotSent : 'absent');
const read = async (w, order) => shown(await w.view(order));

/** A world whose app starts with or without signed admission: `admission(on)` sets it for the next start. */
async function switched(t, on) {
  const purchaseClientNamespace = { ...client, async createKeylessSignedRelayTransport(options) {
    if (!on) throw new Error('TEST no signed relay');
    return client.createKeylessSignedRelayTransport(options);
  } };
  const w = await declinedPaymentWorld(t, { appOptions: { purchaseClientNamespace } });
  return { w, admitted: () => w.h.app.services.switchOn.routeInputs.portal.signedAdmission !== null, async restart(next) { on = next; await w.restart(); } };
}

test('a payment the wallet stopped before any signed step is answered as not sent from its report on, and after a restart only with signed admission', async (t) => {
  const { w, admitted, restart } = await switched(t, true), order = await w.handedOut('first');
  assert.equal(await read(w, order), 'absent', 'a handed-off payment without a report');
  await w.pay(order, DECLINED);
  assert.equal(await read(w, order), 'absent', 'the wallet stopped, and no report came yet');
  const report = await w.report(order, 'user_rejected'), seen = w.seen(), history = () => w.h.app.services.ops.history(order.id).length, saved = history();
  assert.deepEqual([report.status, shown(report), await read(w, order)], ['payment_handoff', true, true]);
  await restart(false);
  assert.deepEqual([admitted(), await read(w, order)], [false, 'absent']);
  await restart(true);
  assert.deepEqual([admitted(), await read(w, order), w.status(order)], [true, true, 'payment_handoff']);
  assert.deepEqual([w.seen(), history()], [seen, saved], 'reading asks, sends and saves nothing');
});

test('a payment handed off without signed admission is never answered as not sent, also after a restart that has signed admission', async (t) => {
  // Without the relay no purchase can start, so this one starts with it, and its payment is handed off without.
  const { w, admitted, restart } = await switched(t, true), purchase = await w.agreed('first');
  await restart(false);
  const order = await w.payable(purchase);
  const report = await w.report(order, 'user_rejected');
  assert.deepEqual([admitted(), shown(report), await read(w, order)], [false, 'absent', 'absent']);
  assert.equal(w.events(order, 'wallet_error').length, 1);
  await restart(true);
  assert.deepEqual([admitted(), w.laneOfApp(order)], [true, 'unknown'], 'nothing saved tells who got this payment');
  assert.ok(['payment_handoff', 'payment_uncertain'].includes(w.status(order)), w.status(order));
  assert.equal(await read(w, order), 'absent');
});

test('once the relay took a signed step the answers never say that the payment was not sent', async (t) => {
  for (const last of ['bind', 'confirmTx']) await t.test(`after ${last}`, async (t) => {
    const w = await declinedPaymentWorld(t), order = await w.handedOut('first');
    assert.equal((await w.pay(order, { last })).refused, null);
    const report = await w.report(order, 'user_rejected');
    assert.deepEqual([report.status, shown(report), await read(w, order)], ['payment_uncertain', 'absent', 'absent']);
  });
});

test('a handoff that was marked and never got its grant is not answered as not sent, although the lane is unsigned', async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first');
  await w.pay(order, DECLINED);
  assert.equal(shown(await w.report(order, 'user_rejected')), true);
  w.h.app.db.exec("DELETE FROM signed_relay_grants WHERE kind = 'pay'");
  assert.deepEqual([w.laneOfApp(order), await read(w, order)], ['unsigned', 'absent']);
});

test('each re-check answers the member as the read of the purchase does', async (t) => {
  const w = await declinedPaymentWorld(t, { settings: { portalAutoAdvance: 'on' } }), order = await w.handedOut('first');
  const recheck = async (route) => {
    const { status, body } = await postJson(w.h, `/portal/api/purchase/${order.id}/${route}`, { token: order.token });
    assert.equal(status, 200, JSON.stringify(body));
    return shown(body);
  };
  await w.pay(order, DECLINED);
  for (const route of ['protocol/recheck', 'auto/recheck']) assert.equal(await recheck(route), 'absent', `${route} before a report`);
  await w.report(order, 'user_rejected');
  for (const route of ['protocol/recheck', 'auto/recheck']) assert.deepEqual([await recheck(route), await read(w, order)], [true, true], route);
});

test('a reported hash that the client does not know keeps the member away', async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first'), kill = join(w.h.config.dataDir, 'KILL');
  await w.pay(order, DECLINED);
  assert.equal(shown(await w.report(order, 'user_rejected')), true);
  // While writes are stopped the report is kept beside the client's records, also one that came with a wallet error. One without a hash changes nothing.
  writeFileSync(kill, '');
  const bare = await w.report(order, 'user_rejected');
  rmSync(kill);
  assert.deepEqual([shown(bare), bare.walletReports.length, await read(w, order)], [true, 1, true]);
  w.h.app.db.prepare('DELETE FROM purchase_wallet_reports WHERE operation_id = ?').run(order.id);
  for (const error of [{}, { walletError: 'TEST outcome_unknown', walletErrorCode: 'outcome_unknown' }]) {
    writeFileSync(kill, '');
    const { body: kept } = await postJson(w.h, `/portal/api/purchase/${order.id}/report`, { token: order.token, txHash: 'c'.repeat(64), ...error });
    rmSync(kill);
    assert.deepEqual([shown(kept), kept.walletReports.length, w.coordinates(order).reportedTxHash, await read(w, order)], ['absent', 1, null, 'absent']);
    w.h.app.db.prepare('DELETE FROM purchase_wallet_reports WHERE operation_id = ?').run(order.id);
    assert.equal(await read(w, order), true, 'only that kept report kept the member away');
  }
  // The client's own record of the payment names a hash too, also where no event tells of it.
  const name = (hash) => w.h.app.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?').run(hash, order.id);
  name('c'.repeat(64));
  assert.equal(await read(w, order), 'absent');
  name(null);
  assert.equal(await read(w, order), true);
});

test('a reported hash that cannot be read keeps the member away', async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first');
  await w.pay(order, DECLINED);
  assert.equal(shown(await w.report(order, 'user_rejected')), true);
  assert.notEqual((await postJson(w.h, `/portal/api/purchase/${order.id}/report`, { token: order.token, txHash: 'unreadable' })).status, 200);
  assert.deepEqual([w.events(order, 'wallet_hash_unreadable'), w.coordinates(order).reportedTxHash, await read(w, order)], [[{ hashNamed: true }], null, 'absent']);
});

test('facts that cannot be read leave the member out until they can be read again, and a cancelled payment has none', async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first'), rename = (from, to) => w.h.app.db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
  await w.pay(order, DECLINED);
  await w.report(order, 'user_rejected');
  for (const table of ['signed_relay_grants', 'purchase_wallet_reports']) {
    rename(table, 'unreadable');
    assert.equal(await read(w, order), 'absent', table);
    rename('unreadable', table);
    assert.equal(await read(w, order), true, table);
  }
  assert.deepEqual(await w.cancel(order), { cancelled: true, status: 'cancelled' });
  assert.equal(await read(w, order), 'absent');
});

test('a purchase whose payment is not a native payment is never answered as not sent', async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first');
  await w.pay(order, DECLINED);
  assert.equal(shown(await w.report(order, 'user_rejected')), true);
  assert.equal(await read(w, order), true);
  const { terms } = w.h.app.db.prepare('SELECT terms FROM operations WHERE id = ?').get(order.id);
  const parsed = JSON.parse(terms);
  const save = (next) => w.h.app.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(next, order.id);
  const without = structuredClone(parsed);
  delete without.protocol.nativePayment;
  save(JSON.stringify(without));
  assert.equal(await read(w, order), 'absent', 'missing nativePayment');
  save(JSON.stringify({ ...parsed, protocol: { ...parsed.protocol, nativePayment: false } }));
  assert.equal(await read(w, order), 'absent', 'false nativePayment');
  save(terms);
  assert.equal(await read(w, order), true, 'only the missing native payment marker kept the member away');
});
