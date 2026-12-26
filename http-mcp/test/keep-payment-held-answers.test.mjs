// Answers of cancel when a payment stays held, hits an unproven cancel trigger with a recorded signature lease,
// or changes status between the client call and the store lock.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as installedClient from '@kynesyslabs/dacs-client';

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
  await w.pay(a, { fails: { step: 'dialog', code: 'user_rejected' } });
  await w.report(a, 'user_rejected');
  db.prepare("UPDATE signed_relay_grants SET lane_stage = 'signed', first_signed_phase = 'signature', signed_at = ?, approved_hash = ?, lease_hash = ? WHERE operation_id = ? AND kind = 'pay'")
    .run(Date.now(), coords.payloadHash, 'a'.repeat(64), a.id);
  const grant = db.prepare("SELECT lease_hash, confirmed_hash, lane_stage FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'").get(a.id);
  assert.ok(grant?.lease_hash && grant.confirmed_hash === null && grant.lane_stage === 'signed');
  // Raise the unproven-cancel trigger from inside the cancel write while a signature lease is already recorded.
  db.exec("CREATE TEMP TRIGGER test_unproven BEFORE UPDATE ON operations WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'native_payment_cancel_unproven'); END");
  trigger = true;
  const answer = await cancelTool(w, a);
  assert.deepEqual(refusals, [{ code: 'ERR_SQLITE_ERROR', errcode: 1811, message: 'native_payment_cancel_unproven' }]);
  assert.deepEqual([answer.isError, answer.status, answer.cancelled], [false, 'payment_uncertain', false]);
  assert.equal(answer.text, `Not cancelled: the wallet may already have started signing or sending this payment, so it may be on its way. ${a.id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`);
  db.exec('DROP TRIGGER temp.test_unproven');
  assert.equal(w.status(a), 'payment_uncertain');
  await assert.rejects(w.prepare('next'), { code: 'unresolved_payment', details: { operationId: a.id, status: 'payment_uncertain' } });
});

test('a payment that finishes before the hold lock returns a clean answer with the final status', async (t) => {
  let inject = null;
  const purchaseClientNamespace = {
    ...installedClient,
    createPurchaseService(options) {
      const service = installedClient.createPurchaseService(options);
      return {
        ...service,
        async cancel(args) {
          if (!inject) return service.cancel(args);
          const transition = inject;
          inject = null;
          const stale = options.ops.get(args.accountId, args.operationId);
          transition(stale);
          return { operation: stale, cancelled: false, extraField: 'stale', message: 'stale message' };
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
});
