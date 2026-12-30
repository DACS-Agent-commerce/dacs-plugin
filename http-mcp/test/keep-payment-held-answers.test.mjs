// Answers of cancel when a payment stays held, hits an unproven cancel trigger with a recorded signature lease,
// or changes status between the client call and the store lock.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as installedClient from '@kynesyslabs/dacs-client';

const { createLeaseReturn } = await import('../src/wallet/lease-return.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');

async function cancelTool(w, { id }) {
  const { isError, content, structuredContent } = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: id });
  return { isError: isError === true, status: structuredContent?.status, cancelled: structuredContent?.cancelled,
    walletRelease: structuredContent?.walletRelease, text: content.map(({ text }) => text).join('\n') };
}

test('an unproven cancel refusal on a payment with a recorded signature lease reports the lease guidance', async (t) => {
  const refusals = [];
  let trigger = false, db = null;
  const purchaseClientNamespace = {
    ...installedClient,
    createPurchaseService(options) {
      const service = installedClient.createPurchaseService(options);
      return {
        ...service,
        async cancel(args) {
          try {
            if (trigger) {
              trigger = false;
              db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(args.operationId);
            }
            return await service.cancel(args);
          } catch (error) {
            refusals.push({ code: error?.code, errcode: error?.errcode, message: error?.message });
            throw error;
          }
        },
      };
    },
  };
  const w = await declinedPaymentWorld(t, { appOptions: { purchaseClientNamespace } }), a = await w.handedOut('first');
  db = w.h.app.db;
  const coords = w.coordinates(a);
  // The wallet's own requests save the lease, and the wallet stops before it confirms.
  await w.pay(a, { fails: { step: 'signature', code: 'user_rejected' } });
  await w.report(a, 'user_rejected');
  const grant = db.prepare("SELECT approved_hash, lease_hash, confirmed_hash, lane_stage FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'").get(a.id);
  assert.ok(grant?.lease_hash && grant.confirmed_hash === null && grant.lane_stage === 'signed' && grant.approved_hash === coords.payloadHash);
  // Raise the unproven-cancel trigger from inside the cancel write while a signature lease is already recorded.
  db.exec("CREATE TEMP TRIGGER test_unproven BEFORE UPDATE ON operations WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'native_payment_cancel_unproven'); END");
  trigger = true;
  const answer = await cancelTool(w, a);
  assert.deepEqual(refusals, [{ code: 'ERR_SQLITE_ERROR', errcode: 1811, message: 'native_payment_cancel_unproven' }]);
  assert.deepEqual([answer.isError, answer.status, answer.cancelled], [false, 'payment_uncertain', false]);
  assert.equal(answer.text, `Not cancelled: the wallet may already have started signing or sending this payment, so it may be on its way. ${a.id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`);

  const returns = createLeaseReturn({ db, giveBackLease: async () => ({ ended: true }) });
  const lane = { accountId: w.buyer.accountId, operationId: a.id, kind: 'pay' };
  const savedTimes = () => db.prepare("SELECT given_back_at, lease_ended_at FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'").get(a.id);
  assert.deepEqual(returns.giveBack(lane), { givenBack: true });
  const pending = savedTimes();
  assert.ok(pending.given_back_at > 0 && pending.lease_ended_at === null);
  trigger = true;
  assert.deepEqual(await cancelTool(w, a), answer, 'the client still holds the lease');
  assert.deepEqual(savedTimes(), pending);
  assert.equal(w.events(a, 'cancelled').length, 0);
  assert.deepEqual(await returns.endLease(lane), { ended: true });
  const returned = savedTimes();
  assert.equal(returned.given_back_at, pending.given_back_at);
  assert.ok(returned.lease_ended_at >= pending.given_back_at);
  trigger = true;
  assert.deepEqual(await cancelTool(w, a), { ...answer,
    text: `Not cancelled: nothing shows that this payment was never sent. ${a.id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.` });
  assert.deepEqual(savedTimes(), returned);
  assert.deepEqual(refusals.map(item => item.message), Array(3).fill('native_payment_cancel_unproven'));
  assert.equal(w.events(a, 'cancelled').length, 0);
  db.exec('DROP TRIGGER temp.test_unproven');
  assert.equal(w.status(a), 'payment_uncertain');
  await assert.rejects(w.prepare('next'), { code: 'unresolved_payment', details: { operationId: a.id, status: 'payment_uncertain',
    openPaidOrders: [{ operationId: a.id, listingId: 'fixture-report', version: 1, payment: 'unknown', paidAt: null, txHash: null }] } });
});

test('a payment that finishes before the hold lock returns a clean answer with the final status', async (t) => {
  let inject = null, extra = {};
  const purchaseClientNamespace = {
    ...installedClient,
    createPurchaseService(options) {
      const service = installedClient.createPurchaseService(options);
      return {
        ...service,
        async cancel(args) {
          if (!inject) return service.cancel(args);
          const transition = inject, fields = extra;
          inject = null;
          extra = {};
          const stale = options.ops.get(args.accountId, args.operationId);
          transition(stale);
          return { operation: stale, cancelled: false, extraField: 'stale', message: 'stale message', ...fields };
        },
      };
    },
  };
  const w = await declinedPaymentWorld(t, { appOptions: { purchaseClientNamespace } });
  const ops = w.h.app.services.ops;

  const cancelled = await w.handedOut('first');
  inject = (op) => ops.transition(op.id, op.status, 'cancelled', { data: { reason: 'concurrent cancel' } });
  const afterCancel = await w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: cancelled.id });
  assert.deepEqual(Object.keys(afterCancel).sort(), ['cancelled', 'message', 'operation']);
  assert.deepEqual([afterCancel.cancelled, afterCancel.operation.status, afterCancel.message],
    [true, 'cancelled', `Already cancelled: ${cancelled.id}.`]);

  const settled = await w.handedOut('second');
  inject = (op) => ops.transition(op.id, op.status, 'settled_verified', { data: { reason: 'concurrent settlement' } });
  const afterSettle = await w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: settled.id });
  assert.deepEqual(Object.keys(afterSettle).sort(), ['cancelled', 'operation']);
  assert.deepEqual([afterSettle.cancelled, afterSettle.operation.status], [false, 'settled_verified']);

  const releasedCancel = await w.handedOut('third');
  const cancelRelease = { state: 'free', purchaseId: releasedCancel.id };
  inject = (op) => ops.transition(op.id, op.status, 'cancelled', { data: { reason: 'concurrent cancel with release' } });
  extra = { walletRelease: cancelRelease };
  const afterCancelRelease = await w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: releasedCancel.id });
  assert.deepEqual(Object.keys(afterCancelRelease).sort(), ['cancelled', 'message', 'operation', 'walletRelease']);
  assert.deepEqual([afterCancelRelease.cancelled, afterCancelRelease.operation.status, afterCancelRelease.message, afterCancelRelease.walletRelease],
    [true, 'cancelled', `Already cancelled: ${releasedCancel.id}.`, cancelRelease]);

  const releasedSettle = await w.handedOut('fourth');
  const settleRelease = { state: 'free', purchaseId: releasedSettle.id };
  inject = (op) => ops.transition(op.id, op.status, 'settled_verified', { data: { reason: 'concurrent settlement with release' } });
  extra = { walletRelease: settleRelease };
  const afterSettleRelease = await w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: releasedSettle.id });
  assert.deepEqual(Object.keys(afterSettleRelease).sort(), ['cancelled', 'operation', 'walletRelease']);
  assert.deepEqual([afterSettleRelease.cancelled, afterSettleRelease.operation.status, afterSettleRelease.walletRelease],
    [false, 'settled_verified', settleRelease]);
});

test('unreadable coordinate or relay records during cancel keep the payment held without throwing', async (t) => {
  const keptText = id => `Not cancelled: nothing shows that this payment was never sent. ${id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`;
  for (const [name, table, renamed] of [
    ['unreadable coordinates', 'write_coordinates', 'unreadable_coordinates'],
    ['unreadable relay grants', 'signed_relay_grants', 'unreadable_grants'],
  ]) {
    await t.test(name, async (t) => {
      let onCancel = null, db = null;
      const purchaseClientNamespace = {
        ...installedClient,
        createPurchaseService(options) {
          const service = installedClient.createPurchaseService(options);
          return {
            ...service,
            async cancel(args) {
              if (!onCancel) return service.cancel(args);
              const run = onCancel;
              onCancel = null;
              const stale = options.ops.get(args.accountId, args.operationId);
              run();
              return { operation: stale, cancelled: false, message: 'stale message' };
            },
          };
        },
      };
      const w = await declinedPaymentWorld(t, { appOptions: { purchaseClientNamespace } });
      db = w.h.app.db;
      const rename = (from, to) => db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
      const payment = await w.handedOut('first');
      onCancel = () => rename(table, renamed);
      try {
        const answer = await w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: payment.id });
        assert.deepEqual([answer.operation.status, answer.cancelled, answer.message], ['payment_uncertain', false, keptText(payment.id)]);
      } finally {
        rename(renamed, table);
      }
      assert.equal(w.status(payment), 'payment_uncertain');
    });
  }
});
