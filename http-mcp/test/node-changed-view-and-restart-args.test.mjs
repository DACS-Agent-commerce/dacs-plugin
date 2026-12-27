// Portal view exposes nodeChanged with the same readback-only sentence as chat beside the text of a paid purchase, whose click passes,
// and createRestartCheck throws TypeError immediately unless both paused and stopped are functions.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const { paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { postJson, recoveryRow } = await import('./helpers/switch-on-world.mjs');
const { deliveryOpenText } = await import('../src/sdk/purchase-refusals.mjs');
const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');

const NODE_CHANGED_SENTENCE = "This purchase is only read back, because the server's node or its settings were changed. Do not pay again.";

test('portal purchaseView exposes nodeChanged and says the same readback-only sentence as chat after the text of the paid purchase, whose click is not refused', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { db, services } = p.w.h.app;
  const rec = recoveryRow(p.w.h, p.operationId);
  const names = Object.keys(rec);
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(p.operationId);
  db.prepare(`INSERT INTO purchase_session_recovery (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...Object.values({ ...rec, startup_binding_digest: '0'.repeat(64) }));

  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.length > 0);
  const token = services.ops.handoffTokenFor(p.operationId);
  const res = await fetch(`${p.w.h.origin}/portal/api/purchase/${p.operationId}/view`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  const view = await res.json();
  assert.equal(res.status, 200);
  assert.equal(view.nodeChanged, true);
  assert.equal(view.evidence.protocol.next, `${deliveryOpenText(p.operationId)} ${NODE_CHANGED_SENTENCE}`);
  // The text offers the check of the delivery, and that click passes.
  assert.match(view.evidence.protocol.next, /Check again on this page to read the delivery status\. A check may resume delivery only while this server can still report your payment to the seller\. If that access has ended, the seller must finish the delivery\./);
  const click = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token });
  assert.deepEqual([click.status, p.deliveries.length], [200, 2], JSON.stringify(click.body));

  const chat = (await toolRaw(p.w.h, p.buyer.user, 'get_purchase_status', { operationId: p.operationId })).structuredContent;
  assert.equal(chat.next, `${deliveryOpenText(p.operationId, { place: 'on the purchase page' })} ${NODE_CHANGED_SENTENCE}`);

  const unproven = "The server's node did not prove its network, so nothing was checked. Do not pay again.";
  const { listingId, version, seller, idempotencyKey, protocol } = p.w.prepareArgs(p.buyer);
  const verify = () => toolRaw(p.w.h, p.buyer.user, 'verify_deal', { operationId: p.operationId });
  const again = () => toolRaw(p.w.h, p.buyer.user, 'prepare_purchase', { listingId, version, seller, idempotencyKey, protocol });
  const once = (result, sentence) => {
    assert.equal(result.isError, undefined, result.content[0].text);
    for (const text of [result.structuredContent.next, result.content[0].text]) assert.equal(text.split(sentence).length, 2, text);
  };
  await t.test('a repeated prepare explains the changed node', async () => {
    const repeated = await again();
    once(repeated, NODE_CHANGED_SENTENCE);
    assert.deepEqual([repeated.structuredContent.operationId, repeated.structuredContent.created], [p.operationId, false]);
  });
  await t.test('the saved purchase check explains the changed node', async () => {
    once(await verify(), NODE_CHANGED_SENTENCE);
  });

  const { chainIdentity } = p.node;
  p.node.chainIdentity = 'f'.repeat(64);
  const refused = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token });
  assert.deepEqual([refused.status, refused.body.verification?.outcome, p.deliveries.length], [200, 'chain_unproven', 2]);
  await t.test('the page names the result of the network check', () => {
    assert.equal(refused.body.paymentStatus, unproven);
  });
  await t.test('chat names the result of the network check until the next successful check', async () => {
    once(await verify(), unproven);
    once(await toolRaw(p.w.h, p.buyer.user, 'get_purchase_status', { operationId: p.operationId }), unproven);
    p.node.chainIdentity = chainIdentity;
    assert.equal((await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token })).status, 200);
    const checked = await verify();
    once(checked, NODE_CHANGED_SENTENCE);
    assert.equal(checked.content[0].text.includes(unproven), false);
  });
});

test('createRestartCheck throws TypeError unless both paused and stopped are functions', () => {
  const base = {
    parts: { chain: {}, openSource: async () => {}, verifyDealOver: () => {}, pathHeld: () => false },
    db: { prepare: () => ({ get: () => null, all: () => [], run: () => {} }) },
    ops: {},
    coordinates: {},
    journal: {},
    held: new Map(),
    deliver: async () => {},
    now: Date.now,
  };
  assert.throws(() => createRestartCheck(base), TypeError, 'both missing');
  assert.throws(() => createRestartCheck({ ...base, paused: () => false }), TypeError, 'stopped missing');
  assert.throws(() => createRestartCheck({ ...base, stopped: () => false }), TypeError, 'paused missing');
  assert.throws(() => createRestartCheck({ ...base, paused: true, stopped: () => false }), TypeError, 'paused not a function');
  assert.throws(() => createRestartCheck({ ...base, paused: () => false, stopped: false }), TypeError, 'stopped not a function');
});
