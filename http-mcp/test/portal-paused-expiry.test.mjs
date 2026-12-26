import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { postJson, purchaseArgs } from './helpers/switch-on-world.mjs';

const terms = {
  buyer: { wallet: 'TEST-wallet' }, seller: { claim: 'TEST-seller', payee: 'TEST-payee' },
  listing: { listingId: 'TEST-listing', version: 1 }, price: { amount: '1', amountOs: '1000000000' },
};

test('a paused Agreement distinguishes a known expiry from an unknown outcome and clears its pause on ending', async t => {
  const operation = { id: 'TEST', accountId: 'TEST-account', terms, status: 'agreement_pending', expiresAt: new Date(0).toISOString() };
  const calls = [];
  let paused = true, unknown = false;
  const router = createPortalRouter({
    config: {}, db: { prepare: () => ({}) }, logger: { error() {} }, timeline: { record() {} },
    purchases: {
      portalOperation: () => operation, portalEvidence: () => ({}),
      status: () => ({ operation: { ...operation, status: 'expired' } }),
    },
    shownPurchase: ({ status }) => unknown ? { status: 'agreement_pending', outcomeUnknown: true } : { status },
    stopGuard: {
      middleware: () => (_req, _res, next) => next(), stoppedNow: () => false, isSuspended: () => paused,
      beginResume: () => ({ taken() { paused = false; } }),
    },
    endPurchase(args) {
      calls.push(args);
      operation.status = 'cancelled';
      return { ended: { state: 'ended' } };
    },
  });
  const server = express().use(router).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const post = async (action, data = {}) => {
    const result = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/TEST/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'TEST', ...data }),
    });
    const body = await result.json();
    assert.equal(result.status, 200, JSON.stringify(body));
    return body;
  };
  unknown = true;
  const held = await post('view');
  assert.equal(held.evidence.outcomeUnknown, true);
  assert.equal(held.canDecline, undefined);
  unknown = false;
  const view = await post('view');
  assert.equal(view.status, 'expired');
  assert.equal(view.writesSuspended, true);
  assert.deepEqual(calls, []);
  assert.equal(view.canDecline, false);
  const ended = await post('decline', { page: 'agreement' });
  assert.deepEqual(calls, [{ accountId: operation.accountId, operationId: operation.id, why: 'agreement' }]);
  assert.equal(ended.writesSuspended, false);
  assert.equal(ended.canDecline, undefined);
});

test('a held purchase path keeps paused expiries on the page with their saved wallet status', async t => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer(), { h } = world;
  const { db, services: { ops } } = h.app;
  const { operation: other } = await h.app.services.purchases.prepare(world.prepareArgs(buyer));
  const { operation: holder } = ops.createIdempotent(purchaseArgs(h, buyer.user, { jobId: 'TEST-job' }));
  ops.appendEvent(holder.id, 'protocol_wallet_anchor_intent', { logicalAddress: 'TEST-agreement' });
  for (const { id: operationId } of [holder, other]) await t.test(operationId === holder.id ? 'the wallet holder' : 'another purchase on the same wallet', async t => {
    db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1).toISOString(), operationId);
    db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(operationId, new Date().toISOString());
    const token = ops.handoffTokenFor(operationId), path = `/portal/api/purchase/${operationId}`;
    const view = await postJson(h, `${path}/view`, { token });
    assert.equal(view.status, 200, JSON.stringify(view.body));
    assert.deepEqual([view.body.status, view.body.writesSuspended], ['expired', true]);
    assert.equal(view.body.walletHeld, operationId === holder.id);
    const page = view.body.evidence.protocol.stage === 'identity' ? 'start' : 'agreement';
    const refused = await postJson(h, `${path}/decline`, { token, page });
    assert.deepEqual([refused.status, refused.body.error], [409, 'purchase_path_held']);
    assert.equal(ops.get(buyer.accountId, operationId).status, 'agreement_pending');
    assert.equal((await postJson(h, `${path}/view`, { token })).body.writesSuspended, true);
    const { flow, window } = await expiredPage(t, view.body);
    assert.deepEqual(flow.querySelectorAll('button').map(b => b.text), []);
    assert.match(flow.text, /You cannot end this expired purchase while purchases are on hold\./);
    assert.doesNotMatch(flow.text, /No, end this purchase|request release/i);
    assert.equal(/still holds your wallet/i.test(flow.text), operationId === holder.id);
    assert.equal(window.demos.request.mock.callCount(), 0);
    assert.equal(view.body.canDecline, false);
  });
});

async function expiredPage(t, overrides) {
  const document = fakeDocument(), window = new Node('window'), requests = [];
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const view = { id: 'TEST', status: 'expired', terms, evidence: {}, writesSuspended: true, canDecline: true, ...overrides };
  const fetch = async (path, options) => {
    if (path.endsWith('/profile')) return Response.json({ writes: 'off' });
    requests.push([path, JSON.parse(options.body)]);
    return Response.json(path.endsWith('/view') ? view : { id: 'TEST', terms, evidence: {}, status: 'cancelled' });
  };
  window.demos = { request: t.mock.fn() };
  const globals = { document, window, Node, fetch, localStorage: storage, sessionStorage: storage,
    location: { pathname: '/portal/purchase/TEST', hash: '#t=TEST' }, history: { replaceState() {} } };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else assert.ok(Reflect.deleteProperty(globalThis, key)); });
    Object.assign(globalThis, { [key]: value });
  }
  await import(`../public/portal/portal.js?${encodeURIComponent(t.name)}`);
  await flush();
  const flow = document.getElementById('flow');
  assert.deepEqual(requests, [['/portal/api/purchase/TEST/view', { token: 'TEST' }]]);
  return { flow, requests, window };
}

test('the expired page offers the end click without a wallet notice when no hold is saved', async t => {
  const { flow } = await expiredPage(t, { walletHeld: false });
  assert.doesNotMatch(flow.text, /holds your wallet|request release/i);
  assert.deepEqual(flow.querySelectorAll('button').map(b => b.text), ['No, end this purchase']);
});

test('an expiry without a saved pause shows neither a paused notice nor a decline action', async t => {
  const { flow, window } = await expiredPage(t, { writesSuspended: false, canDecline: true, walletHeld: true });
  assert.doesNotMatch(flow.text, /paused purchase|holds your wallet|end this purchase|request release/i);
  assert.deepEqual(flow.querySelectorAll('button').map(b => b.text), []);
  assert.equal(window.demos.request.mock.callCount(), 0);
});

test('the expired page explains the wallet hold and waits for the end click', async t => {
  const { flow, requests, window } = await expiredPage(t, { walletHeld: true });
  assert.match(flow.text, /still holds your wallet/i);
  const buttons = flow.querySelectorAll('button');
  assert.deepEqual(buttons.map(b => b.text), ['No, end this purchase']);
  await buttons[0].fire('click');
  assert.deepEqual(requests.slice(1), [['/portal/api/purchase/TEST/decline', { token: 'TEST', page: 'agreement' }]]);
  assert.doesNotMatch(flow.text, /still holds your wallet|end this purchase/i);
  assert.equal(window.demos.request.mock.callCount(), 0);
});
