import test from 'node:test';
import assert from 'node:assert/strict';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';

async function openPage(t, initial, answer) {
  const document = fakeDocument(), window = new Node('window'), requests = [];
  window.demos = { request: assert.fail };
  const globals = {
    Node, document, window, location: { pathname: '/portal/purchase/order', hash: '#t=token' },
    history: { replaceState() {} }, sessionStorage: { setItem() {} }, localStorage: { getItem: () => null, removeItem() {} },
    async fetch(path, { body }) {
      if (path.endsWith('/profile')) return Response.json({ writes: 'off' });
      const action = path.split('/order/')[1];
      requests.push([action, JSON.parse(body)]);
      const result = requests.length === 1 ? initial : answer(action);
      return result.error ? Response.json(result, { status: 409 })
        : Response.json({ id: 'order', terms: { listing: {}, buyer: {}, seller: {}, price: {} }, ...result });
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else assert.ok(Reflect.deleteProperty(globalThis, key)); });
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  await import(`../public/portal/portal.js?case=${encodeURIComponent(t.name)}`);
  await flush();
  const flow = document.getElementById('flow');
  return { flow, requests, button: id => flow.querySelector(`[id="${id}"]`) };
}

test('a resumed payment check offers the next click after a pending answer and a failed read', async t => {
  const paused = {
    status: 'payment_uncertain', evidence: { protocol: { stage: 'agreement-anchored', layers: {}, nativePayment: {} } },
    writesSuspended: true, paymentNotSent: true,
  };
  const replies = [
    { ...paused, writesSuspended: false, poll: { pending: true } },
    { error: 'unavailable', message: 'Check unavailable' },
    paused,
  ];
  let pendingText;
  const { button, requests, flow } = await openPage(t, paused, action => {
    if (action === 'view') return paused;
    if (replies.length === 2) pendingText = flow.text;
    return replies.shift();
  });
  const check = () => button('dacs-recheck');
  assert.ok(check(), flow.text);
  await check().fire('click');
  assert.ok(check(), flow.text);
  assert.equal(check().disabled, false);
  assert.match(pendingText, /Checking this payment is in progress/);
  assert.doesNotMatch(pendingText, /was paused/);
  await check().fire('click');
  assert.deepEqual(requests.filter(([action]) => action !== 'view'), [
    ['protocol/recheck', { token: 'token', resume: true }],
    ['protocol/recheck', { token: 'token' }],
    ['protocol/recheck', { token: 'token', resume: true }],
  ]);
});

test('a paused expired purchase shows its wallet hold and ends only on No', async t => {
  const view = {
    status: 'expired', writesSuspended: true, canDecline: true, walletHeld: true,
    evidence: { next: 'This purchase still holds your wallet.' },
  };
  const { flow, requests, button } = await openPage(t, view, () => ({ status: 'cancelled', evidence: {} }));
  assert.match(flow.text, /still holds your wallet/);
  assert.doesNotMatch(flow.text, /when writes resume/i);
  assert.deepEqual(requests, [['view', { token: 'token' }]]);
  const end = button('dacs-decline');
  assert.equal(end?.text, 'No, end this purchase');
  await end.fire('click');
  assert.deepEqual(requests.slice(1), [['decline', { token: 'token', page: 'agreement' }]]);
  assert.equal(button('dacs-decline'), null);
});

test('the stopped expiry shows the wallet hold and waits for writes to resume', async t => {
  const { flow, button } = await openPage(t, {
    status: 'expired', writesSuspended: true, canDecline: false, writesStopped: true, walletHeld: true,
  }, assert.fail);
  assert.match(flow.text, /cannot end this expired purchase while writes are stopped/);
  assert.match(flow.text, /still holds your wallet/);
  assert.doesNotMatch(flow.text, /request release|No, end this purchase/);
  assert.equal(button('dacs-decline'), null);
});

test('a resumed check at the deadline keeps the next explicit resume available', async t => {
  const paused = {
    status: 'payment_uncertain', evidence: { protocol: { stage: 'agreement-anchored', layers: {}, nativePayment: {} } },
    writesSuspended: true, paymentNotSent: true,
  };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { flow, requests, button } = await openPage(t, paused, () => {
    now += 90001;
    return { ...paused, writesSuspended: false, poll: { pending: true } };
  });
  const check = () => button('dacs-recheck');
  await check().fire('click');
  assert.match(flow.text, /Checking this payment is in progress/);
  assert.doesNotMatch(flow.text, /was paused/);
  assert.equal(check().disabled, false);
  await check().fire('click');
  assert.deepEqual(requests.slice(1), Array(2).fill(['protocol/recheck', { token: 'token', resume: true }]));
});

test('an expired purchase shows its expiry and the changed node notice together', async t => {
  const next = 'The approval time has passed. The node changed. Do not pay again.';
  const { flow } = await openPage(t, {
    status: 'expired', writesSuspended: true, canDecline: false, walletHeld: false, nodeChanged: true, evidence: { next },
  }, assert.fail);
  assert.ok(flow.text.includes(next));
  assert.doesNotMatch(flow.text, /holds your wallet/);
});

test('a claimed Agreement offers No only with saved retirement and permission', async t => {
  const view = (retirement, canDecline = true) => ({
    status: 'agreement_pending', delivery: { state: 'claimed', retirement, canProveUnused: true }, canDecline,
  });
  const replies = [view('pending-retirement'), view('retired', false), view('retired')];
  const { button, requests } = await openPage(t, view(null), () => replies.shift());
  for (let i = 0; i < 3; i++) {
    assert.equal(button('dacs-decline'), null);
    assert.equal(button('dacs-sign-agreement'), null);
    await button('dacs-recheck').fire('click');
  }
  assert.equal(button('dacs-decline')?.text, 'No, end this purchase');
  assert.equal(button('dacs-sign-agreement'), null);
  assert.deepEqual(requests.map(([action]) => action), ['view', ...Array(3).fill('protocol/recheck')]);
});
