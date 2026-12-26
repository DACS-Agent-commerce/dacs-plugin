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
  assert.match(view.evidence.protocol.next, /Check again on this page to go on with the delivery\./);
  const click = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token });
  assert.deepEqual([click.status, p.deliveries.length], [200, 2], JSON.stringify(click.body));

  const chat = (await toolRaw(p.w.h, p.buyer.user, 'get_purchase_status', { operationId: p.operationId })).structuredContent;
  assert.equal(chat.next, `${deliveryOpenText(p.operationId, { place: 'on the purchase page' })} ${NODE_CHANGED_SENTENCE}`);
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
