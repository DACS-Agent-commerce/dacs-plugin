// With the purchase client held, an open payment is shown as not known, on the page and in the chat. The client's own value
// `actionsAdmitted` decides it, and the mark is left out where saved records prove that the payment was not sent, is verified or
// is cancelled. Over the enabled app with the installed client.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const client = await import('@kynesyslabs/dacs-client');
const { setAdmission } = await import('./helpers/purchase-admission-double.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { paymentOutcomeUnknownText } = await import('../src/sdk/purchase-refusals.mjs');
const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');

const DECLINED = { fails: { step: 'dialog', code: 'user_rejected' } };
const chatNext = async (w, order) => (await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: order.id })).structuredContent.next;
/** What the page and the chat say about `order`: the page's mark, its not-sent member, and whether the chat says it is not known. */
const told = async (w, order) => {
  const { evidence, paymentNotSent } = await w.view(order);
  return { unknown: evidence.outcomeUnknown, notSent: paymentNotSent, chat: (await chatNext(w, order)).includes(paymentOutcomeUnknownText(order.id)) };
};
const UNKNOWN = { unknown: true, notSent: undefined, chat: true }, NOT_SENT = { unknown: undefined, notSent: true, chat: false }, PLAIN = { unknown: undefined, notSent: undefined, chat: false };

test('a payment that saved records prove as not sent keeps that answer with a held client, and only with that proof', async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first');
  setAdmission('held');
  assert.deepEqual(await told(w, order), UNKNOWN, 'handed out, and nothing says what the wallet did');
  setAdmission('testnet-tp1');
  await w.pay(order, DECLINED);
  await w.report(order, 'user_rejected');
  setAdmission('held');
  assert.deepEqual(await told(w, order), NOT_SENT);
  w.h.app.db.prepare("UPDATE signed_relay_grants SET issuer = 'claim' WHERE kind = 'pay' AND operation_id = ?").run(order.id);
  assert.deepEqual(await told(w, order), UNKNOWN, 'without the grant of the handout nothing proves it');
});

test('the value of the client decides the mark, whatever its status text says', async (t) => {
  for (const [payment_handoff, held, expected] of [
    ['TEST another text', true, UNKNOWN], [undefined, true, UNKNOWN], ['Purchase actions are held: TEST', false, PLAIN],
  ]) {
    const purchaseClientNamespace = { ...client, PURCHASE_STATUS_HELP: { ...client.PURCHASE_STATUS_HELP, payment_handoff } };
    const w = await declinedPaymentWorld(t, { appOptions: { purchaseClientNamespace } }), order = await w.handedOut('first');
    if (held) setAdmission('held');
    assert.deepEqual(await told(w, order), expected, `${payment_handoff}, held: ${held}`);
    setAdmission('testnet-tp1');
  }
});

test('a verified or a cancelled payment has no mark with a held client, also where the asked status is an older one', async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('first'), { services, db } = w.h.app;
  const shown = (status) => services.switchOn.shownPurchase({ accountId: w.buyer.accountId, operationId: order.id, status }).outcomeUnknown;
  setAdmission('held');
  assert.equal(shown('payment_handoff'), true);
  db.prepare('UPDATE write_coordinates SET verified_at = ? WHERE operation_id = ?').run(new Date().toISOString(), order.id);
  assert.equal(shown('payment_handoff'), undefined, 'verified');
  db.prepare('UPDATE write_coordinates SET verified_at = NULL WHERE operation_id = ?').run(order.id);
  assert.equal(shown('payment_handoff'), true);
  for (const status of ['settled_verified', 'cancelled']) {
    db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, order.id);
    assert.equal(shown('payment_handoff'), undefined, status);
  }
});

test('the chat does not say that a payment matches where it says that the outcome is not known', async (t) => {
  const match = { outcome: 'readback_only', observation: { status: 'included' }, termsMatch: true };
  const p = await paidPurchase(t, { client: { verifyDeal: async (read, request) => ({ ...await read(request), verification: match }) } });
  // The relay's record of this payment is known, so only the held client makes its outcome unknown.
  const relay = p.services().switchOn.relayAccess.mint({ operationId: p.operationId, phases: RELAY_PHASES });
  p.w.h.app.db.prepare(`INSERT INTO signed_relay_grants
    (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at)
    VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?)`)
    .run(relay.capabilityHash, p.operationId, p.accountId, p.wallet, p.signed.hash, Date.now(), Date.now() + 60_000);
  const verify = async () => {
    const { content: [{ text }], structuredContent } = await toolRaw(p.w.h, p.buyer.user, 'verify_deal', { operationId: p.operationId });
    return { unknown: structuredContent.next === paymentOutcomeUnknownText(p.operationId), matches: text.includes('This payment matches your purchase') };
  };
  assert.deepEqual(await verify(), { unknown: false, matches: true });
  setAdmission('held');
  assert.deepEqual(await verify(), { unknown: true, matches: false });
});
