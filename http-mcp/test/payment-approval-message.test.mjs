import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { matchingPayment, saveApproval } from './helpers/approved-record.mjs';
import { fakeDocument, flush, Node } from './helpers/portal-auto-dom.mjs';
import { createFakeLocks } from './helpers/wallet-fence-doubles.mjs';

const id = 'purchase', address = '0x' + '1'.repeat(64);
const domain = { mode: 'public-chain-read', network: 'test', chainIdentity: 'a'.repeat(64) };
const missing = 'This browser has no record of the terms you approved, so the payment cannot be checked.';
const unconfirmed = 'The server did not confirm that this purchase still waits for its payment';
let provider;
export function openEmbeddedWallet(_root, { onProviderReady }) {
  onProviderReady(provider);
  return { ready: Promise.resolve(), destroy() {} };
}

for (const native of [true, false]) {
  for (const cause of ['missing approval', 'server refusal']) {
    test(`the ${native ? 'native' : 'other'} payment page describes a ${cause} under the payment lock`, async t => {
      const document = fakeDocument(), window = new Node('window'), records = new Map(), calls = [], steps = [];
      const localStorage = { getItem: key => records.get(key) ?? null, setItem: (key, value) => records.set(key, value), removeItem: key => records.delete(key) };
      const locks = createFakeLocks(), request = locks.request;
      let locked = false;
      locks.request = (name, options, work) => request(name, options, async lock => {
        if (name !== 'dacs:payment:' + id) return work(lock);
        locked = Boolean(lock);
        try { return await work(lock); } finally { locked = false; }
      });
      const globals = { document, window, Node, localStorage, sessionStorage: localStorage, navigator: { locks },
        location: { pathname: '/portal/purchase/' + id, hash: '' } };
      for (const [key, value] of Object.entries(globals)) {
        const saved = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => { if (saved) Object.defineProperty(globalThis, key, saved); else Reflect.deleteProperty(globalThis, key); });
      }
      localStorage.setItem('dacs:' + id, 'test');
      const terms = { domain, buyer: { wallet: address }, listing: {}, network: domain.network, rail: 'demos-native:DEM',
        seller: { payee: '0x' + '7'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' }, paymentPossibleUntil: Date.now() + 60_000 };
      const view = { id, status: 'approved', terms, termsHash: 'terms',
        evidence: { protocol: { stage: 'agreement-anchored', layers: {}, ...(native && { nativePayment: {} }) } } };
      saveApproval({ storage: localStorage, id, terms, termsHash: view.termsHash, address });
      const checks = [];
      t.mock.method(globalThis, 'fetch', async path => {
        const step = path.split('/').at(-1);
        steps.push(step);
        if (step === 'profile') return Response.json({ writes: 'off' });
        if (step === 'view') return Response.json(view);
        if (step === 'handoff') {
          view.status = 'payment_handoff';
          return Response.json({ ...view, serverNow: Date.now(), paymentEnd: terms.paymentPossibleUntil, payload: matchingPayment(terms, address) });
        }
        assert.equal(step, 'wallet-check');
        checks.push(locked);
        if (checks.length === 2) {
          if (cause === 'server refusal') return Response.json({ error: 'invalid_state' }, { status: 409 });
          localStorage.removeItem('dacs:approved:' + id);
        }
        return Response.json({ id, ready: true });
      });
      window.demos = { request: () => assert.fail('unexpected extension request') };
      provider = { isDacsEmbeddedWallet: true,
        writeProfile: () => ({ ...domain, methods: ['sendTransaction'], profile: 'testnet-tp1', pinVersion: 'v1', evidenceMode: 'testnet-tp1-pinned' }),
        async request({ method }) { calls.push(method); return { success: true, data: address }; } };
      const hooks = registerHooks({ resolve(specifier, context, next) {
        return specifier.endsWith('/embedded-wallet-bridge.mjs') ? { shortCircuit: true, url: import.meta.url } : next(specifier, context);
      } });
      t.after(() => hooks.deregister());
      await import(`../public/portal/portal.js?case=${encodeURIComponent(t.name)}`);
      await flush();
      await document.getElementById('use-embedded').fire('click');
      await document.getElementById('connect').fire('click');
      await flush();
      const flow = document.getElementById('flow');
      await flow.querySelectorAll('button').find(button => button.text === 'Send payment from wallet').fire('click');
      await flush();
      assert.deepEqual(checks, [false, true]);
      assert.deepEqual(calls, ['connect']);
      assert.deepEqual(steps.filter(step => step === 'handoff' || step === 'report'), ['handoff']);
      assert.equal(localStorage.getItem('dacs:payment:' + id), null);
      const log = document.getElementById('log').text;
      const expected = cause === 'missing approval' ? missing : unconfirmed;
      assert.ok(log.includes(expected), log);
      if (native) assert.ok(flow.text.includes(expected), flow.text);
      assert.equal((flow.text + log).includes(cause === 'missing approval' ? unconfirmed : missing), false);
      if (cause === 'missing approval') assert.equal(log.includes('browser where you approved it'), !native);
    });
  }
}
