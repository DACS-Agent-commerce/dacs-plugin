import { unsignedAgreement } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import { registerHooks } from 'node:module';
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
      if (result === false) return Response.json(false);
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
  assert.doesNotMatch(flow.text, /Checking this payment is in progress/);
  assert.match(flow.text, /was paused.*Re-check DACS steps/);
  assert.doesNotMatch(flow.text, /writes were stopped/);
  await check().fire('click');
  assert.deepEqual(requests.filter(([action]) => action !== 'view'), [
    ['protocol/recheck', { token: 'token', resume: true }],
    ['protocol/recheck', { token: 'token' }],
    ['protocol/recheck', { token: 'token', resume: true }],
  ]);
});

test('a failed first read leaves a paused payment ready to check again', async t => {
  const paused = {
    status: 'payment_uncertain', evidence: { protocol: { stage: 'agreement-anchored', layers: {}, nativePayment: {} } },
    writesSuspended: true,
  };
  const { flow, requests, button } = await openPage(t, paused, () => ({ error: 'unavailable', message: 'Check unavailable' }));
  await button('dacs-recheck').fire('click');
  assert.deepEqual(requests.slice(1), [['protocol/recheck', { token: 'token', resume: true }]]);
  assert.doesNotMatch(flow.text, /in progress|writes were stopped/);
  assert.match(flow.text, /Checking this payment was paused\./);
  assert.equal(button('dacs-recheck').disabled, false);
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
  let polls = 0;
  const { flow, requests, button } = await openPage(t, paused, () => {
    if (++polls === 2) return { error: 'unavailable', message: 'Check unavailable' };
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
  assert.doesNotMatch(flow.text, /in progress|writes were stopped/);
  assert.match(flow.text, /Checking this payment was paused\./);
  assert.equal(check().disabled, false);
  await check().fire('click');
  assert.deepEqual(requests.at(-1), ['protocol/recheck', { token: 'token', resume: true }]);
  assert.match(flow.text, /Checking this payment is in progress/);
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
  const { button, requests, flow } = await openPage(t, view(null), () => replies.shift());
  assert.doesNotMatch(flow.text, /withdrawal check|no longer be included/);
  for (let i = 0; i < 3; i++) {
    assert.equal(button('dacs-decline'), null);
    assert.equal(button('dacs-sign-agreement'), null);
    await button('dacs-recheck').fire('click');
    assert.match(flow.text, i === 0 ? /withdrawal check for that request is still waiting/ : /That request can no longer be included/);
  }
  assert.equal(button('dacs-decline')?.text, 'No, end this purchase');
  assert.equal(button('dacs-sign-agreement'), null);
  assert.deepEqual(requests.map(([action]) => action), ['view', ...Array(3).fill('protocol/recheck')]);
});

test('a stopped expiry names the purchase hold and the expiry even without a wallet hold or next step', async t => {
  const { flow, button } = await openPage(t, {
    status: 'expired', writesSuspended: true, canDecline: false, writesStopped: true, purchaseHeld: true, walletHeld: false,
  }, assert.fail);
  assert.match(flow.text, /This paused purchase has expired.*writes are stopped.*purchases are on hold/);
  assert.doesNotMatch(flow.text, /still holds your wallet/);
  assert.equal(button('dacs-decline'), null);
});

test('a cancelled purchase displays the saved release guidance without another action', async t => {
  const next = 'This purchase was cancelled. Its wallet may still be locked. Do not send its request again.';
  const { flow, button, requests } = await openPage(t, { status: 'cancelled', writesSuspended: true, evidence: { next } }, assert.fail);
  assert.ok(flow.text.includes(next));
  assert.doesNotMatch(flow.text, /Nothing more to do/);
  assert.equal(button('dacs-decline'), null);
  assert.deepEqual(requests.map(([action]) => action), ['view']);
});

// A connection-only fixture for the page's lazy bridge import.
export function openEmbeddedWallet(_panel, { onProviderReady }) {
  onProviderReady({
    isDacsEmbeddedWallet: true,
    writeProfile: () => ({ profile: 'simulated-loopback', evidenceMode: 'simulated-fixture', network: 'test', methods: ['sendTransaction'] }),
    request({ method }) {
      assert.equal(method, 'connect');
      return { data: '0xabc' };
    },
  });
  return {};
}

function connection(t) {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier === '/portal/assets/embedded-wallet-bridge.mjs'
        ? { url: import.meta.url, shortCircuit: true } : next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
}

for (const pending of [0, 1]) test(`a report check that ends after ${pending} pending reads offers a manual resume`, async t => {
  connection(t);
  const view = {
    status: 'payment_uncertain', writesSuspended: true,
    terms: { listing: {}, buyer: { wallet: '0xabc' }, seller: {}, price: {}, domain: { mode: 'simulated-fixture', network: 'test' } },
    evidence: { protocol: { stage: 'agreement-anchored', layers: {}, nativePayment: {} } },
  };
  const txHash = 'a'.repeat(64), reported = { ...view, poll: { pending: true }, evidence: { ...view.evidence, reportedTxHash: txHash } };
  let polls = 0, progress;
  const { flow, button, requests } = await openPage(t, view, action => {
    if (action === 'report') return reported;
    progress = flow.text;
    return polls++ < pending ? reported : { error: 'unavailable', message: 'Check unavailable' };
  });
  localStorage.getItem = key => key === 'dacs:payment:order' ? JSON.stringify({ txHash, nonce: 1 }) : null;
  await document.getElementById('use-embedded').fire('click');
  await document.getElementById('connect').fire('click');
  assert.deepEqual(requests.map(([action]) => action), ['view', 'report', ...Array(pending + 1).fill('protocol/recheck')]);
  assert.deepEqual(requests[1][1], { token: 'token', txHash });
  assert.match(progress, /Checking this payment is in progress/);
  assert.doesNotMatch(flow.text, /in progress|writes were stopped/);
  assert.match(flow.text, /Checking this payment was paused\./);
  assert.equal(button('dacs-recheck').disabled, false);
});

for (const fresh of [false, true]) test(`Start guards only an unchanged Agreement view (fresh ${fresh})`, async t => {
  connection(t);
  const pending = {
    ...unsignedAgreement('agreement-signing', { layers: {} }), canDecline: true,
    terms: { listing: {}, buyer: { wallet: '0xabc' }, seller: {}, price: {}, domain: { mode: 'simulated-fixture', network: 'test' } },
  };
  const { flow, button, requests } = await openPage(t, pending, action => {
    if (action === 'view') return fresh ? { status: 'cancelled' } : pending;
    // A completed plan read with no new view returns from Start without a signature.
    assert.equal(action, 'agreement/plan');
    return false;
  });
  await document.getElementById('use-embedded').fire('click');
  await document.getElementById('connect').fire('click');
  assert.equal(document.getElementById('wallet-status').dataset.state, 'connected');
  const controls = [button('dacs-sign-agreement'), button('dacs-decline')];
  for (const b of controls) b.removeAttribute = key => { delete b.attributes[key]; };
  const query = t.mock.method(flow, 'querySelector');
  await controls[0].fire('click');
  if (fresh) {
    assert.equal(query.mock.callCount(), 0);
    assert.deepEqual(requests.map(([action]) => action), ['view', 'view']);
    assert.match(flow.text, /Check status in ChatGPT/);
    return;
  }
  for (const b of controls) {
    assert.equal(b.hidden, true);
    assert.equal(b.disabled, true);
    assert.equal(b.matches('button[data-action]'), false);
    await b.fire('click');
  }
  assert.equal(button('dacs-recheck').disabled, false);
  assert.deepEqual(requests.map(([action]) => action), ['view', 'view', 'agreement/plan']);
});
