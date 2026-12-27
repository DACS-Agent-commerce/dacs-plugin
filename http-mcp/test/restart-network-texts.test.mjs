// What the page and the chat say of a purchase at a changed node whose network is not proven, and what a check answers that a stop
// ends: the reason of a hold, beside a reading of the node, and for a payment that is still open.
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { deliveryOpenText } = await import('../src/sdk/purchase-refusals.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { recheckClick } = await import('./helpers/node-change-world.mjs');
const { paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');
const { Node, fakeDocument, flush } = await import('./helpers/portal-auto-dom.mjs');
const { postJson, recoveryRow } = await import('./helpers/switch-on-world.mjs');

const CHANGED = 'recovery_binding_changed', OTHER = 'f'.repeat(64);
const NODE_CHANGED = "This purchase is only read back, because the server's node or its settings were changed. Do not pay again.";
const UNPROVEN = "The server's node did not prove its network, so nothing was checked. Do not pay again.";
const UNPROVEN_BESIDE_READING = "The server's node did not prove its network at its last check. Do not pay again.";
const settings = { intentApproval: 'on', portalAutoAdvance: 'off' };

/** A purchase whose payment is out, saved with another startup binding, as a start with another node finds it. `leave()` names another chain. */
async function atChangedNode(t, options = {}) {
  const p = await paidPurchase(t, { settings, ...options }), { h } = p.w, id = p.operationId, { chainIdentity } = p.node;
  const row = { ...recoveryRow(h, id), startup_binding_digest: '0'.repeat(64) }, names = Object.keys(row);
  h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(id);
  h.app.db.prepare(`INSERT INTO purchase_session_recovery (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
  const say = async name => { const { structuredContent, content } = await toolRaw(h, p.buyer.user, name, { operationId: id }); return { next: structuredContent.next, text: content[0].text }; };
  return { p, h, id, say, leave() { p.node.chainIdentity = OTHER; }, back() { p.node.chainIdentity = chainIdentity; }, click: given => recheckClick(h, id, given),
    view: async () => (await postJson(h, `/portal/api/purchase/${id}/view`, { token: h.app.services.ops.handoffTokenFor(id) })).body };
}
const times = (text, sentence) => text.split(sentence).length - 1;

/** The text that the shipped page shows for `body`, the server's answer. */
async function pageText(t, body) {
  const document = fakeDocument(), window = new Node('window');
  window.demos = { request: assert.fail };
  const globals = { Node, document, window, location: { pathname: `/portal/purchase/${body.id}`, hash: '#t=tok' }, history: { replaceState() {} },
    sessionStorage: { setItem() {} }, localStorage: { getItem: () => null, removeItem() {} },
    fetch: async path => Response.json(path.endsWith('/profile') ? { writes: 'off' } : body) };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else Reflect.deleteProperty(globalThis, key); });
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  await import(`../public/portal/portal.js?network=${encodeURIComponent(t.name)}`);
  await flush();
  return document.getElementById('flow').children.map(node => node.textContent).join('\n');
}

test('the page of a paid purchase names the network that is not proven as the reason of its hold', async t => {
  const { p, id, leave, back, click, view } = await atChangedNode(t);
  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.length === 1);
  const paid = `${deliveryOpenText(id)} ${NODE_CHANGED}`;
  assert.equal((await view()).evidence.protocol.next, paid);

  leave();
  const refused = await click();
  assert.deepEqual([refused.status, refused.body.status, refused.body.verification?.outcome, refused.body.recoveryHeld], [200, 'settled_verified', 'chain_unproven', true]);
  for (const body of [refused.body, await view()]) assert.equal(body.evidence.protocol.next, `${paid} ${UNPROVEN}`);
  assert.equal(p.deliveries.length, 1);

  back();
  const { status, body } = await click();
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.evidence.protocol.next, paid);
  assert.equal(p.deliveries.length, 2);
  const shown = await pageText(t, refused.body);
  assert.deepEqual([times(shown, UNPROVEN), times(shown, NODE_CHANGED)], [1, 1], shown);
});

test('an open payment on an unproven network has an unknown status, and its page says why', async t => {
  const { p, leave, click } = await atChangedNode(t);
  assert.equal(await p.restart(leave), 'chain_unproven');
  const { status, body } = await click();
  assert.deepEqual([status, body.status, body.verification?.outcome, body.paymentStatus], [200, 'broadcast_reported', 'chain_unproven', `Payment status: unknown. ${UNPROVEN}`]);
  const shown = await pageText(t, body);
  assert.equal(times(shown, `Payment status: unknown. ${UNPROVEN}`), 1, shown);
  assert.deepEqual(p.deliveries, []);
});

test('the chat says that nothing was checked only without a reading of the node', async t => {
  let reading = null;
  const { p, leave, say } = await atChangedNode(t, { client: { verifyDeal: async (read, request) => {
    const result = await read(request);
    return reading ? { ...result, verification: { ...result.verification, ...reading } } : result;
  } } });
  assert.equal(await p.restart(leave), 'chain_unproven');
  // The node gives no answer to this read.
  const silent = await say('verify_deal');
  for (const text of [silent.next, silent.text]) assert.deepEqual([times(text, UNPROVEN), times(text, UNPROVEN_BESIDE_READING)], [1, 0], text);
  for (const status of ['included', 'pending', 'not-found']) {
    reading = { outcome: 'readback_only', observation: { status }, termsMatch: status === 'included' ? true : null };
    const fresh = await say('verify_deal');
    for (const text of [fresh.next, fresh.text]) {
      assert.doesNotMatch(text, /nothing was checked/, status);
      assert.deepEqual([times(text, NODE_CHANGED), times(text, UNPROVEN_BESIDE_READING)], [1, 1], text);
    }
  }
  const saved = await say('get_purchase_status');
  assert.deepEqual([times(saved.next, UNPROVEN), times(saved.next, UNPROVEN_BESIDE_READING)], [1, 0], saved.next);
});

/** The check over the app's own parts for the held purchase of `p`. `proof` runs while the node is asked for its chain. */
function checkOver(t, p, { proof, ...options }) {
  const { db, services } = p.w.h.app, base = services.switchOn.restartParts, held = new Map([[p.operationId, CHANGED]]), noted = [], asked = [];
  const openSource = async () => { const source = await base.openSource(); return { ...source, observeBinding: async given => { asked.push(p.operationId); return proof ? proof() : source.observeBinding(given); } }; };
  const check = createRestartCheck({ parts: { ...base, openSource, noteChainProof: (id, proven) => noted.push(proven) }, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held, deliver: async () => {}, now: Date.now, paused: () => false, stopped: () => false, ...options });
  t.after(() => check.close());
  return { check, held, noted, asked };
}

test('a check that a stop ends is answered as stopped, and says nothing about the network', async t => {
  const p = await paidPurchase(t), before = await p.state(), operation = () => p.services().ops.get(p.accountId, p.operationId);
  const cut = () => { stop = true; throw new Error('writes are stopped'); };
  let stop = true;
  const early = checkOver(t, p, { stopped: () => stop });
  assert.deepEqual([(await early.check.recheck(operation(), { resume: true })).outcome, early.asked, early.noted], ['readback_only', [], []]);

  stop = false;
  const during = checkOver(t, p, { stopped: () => stop, proof: cut });
  assert.deepEqual([(await during.check.recheck(operation(), { resume: true })).outcome, during.asked.length, during.noted], ['readback_only', 1, []]);
  assert.deepEqual([await p.state(), during.held.get(p.operationId)], [before, CHANGED]);

  // Without a stop the same failure is a network that is not proven.
  stop = false;
  const offline = checkOver(t, p, { proof: () => { throw new Error('offline'); } });
  assert.deepEqual([(await offline.check.recheck(operation())).outcome, offline.noted], ['chain_unproven', [false]]);

  const paid = checkOver(t, p, { stopped: () => stop });
  assert.equal((await paid.check.recheck(operation())).outcome, 'verified');
  assert.equal(paid.check.deliversHeld(p.operationId), true);
  const later = checkOver(t, p, { stopped: () => stop, proof: cut });
  assert.deepEqual([await later.check.recheck(operation(), { resume: true }), later.asked.length, later.noted], [{ outcome: 'readback_only', retryAfterMs: null }, 1, []]);
});
