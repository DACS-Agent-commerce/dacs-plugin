import test from 'node:test';
import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';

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

const LEFT = 60_000;
for (const [name, elapsed, asked] of [['before', LEFT - 1, true], ['at', LEFT, false]]) {
  test(`a paused purchase whose check failed asks for its approval by the server time of the last view: ${name} the Agreement deadline`, async t => {
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        return specifier === '/portal/assets/embedded-wallet-bridge.mjs' ? { url: import.meta.url, shortCircuit: true } : next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
    let mono = 1000;
    t.mock.method(performance, 'now', () => mono);
    // The server's clock differs from the browser's by a day.
    const serverNow = Date.now() - 24 * 60 * 60_000;
    const view = {
      id: 'order', status: 'awaiting_approval', serverNow, writesSuspended: true,
      terms: { listing: {}, buyer: { wallet: '0xabc' }, seller: {}, price: {}, protocol: { wireProfile: {} },
        domain: { mode: 'simulated-fixture', network: 'test' }, paymentPossibleUntil: serverNow + LEFT },
      evidence: { protocol: { stage: 'agreement-anchored', layers: {}, agreement: { price: {}, deadline: serverNow + LEFT } } },
    };
    // The check moves the paused purchase on to its approval, and the read after it fails.
    const replies = { view: [{ ...view, status: 'agreement_pending' }], challenge: [], 'protocol/recheck': [{ ...view, writesSuspended: false, poll: { pending: true } }] };
    const document = fakeDocument(), window = new Node('window'), requests = [];
    window.demos = { request: assert.fail };
    const globals = {
      Node, document, window, location: { pathname: '/portal/purchase/order', hash: '#t=token' }, history: { replaceState() {} },
      sessionStorage: { setItem() {} }, localStorage: { getItem: () => null, removeItem() {} },
      async fetch(path) {
        if (path.endsWith('/profile')) return Response.json({ writes: 'off' });
        const action = path.split('/order/')[1];
        requests.push(action);
        const reply = replies[action].shift();
        return reply ? Response.json(reply) : Response.json({ error: 'unavailable', message: 'Unavailable' }, { status: 409 });
      },
    };
    for (const [key, value] of Object.entries(globals)) {
      const before = Object.getOwnPropertyDescriptor(globalThis, key);
      t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else assert.ok(Reflect.deleteProperty(globalThis, key)); });
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    await import(`../public/portal/portal.js?failed-check=${name}`);
    await flush();
    const flow = document.getElementById('flow');
    await document.getElementById('use-embedded').fire('click');
    await document.getElementById('connect').fire('click');
    const recheck = flow.querySelector('[id="dacs-recheck"]');
    assert.ok(recheck, `${flow.text} ${document.getElementById('log').text}`);
    await recheck.fire('click');
    assert.deepEqual(requests, ['view', 'protocol/recheck', 'protocol/recheck']);
    mono += elapsed;
    const approve = flow.querySelectorAll('button').find(button => button.text.startsWith('Approve exact terms'));
    assert.ok(approve, flow.text);
    await approve.fire('click');
    assert.deepEqual(requests.slice(3), asked ? ['challenge'] : []);
    if (!asked) assert.match(document.getElementById('log').text, /Agreement deadline has passed or cannot be verified/);
  });
}
