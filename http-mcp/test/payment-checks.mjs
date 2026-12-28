import './helpers/lift-purchase-hold.mjs';
import assert from 'node:assert/strict';
import { separateConnections } from './fixtures/purchase-record.mjs';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { pageWallet } = await import('./helpers/page-wallet.mjs');

separateConnections();

export const UNKNOWN = /Payment status: unknown\. Do not pay again\./;
// What no text may say about a payment that nobody has read back yet.
export const DECIDED = /\bpaid\b|payment (?:was |is )?(?:refused|rejected|failed)|nothing was paid|settled/i;
export const NOTHING_SENT = { dialogs: 0, signatures: 0, bindings: [], nodeCalls: { confirmTx: 0, broadcastTx: 0 }, ledger: [] };
export const unresolved = ({ id }) => (error) => error.code === 'unresolved_payment' && error.details.operationId === id;

// What this payment left outside the server. The Agreement CREATE of the purchase went to the node before the page's wallet opened,
// and the wallet's closing `release` signs and sends nothing.
export const left = (w, p) => ({ dialogs: p.dialogs(), signatures: p.signatures(), bindings: p.bindings().filter(({ phase }) => phase !== 'release').map(({ phase, status }) => [phase, status]), nodeCalls: p.nodeCalls(), ledger: w.ledger().map(({ hash }) => hash) });
export const sentOnce = (hash) => ({ dialogs: 1, signatures: 1, bindings: [['bind', 200], ['signature', 200], ['broadcast', 200]], nodeCalls: { confirmTx: 1, broadcastTx: 1 }, ledger: hash ? [hash] : [] });

export async function world(t) {
  const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), p = await pageWallet(w);
  return { w, p, order };
}

// Like the purchase page, join the same read when the report answers before its check finishes.
export async function paymentReadback(w, order, answer) {
  let view = await answer;
  for (let poll = 0; view.poll?.pending; poll++) {
    assert.ok(poll < 10, 'the payment check finished');
    assert.deepEqual(view.poll, { pending: true, afterMs: 1000 });
    assert.equal(view.status, 'broadcast_reported');
    assert.doesNotMatch(String(view.paymentStatus ?? ''), DECIDED);
    assert.equal(view.payload ?? null, null);
    assert.ok(view.evidence.reportedTxHash);
    assert.equal(view.evidence.reportedTxHash, w.coordinates(order).reportedTxHash);
    view = await w.recheck(order);
  }
  return view;
}

// After a restart the purchase stays on hold: no payment is handed out and no lane is read for one. Once a wallet request signed
// the payment's grant (`signed`), and while the grants cannot be read (`unreadable`), the handout is refused for that before the
// hold is asked. A cancelled purchase goes straight to the restart hold.
export async function assertHeldActions(w, order, { signed = false, unreadable = false } = {}) {
  const held = [409, 'recovery_held'], handoff = unreadable ? [403, 'relay_access_denied'] : signed ? [409, 'signed_relay_recovery_unavailable'] : held;
  for (const [action, expected] of [['handoff', handoff], ['native-payment/lane', held]]) {
    const before = await w.saved();
    const { status, body } = await w.route(order, action);
    assert.deepEqual([status, body.error, body.payload ?? null], [...expected, null], action);
    assert.equal(Object.hasOwn(body, 'payload'), false, action);
    assert.deepEqual(await w.saved(), before, action);
  }
}

// Both status tools name `status` and an open outcome, and claim nothing about the payment.
export async function assertShownUnknown(w, order, status) {
  const read = await w.statusTools(order);
  assert.deepEqual(Object.values(read).map((answer) => answer.status), [status, status]);
  for (const [name, { text }] of Object.entries(read)) assert.doesNotMatch(text, DECIDED, name);
  assert.match(read.verify_deal.text, UNKNOWN);
}
