import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as installedClient from '@kynesyslabs/dacs-client';

const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');

const leaseMessage = id => `Not cancelled: the wallet may already have started signing or sending this payment, so it may be on its way. ${id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`;

async function assertHeld(w, order, { message, ...extra } = {}) {
  const { id } = order, coordinates = w.coordinates(order), seen = w.seen();
  const { isError, content, structuredContent } = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: id });
  assert.notEqual(isError, true);
  assert.deepEqual(structuredContent, { operationId: id, status: 'payment_uncertain', cancelled: false, ...extra });
  assert.deepEqual(content.map(item => item.text), [
    message ?? `Not cancelled: nothing shows that this payment was never sent. ${id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`,
  ]);
  assert.equal(w.status(order), 'payment_uncertain');
  assert.equal(w.events(order, 'payment_uncertain').length, 1);
  assert.deepEqual(w.events(order, 'cancelled'), []);
  assert.deepEqual(w.coordinates(order), coordinates);
  await assert.rejects(w.prepare('next'), { code: 'unresolved_payment', details: { operationId: id, status: 'payment_uncertain',
    openPaidOrders: [{ operationId: id, listingId: 'fixture-report', version: 1, payment: 'unknown', paidAt: null, txHash: null }] } });
  assert.deepEqual(w.seen(), seen);
  assert.deepEqual([seen.signatures, seen.confirms, seen.broadcasts], [0, [], []]);
}

test('cancel keeps the payment held while the relay table is unreadable and releases it once on saved proof', async t => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first'), { db } = w.h.app;
  await w.pay(order, { fails: { step: 'fee', code: 'upstream_unavailable' } });
  db.exec('ALTER TABLE signed_relay_grants RENAME TO unreadable_grants');
  assert.equal((await w.report(order, 'upstream_unavailable')).status, 'payment_uncertain');
  await assertHeld(w, order);
  assertWarning(w, order, 'ERR_SQLITE_ERROR');
  db.exec('ALTER TABLE unreadable_grants RENAME TO signed_relay_grants');
  assert.equal(w.laneOfApp(order), 'unsigned');
  assert.deepEqual(await w.cancel(order), { cancelled: true, status: 'cancelled' });
  assert.equal(w.events(order, 'cancelled').length, 1);
  assert.equal((await w.prepare('next')).created, true);
  assert.deepEqual(w.seen(), { dialogs: 0, signatures: 0, relayed: 0, confirms: [], broadcasts: [] });
});

function assertWarning(w, order, ...codes) {
  const warnings = w.h.logs.map(line => JSON.parse(line)).filter(entry => entry.event === 'purchase_recovery_lane_unreadable');
  assert.deepEqual(warnings.map(({ level, operationId, cause }) => [level, operationId, cause]), codes.map(code => ['warn', order.id, code]));
}

async function cancelWorld(t, inject) {
  let armed = true;
  const purchaseClientNamespace = {
    ...installedClient,
    createPurchaseService(options) {
      const service = installedClient.createPurchaseService(options);
      return {
        ...service,
        async cancel(args) {
          const answer = await service.cancel(args);
          if (armed) {
            armed = false;
            return inject(w.h.app, answer) ?? answer;
          }
          return answer;
        },
      };
    },
  };
  const w = await declinedPaymentWorld(t, { appOptions: { purchaseClientNamespace } });
  return w;
}

async function heldWithLease(t, inject, expected) {
  const w = await cancelWorld(t, inject), order = await w.handedOut('first');
  assert.equal((await w.pay(order, { last: 'signature' })).refused, null);
  assert.equal((await w.report(order, 'upstream_unavailable')).status, 'payment_uncertain');
  const seen = w.seen();
  await assertHeld(w, order, expected?.(order));
  assertWarning(w, order, 'read_unavailable');
  assert.equal(w.laneOfApp(order), 'signed');
  const { content, structuredContent } = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: order.id });
  assert.deepEqual(structuredContent, { operationId: order.id, status: 'payment_uncertain', cancelled: false });
  assert.deepEqual(content.map(item => item.text), [leaseMessage(order.id)]);
  assert.deepEqual(w.events(order, 'cancelled'), []);
  assert.deepEqual(w.seen(), seen);
}

function unreadable() {
  throw Object.assign(new Error('store detail'), { code: 'read_unavailable' });
}

test('one unavailable lane read keeps the payment held and the next cancel reports its lease', async t => {
  await heldWithLease(t, ({ db }) => {
    const prepare = db.prepare;
    const read = t.mock.method(db, 'prepare', function (sql, ...args) {
      if (sql.includes('FROM signed_relay_grants WHERE operation_id=? AND kind=?')) {
        read.mock.restore();
        unreadable();
      }
      return prepare.call(this, sql, ...args);
    });
  });
});

test('one unavailable coordinate read keeps the payment held and the next cancel reports its lease', async t => {
  await heldWithLease(t, ({ services }) => {
    t.mock.method(services.coordinates, 'get', unreadable, { times: 1 });
  });
});

test('a repeated operation read keeps the payment held and reports the lease and the other wallet release', async t => {
  const walletRelease = { state: 'free', purchaseId: 'pur_ended' };
  await heldWithLease(t, ({ services }, answer) => {
    t.mock.method(services.ops, 'get', unreadable, { times: 1 });
    return { ...answer, walletRelease };
  }, order => ({ walletRelease, message: leaseMessage(order.id) }));
});

test('a repeated operation read keeps the client message for a reported payment hash', async t => {
  const hash = 'a'.repeat(64), message = 'Read back the reported payment.';
  const w = await cancelWorld(t, ({ services }, answer) => {
    assert.equal(services.coordinates.reportHash(answer.operation.id, hash), true);
    t.mock.method(services.ops, 'get', unreadable, { times: 1 });
    return { ...answer, message };
  });
  const order = await w.handedOut('first');
  assert.equal((await w.pay(order, { last: 'signature' })).refused, null);
  assert.equal((await w.report(order, 'upstream_unavailable')).status, 'payment_uncertain');
  const seen = w.seen();
  const answer = await w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: order.id });
  assert.deepEqual([answer.cancelled, answer.operation.status, answer.message], [false, 'payment_uncertain', message]);
  assertWarning(w, order, 'read_unavailable');
  assert.equal(w.coordinates(order).reportedTxHash, hash);
  assert.equal(w.events(order, 'payment_uncertain').length, 1);
  assert.deepEqual(w.events(order, 'cancelled'), []);
  assert.deepEqual(w.seen(), seen);
});

test('two unavailable operation reads warn once with an unknown numeric code and propagate the second error', async t => {
  const second = new Error('second read'), reads = [];
  const w = await cancelWorld(t, ({ services }) => {
    t.mock.method(services.ops, 'get', (...args) => {
      reads.push(args);
      throw reads.length === 1 ? Object.assign(new Error('first read'), { code: 123 }) : second;
    }, { times: 2 });
  });
  const order = await w.handedOut('first'), { accountId } = w.buyer;
  assert.equal((await w.pay(order, { last: 'signature' })).refused, null);
  const seen = w.seen();
  await assert.rejects(w.h.app.services.purchases.cancel({ accountId, operationId: order.id }), error => error === second);
  assert.deepEqual(reads, [[accountId, order.id], [accountId, order.id]]);
  assert.equal(w.status(order), 'payment_handoff');
  assert.deepEqual(w.events(order, 'cancelled'), []);
  assert.deepEqual(w.seen(), seen);
  assertWarning(w, order, 'unknown');
});

test('a handoff with unreadable coordinates becomes uncertain once and logs unknown for long and missing codes', async t => {
  const w = await cancelWorld(t, ({ services }) => {
    t.mock.method(services.ops, 'get', () => { throw Object.assign(new Error(), { code: 'a'.repeat(65) }); }, { times: 1 });
    t.mock.method(services.coordinates, 'get', () => { throw new Error(); }, { times: 1 });
  });
  const order = await w.handedOut('first');
  assert.equal((await w.pay(order, { last: 'signature' })).refused, null);
  assert.equal(w.status(order), 'payment_handoff');
  await assertHeld(w, order);
  assertWarning(w, order, 'unknown', 'unknown');
});

test('a repeated operation read reports the saved cancellation and logs unknown for a code containing spaces', async t => {
  const w = await cancelWorld(t, ({ services }, answer) => {
    assert.equal(answer.cancelled, true);
    t.mock.method(services.ops, 'get', () => { throw Object.assign(new Error(), { code: 'read interrupted' }); }, { times: 1 });
    return { operation: { ...answer.operation, status: 'payment_handoff' }, cancelled: false, message: 'Payment pending.' };
  });
  const order = await w.handedOut('first');
  await w.pay(order, { fails: { step: 'dialog', code: 'user_rejected' } });
  assert.equal((await w.report(order, 'user_rejected')).status, 'payment_handoff');
  const seen = w.seen();
  const answer = await w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: order.id });
  assert.deepEqual([answer.cancelled, answer.operation.status, answer.message], [true, 'cancelled', `Already cancelled: ${order.id}.`]);
  assert.equal(w.events(order, 'cancelled').length, 1);
  assert.deepEqual(w.events(order, 'payment_uncertain'), []);
  assert.deepEqual(w.seen(), seen);
  assertWarning(w, order, 'unknown');
});
