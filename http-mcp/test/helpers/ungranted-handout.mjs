// Payments in the world of declined-payment-world.mjs that reach their handout on another way than its own `handedOut`, and what
// the purchase page and the chat then say.
//
// Import ./lift-purchase-hold.mjs before this module.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PURPOSES } from '../../src/wallet/challenges.mjs';
import { transaction } from '../../src/store/database.mjs';
import { tokenFrom, toolRaw } from './flows.mjs';
import { portalHarness } from './portal-auto-harness.mjs';
import { postJson } from './switch-on-world.mjs';

const { buildNativeTransferPayload } = await import(new URL('./dacs/wallet-transactions.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const KILL_CHILD = fileURLToPath(new URL('./handoff-kill-child.mjs', import.meta.url));

export const HELD = { cancelled: false, status: 'payment_uncertain' };
export const FREED = { cancelled: true, status: 'cancelled' };
export const unresolved = ({ id }) => (error) => error.code === 'unresolved_payment' && error.details.operationId === id;
export const UNKNOWN_TEXT = (id, place = 'This page') =>
  `It is not known whether your wallet signed or sent this payment. The purchase stays held. Do not start or pay it a second time. Keep your order number: ${id}. ${place} shows the result once the server finds it on the chain.`;

/**
 * Prepares a purchase and saves its approval with `status`. With 'payment_handoff' its payment is handed out too, on a way that
 * saves neither a mark nor a grant.
 */
export async function handOutWithoutGrant(w, key, { status = 'payment_handoff' } = {}) {
  const { operation: { id }, approvalUrl } = await w.prepare(key);
  const { ops, coordinates, challenges } = w.h.app.services, { db } = w.h.app;
  const { accountId, user: { wallet } } = w.buyer, { address } = wallet;
  const { terms, termsHash } = ops.get(accountId, id);
  const nonceFence = 0, expectedNonce = 1;
  const payload = buildNativeTransferPayload({
    from: address, to: terms.seller.payee, amountOs: terms.price.amountOs,
    nonce: expectedNonce, timestamp: Date.now(), encoding: w.h.config.demAmountEncoding,
  });
  const { challengeId, message } = challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address, accountId, binding: { operation: id } });
  const signature = wallet.signHex(message);
  transaction(db, () => {
    challenges.verifyAndConsume({ challengeId, purpose: PURPOSES.APPROVE_PURCHASE, expectedBinding: { operation: id }, signature, consumedBy: id });
    db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?)').run(`approval-${id}`, id, challengeId, address, termsHash, signature, new Date().toISOString());
    if (status === 'payment_handoff') {
      const { payloadHash } = coordinates.save({
        operationId: id, kind: 'dem-transfer', network: terms.network, from: address,
        nonceFence, expectedNonce, target: terms.seller.payee, amountOs: terms.price.amountOs, payload,
      });
      ops.transition(id, 'agreement_pending', 'payment_handoff', { data: { nonceFence, expectedNonce, payloadHash } });
    } else {
      ops.transition(id, 'agreement_pending', status, { data: {} });
    }
  });
  return { id, token: tokenFrom(approvalUrl), payload, nonceFence, expectedNonce };
}

/**
 * Asks for the handoff of `order` in another server process over the same database (see handoff-kill-child.mjs). With `stop` that
 * process ends itself by SIGKILL at this point; without it, resolves its answer `{ status, body }`.
 */
export async function handoffInChild(t, w, order, { stop = null, granted = true } = {}) {
  const input = { path: w.h.app.db.location(), order, at: Date.now(), stop, granted };
  const child = spawn(process.execPath, [KILL_CHILD, JSON.stringify(input)], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(exited, stop ? { code: null, signal: 'SIGKILL' } : { code: 0, signal: null }, `stdout=${stdout} stderr=${stderr}`);
  if (!stop) return JSON.parse(stdout);
  assert.equal(stdout, `${stop}\n`);
}

/** Every pay grant and every relay capability of `order` in the app's database. */
export function relayRows(w, { id }) {
  const count = (sql) => w.h.app.db.prepare(sql).get(id).n;
  return { grants: count("SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id=? AND kind='pay'"), capabilities: count('SELECT count(*) AS n FROM relay_capabilities WHERE operation_id=?') };
}

/** What `/view`, the freshly loaded purchase page and the chat's status say about `order`. */
export async function readPage(w, order) {
  const view = await postJson(w.h, `/portal/api/purchase/${order.id}/view`, { token: order.token });
  assert.equal(view.status, 200, JSON.stringify(view.body));
  const page = portalHarness(null, null, { auto: false, token: order.token, transport: (path, options) => fetch(w.h.origin + path, options) });
  await page.start(order.id);
  const flow = page.document.getElementById('flow');
  const chat = await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: order.id });
  assert.ok(!chat.isError, JSON.stringify(chat.content));
  return {
    view: view.body,
    text: flow.text,
    buttons: flow.querySelectorAll('button').map((b) => b.text),
    chat: { ...chat.structuredContent, text: chat.content.map((p) => p.text).join('\n') },
  };
}

export function assertPageHeldUnknown(read, id, expectedStatus) {
  assert.equal(read.view.status, expectedStatus);
  assert.equal(read.view.evidence.outcomeUnknown, true);
  assert.equal(read.view.evidence.next, UNKNOWN_TEXT(id, 'This page'));
  assert.equal(read.view.canDecline, undefined);
  assert.ok(read.text.includes(UNKNOWN_TEXT(id, 'This page')), read.text);
  assert.deepEqual(read.buttons, ['Re-check DACS steps'], 'page offers no payment, approval or decline action');
  assert.doesNotMatch(read.text, /nothing was paid|nothing was sent|did not make this payment|send payment|approve exact terms/i);
  assert.equal(read.chat.status, expectedStatus);
  assert.ok(read.chat.next.includes(UNKNOWN_TEXT(id, 'The purchase page')), read.chat.next);
  assert.doesNotMatch(read.chat.text, /nothing was paid|nothing was sent|did not make this payment/i);
}
