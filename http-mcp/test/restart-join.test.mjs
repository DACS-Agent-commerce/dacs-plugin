// The cancel after a restart where the rules for a changed node and for a payment with a saved hash meet.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { createRestartPaymentCancel } = await import('../src/sdk/restart-payment-cancel.mjs');
const { relayRecord } = await import('../src/wallet/relay-record.mjs');
const { admissionOver, closeInput, otherBuyer, payGrant, recordOf } = await import('./helpers/payment-close-world.mjs');
const { HASH, recoveredPayment } = await import('./helpers/recovered-payment-world.mjs');
const { committedOrder } = await import('./helpers/relinked-purchase-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

const CHANGED = 'recovery_binding_changed';
const HELD = { code: 'recovery_held', details: { cause: CHANGED } };
const CONFIRMED = "UPDATE signed_relay_grants SET lease_hash=?, confirmed_hash=?, confirmed_canonical_hash=? WHERE operation_id=? AND kind='pay'";

// The restart reader and the cancel over one store, with the node's connection counted.
async function changedNode(t, p) {
  const copy = p.open(), { db } = copy, { id } = p, { network, chainIdentity } = await closeInput(db, id);
  const pins = { network, chainIdentity }, held = new Map([[id, CHANGED]]), opened = [], closed = [];
  copy.state.binding = HASH;
  const parts = { chain: { network, pinnedIdentity: chainIdentity },
    openSource: async () => { opened.push(id); return { pins, observeBinding: async () => pins, close() { closed.push(id); } }; } };
  const check = createRestartCheck({ parts, db, held, now: Date.now, paused: () => false, stopped: () => false });
  t.after(() => check.close());
  return { copy, check, held, opened, closed, cancel: inputs => p.cancel(copy, { held, ...inputs }) };
}

test('after a node change a payment with a saved hash stays held and nothing is written', async t => {
  const p = await recoveredPayment(t);
  const later = async () => p.nonce;

  await t.test('a confirmed hash asks for the earlier settings before the node is read', async t => {
    const { copy, held, opened, cancel } = await changedNode(t, p);
    copy.run(CONFIRMED, HASH, HASH, HASH, p.id);
    const before = recordOf(copy.db);
    await assert.rejects(cancel({ payerNonce: later }), { ...HELD, message: /Restore the earlier settings, restart the server and ask again\. Do not pay again\./ });
    assert.equal(recordOf(copy.db), before);
    assert.equal(held.get(p.id), CHANGED);
    assert.deepEqual(opened, []);
  });

  await t.test('a reported payment is not cancelled', async t => {
    const { copy, held, opened, cancel } = await changedNode(t, p);
    copy.ops.transition(p.id, 'payment_handoff', 'broadcast_reported', { data: { txHash: HASH } });
    const before = recordOf(copy.db);
    await assert.rejects(cancel({ payerNonce: later }), { ...HELD, message: /may already have been sent.*Do not pay again\./ });
    assert.equal(recordOf(copy.db), before);
    assert.equal(held.get(p.id), CHANGED);
    assert.deepEqual(opened, []);
  });

  await t.test('without a reader for the failure proof a confirmed payment is refused before any record', async () => {
    const copy = p.open();
    copy.run(CONFIRMED, HASH, HASH, HASH, p.id);
    const before = recordOf(copy.db), row = copy.one('SELECT * FROM operations WHERE id=?', p.id);
    const cancel = createRestartPaymentCancel({ db: copy.db, ops: copy.ops, payerNonce: later, closePayment: () => () => assert.fail('no close is asked') });
    await assert.rejects(cancel({ accountId: 'buyer', operationId: p.id, wallet: p.address, read: () => ({ row, terms: JSON.parse(row.terms) }),
      journal: { withWalletLock: () => assert.fail('no lock is taken') }, end: () => assert.fail('nothing ends'), done: () => assert.fail('nothing is saved'),
      refuse: detail => { throw new Error(detail); } }), /^Error: the outcome of this payment is unknown$/);
    assert.equal(recordOf(copy.db), before);
  });
});

test('a recorded order can still be ended after its relay admissions were swept', async t => {
  const w = await startToDeliveryWorld(t, { settings: { purchaseLimits: { maxUnpaidPerAccount: 999, maxUnpaidPerWallet: 999, maxStartsPerHour: 999 } } });
  const order = await committedOrder(w, 'swept-order', 'awaiting_approval'), { id } = order;
  const { db, services } = w.h.app, one = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args);
  // The receipt names the CREATE that the wallet sent, as the client saves it.
  const request = JSON.parse(Buffer.from(one('SELECT request_bytes FROM agreement_create_deliveries WHERE operation_id=?', id).request_bytes).toString());
  const { state } = services.ops.get(w.buyer.accountId, id), receipt = state.protocol.agreement.anchorReceipt;
  Object.assign(receipt, { logicalAddress: request.logicalAddress, contentHash: request.contentHash, nativeAddress: request.transaction.content.to });
  run('UPDATE operations SET state=? WHERE id=?', JSON.stringify(state), id);
  const { capability_hash: key } = one("SELECT capability_hash FROM signed_relay_grants WHERE operation_id=? AND kind='create'", id);
  const phases = () => db.prepare('SELECT phase FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid').all(key).map(({ phase }) => phase);
  assert.deepEqual(phases(), ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx']);
  const now = () => Date.now() + 780_000, { network } = services.ops.get(w.buyer.accountId, id).terms;
  const admission = admissionOver(db, { accounts: services.accounts, now });
  payGrant({ db, admission, now }, await otherBuyer({ db, now, network, admission })).bind();
  assert.deepEqual(phases(), ['broadcastTx']);
  const lane = at => relayRecord(db, id, 'create', { at }).lane;
  assert.equal(lane(now()), 'signed');
  assert.equal(lane(Date.now()), 'unknown', 'before the retention period is over the record is incomplete');

  // The purchase is ended through the server that finds it after a restart, thirteen minutes later.
  for (const [table, column] of [['signed_relay_auth', 'admitted_at'], ['signed_relay_grants', 'signed_at'], ['signed_relay_grants', 'expires_at']]) {
    run(`UPDATE ${table} SET ${column}=${column}-780000 WHERE capability_hash=?`, key);
  }
  await w.restartApp();
  const view = await w.route(order, 'view');
  assert.equal(view.body.canDecline, true, JSON.stringify(view.body));
  const { status, body } = await w.route(order, 'decline', { page: 'agreement' });
  assert.deepEqual([status, body.status], [200, 'cancelled'], JSON.stringify(body));
});

test('the check of a changed node ends with the server', async t => {
  const p = await recoveredPayment(t);

  await t.test('a close while the connection is still attached closes it once', async t => {
    const { check, opened, closed, cancel } = await changedNode(t, p);
    await assert.rejects(cancel({ entries: [[p.laneKey, p.native('observed')]] }), { ...HELD, message: /holds a signed transaction/ });
    assert.deepEqual([opened.length, closed.length], [1, 0]);
    await check.close();
    assert.deepEqual([opened.length, closed.length], [1, 1]);
    await check.close();
    assert.deepEqual([opened.length, closed.length], [1, 1]);
  });

  await t.test('a cancel opens a connection after the startup pass and none after the shutdown', async t => {
    const { copy, check, opened, closed, cancel } = await changedNode(t, p);
    await check.shutdown();
    const before = recordOf(copy.db);
    await assert.rejects(cancel(), { ...HELD, message: /Restore the earlier settings/ });
    assert.equal(recordOf(copy.db), before);
    assert.deepEqual([opened.length, closed.length], [0, 0]);
    const running = await changedNode(t, p);
    await running.check.close();
    assert.equal((await running.cancel()).cancelled, true);
    assert.equal(running.opened.length, 1);
    await running.check.close();
    assert.equal(running.closed.length, 1);
  });
});

test('a changed node is observed only for the owner and wallet of the saved payment', async t => {
  const p = await recoveredPayment(t);
  for (const mismatch of ['owner', 'wallet']) await t.test(mismatch, async t => {
    const { copy, held, opened, cancel } = await changedNode(t, p);
    if (mismatch === 'owner') t.mock.method(copy.accounts, 'walletOwner', () => 'other');
    else copy.run("UPDATE operations SET terms = json_set(terms, '$.buyer.wallet', ?) WHERE id = ?", '0x' + HASH, p.id);
    const before = recordOf(copy.db);
    await assert.rejects(cancel(), { code: mismatch === 'owner' ? 'not_found' : 'recovery_held' });
    assert.deepEqual(opened, []);
    assert.equal(recordOf(copy.db), before);
    assert.equal(held.get(p.id), CHANGED);
  });
});
