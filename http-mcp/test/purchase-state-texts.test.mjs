// What the purchase page and the chat say of a purchase whose node was changed or that is paused. The sentence about the node stands
// beside the text of the state. The text of a pause follows the status that is shown and says when a stop is on.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const installedClient = await import('@kynesyslabs/dacs-client');
const { toolRaw } = await import('./helpers/flows.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { stopFile } = await import('./helpers/node-change-world.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { postJson, recoveryRow } = await import('./helpers/switch-on-world.mjs');
const { NODE_CHANGED_TEXT, paymentOutcomeUnknownText } = await import('../src/sdk/purchase-refusals.mjs');

const PAUSED = 'This purchase is paused and cannot go on by itself; no wallet fetched its Agreement request and no payment was handed out, so ';
const STOPPED = `${PAUSED}open its page to check where it stands and do not pay again; this server has stopped purchase steps for now. When writes resume, check the purchase page again.`;

/** Saves the recovery row of `id` with another startup binding, as a start with another node finds it. */
function otherBinding(h, id) {
  const row = { ...recoveryRow(h, id), startup_binding_digest: '0'.repeat(64) }, names = Object.keys(row);
  h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(id);
  h.app.db.prepare(`INSERT INTO purchase_session_recovery (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
}
/** The page and the chat of purchase `id` of `buyer`. */
async function shown(h, buyer, id) {
  const token = h.app.services.ops.handoffTokenFor(id), { status, body } = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
  assert.equal(status, 200, JSON.stringify(body));
  return { page: body, chat: (await toolRaw(h, buyer.user, 'get_purchase_status', { operationId: id })).structuredContent };
}
/** An app with one prepared purchase. */
async function prepared(t) {
  const w = await admittedSessionWorld(t, { settings: { portalAutoAdvance: 'off' } }), buyer = await w.linkBuyer(), { prepared: { id } } = await w.openSession(buyer);
  return { w, buyer, id, texts: () => shown(w.h, buyer, id), pause: () => w.h.app.services.stopGuard.commitObservation({ operationId: id, route: 'intent/sign', cause: 'stopped' }) };
}

test('the sentence about a changed node follows the text of a purchase that is not paid, and of one whose payment is unknown', async (t) => {
  // The page's own text of a purchase that is held after a restart, and the chat's of the same purchase before it.
  const p = await prepared(t), { chat: before } = await p.texts();
  await p.w.restart();
  const own = (await p.texts()).page.evidence.protocol.next;
  assert.ok(own && !own.includes(NODE_CHANGED_TEXT));
  otherBinding(p.w.h, p.id);
  await p.w.restart();
  const { page, chat } = await p.texts();
  assert.deepEqual([page.nodeChanged, page.evidence.protocol.next, chat.next],
    [true, `${own} ${NODE_CHANGED_TEXT}`, `${before.next} ${NODE_CHANGED_TEXT}`]);

  // A payment that no saved copy proves stays unknown at the other node.
  const paid = await paidPurchase(t, { retained: false });
  otherBinding(paid.w.h, paid.operationId);
  await paid.w.restart();
  const unknown = await shown(paid.w.h, paid.buyer, paid.operationId), text = `${paymentOutcomeUnknownText(paid.operationId)} ${NODE_CHANGED_TEXT}`;
  assert.deepEqual([unknown.page.evidence.outcomeUnknown, unknown.page.evidence.next, unknown.chat.next], [true, text, text]);
});

test('a cancelled purchase that was never paid has no sentence about the node', async (t) => {
  const p = await prepared(t);
  assert.equal((await p.w.h.app.services.purchases.cancel({ accountId: p.buyer.accountId, operationId: p.id })).cancelled, true);
  await p.w.restart();
  const before = await p.texts();
  otherBinding(p.w.h, p.id);
  await p.w.restart();
  const { page, chat } = await p.texts();
  assert.deepEqual([page.status, page.nodeChanged, page.evidence.protocol.next, chat.recoveryHeld, chat.next],
    ['cancelled', undefined, before.page.evidence.protocol.next, true, before.chat.next]);
});

test('the text of a paused purchase offers no step while a stop is on', async (t) => {
  const p = await prepared(t), kill = stopFile(p.w.h);
  p.pause();
  const said = async () => { const { page, chat } = await p.texts(); return [page.evidence.protocol.next, chat.next]; };
  const open = `${PAUSED}open its page to continue or end it.`;
  assert.deepEqual(await said(), [open, open]);
  kill.put();
  assert.deepEqual(await said(), [STOPPED, STOPPED]);
  kill.remove();
  assert.deepEqual(await said(), [open, open]);
});

test('a cancelled pause names the next release attempt only when purchases and writes are available', async t => {
  const p = await prepared(t), kill = stopFile(p.w.h), { ops } = p.w.h.app.services;
  p.pause();
  ops.record(p.id, 'protocol_wallet_anchor_intent', {});
  ops.transition(p.id, 'agreement_pending', 'cancelled');
  const warning = 'This purchase was cancelled. Its wallet may still be locked. Do not send its request again.';
  const open = warning + ' Preparing another purchase in ChatGPT tries the release again.';
  const read = async () => {
    const { page: { evidence } } = await p.texts();
    assert.equal(evidence.protocol.next, evidence.next);
    return evidence.next;
  };
  assert.equal(await read(), open);
  kill.put();
  assert.equal(await read(), warning);
  kill.remove();
  assert.equal(await read(), open);
});

test('a paused purchase that is shown as expired has the text of an expired one', async (t) => {
  // Its Agreement request is saved and no wallet fetched it, so its saved status stays agreement_pending until its page is opened.
  // The installed client gives the status with the time in mind. With `asSaved` it gives the saved status.
  let asSaved = false;
  const purchaseClientNamespace = { ...installedClient, createPurchaseService(options) {
    const service = installedClient.createPurchaseService(options);
    return { ...service, status: (...of) => ({ ...service.status(...of), ...(asSaved ? { operation: options.ops.get(...of) } : {}) }) };
  } };
  const w = await startToDeliveryWorld(t, { appOptions: { purchaseClientNamespace } }), { id } = await w.issued('first'), { db, services } = w.h.app;
  db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString(), id);
  const ask = async () => (await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: id })).structuredContent, over = await ask();
  services.stopGuard.commitObservation({ operationId: id, route: 'intent/sign', cause: 'stopped' });
  const chat = await ask();
  asSaved = true;
  const saved = await ask();
  assert.deepEqual([services.purchases.status(w.buyer.accountId, id).operation.status, saved.status], ['agreement_pending', 'expired']);
  asSaved = false;
  assert.deepEqual(services.shownPurchase({ accountId: w.buyer.accountId, operationId: id, status: 'agreement_pending' }), { status: 'expired', held: false }, 'a closed status needs no text of a pause');
  const { page } = await shown(w.h, w.buyer, id);
  assert.deepEqual([page.status, chat.status, page.writesSuspended], ['expired', 'expired', true]);
  assert.equal(chat.next, over.next);
  assert.doesNotMatch(`${page.evidence.protocol.next} ${chat.next} ${saved.next}`, /paused/);
});

test('a paused purchase whose node was changed says both', async (t) => {
  const p = await prepared(t);
  p.pause();
  otherBinding(p.w.h, p.id);
  await p.w.restart();
  const { page, chat } = await p.texts(), text = `${PAUSED}open its page to check where it stands and do not pay again. ${NODE_CHANGED_TEXT}`;
  assert.deepEqual([page.evidence.protocol.next, chat.next], [text, text]);
});
