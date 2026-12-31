import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { matchingPayment, saveApproval } from './helpers/approved-record.mjs';
import { purchasePageRoute } from './helpers/purchase-page-route.mjs';

// The page loads this fixture in place of its embedded provider bridge.
export function openEmbeddedWallet(element, { onProviderReady }) {
  onProviderReady(element.provider);
  return { ready: Promise.resolve() };
}

test('the elapsed reminder reflects a local refusal with an empty payment history', async t => {
  const hooks = registerHooks({ resolve(name, context, next) {
    if (name === '/portal/assets/embedded-wallet-bridge.mjs') return { url: import.meta.url, shortCircuit: true };
    return next(name, context);
  } });
  t.after(() => hooks.deregister());
  const id = 'TEST', address = '0x' + '1'.repeat(64), chainIdentity = 'cd'.repeat(32);
  const terms = {
    buyer: { wallet: address }, listing: { listingId: 'item', version: 1, contentHash: 'test' },
    seller: { claim: 'seller', payee: '0x' + '7'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' },
    network: 'testnet', rail: 'demos-native:DEM', domain: { mode: 'public-chain-read', network: 'testnet', chainIdentity },
    approvalExpiresAt: Date.now() + 60000, paymentPossibleUntil: Date.now() + 60000,
  };
  const notes = new Map(), calls = [];
  const localStorage = { getItem: key => notes.get(key) ?? null, setItem: (key, value) => notes.set(key, value), removeItem: key => notes.delete(key) };
  saveApproval({ storage: localStorage, id, terms, termsHash: 'test-terms', address });
  const document = fakeDocument(), window = Object.assign(new EventTarget(), { demos: { request: t.mock.fn() } });
  const location = { origin: 'https://example.invalid', pathname: '/portal/purchase/TEST', hash: '' };
  const payload = matchingPayment(terms, address), termsHash = 'test-terms', checks = [];
  const route = await purchasePageRoute(t, { id, terms, termsHash, status: 'payment_handoff', payload, protocol: { stage: 'agreement-anchored' } });
  const sessionStorage = { getItem: () => route.token, setItem() {} };
  const navigator = { locks: { request: (name, options, run) => run({ name }) } };
  for (const [key, value] of Object.entries({ document, Node, window, location, sessionStorage, localStorage, navigator })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  document.getElementById('embedded-wallet').provider = {
    isDacsEmbeddedWallet: true,
    writeProfile: () => ({ profile: 'testnet-tp1', network: terms.network, chainIdentity, evidenceMode: 'testnet-tp1-pinned', methods: ['sendTransaction'] }),
    async request({ method, params }) {
      calls.push(method);
      if (method === 'connect') return { success: true, data: address };
      if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, records: [], hash: null } };
      return { success: false, data: null, error: { code: 'user_rejected', message: 'Declined' } };
    },
  };
  const view = { id, terms, termsHash, status: 'payment_handoff', evidence: { protocol: { nativePayment: {}, layers: {} } } };
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path.endsWith('/profile')) return Response.json({ writes: 'off' });
    if (path.endsWith('/view')) return Response.json({ ...view, status: 'approved' });
    if (path.endsWith('/handoff')) return Response.json({ ...view, serverNow: Date.now(), paymentEnd: terms.paymentPossibleUntil, payload });
    if (path.endsWith('/wallet-check')) {
      checks.push(JSON.parse(options.body).signature.step);
      return route.fetch(path, options);
    }
    assert.ok(path.endsWith('/report'));
    return Response.json({ ...view, linkReadbackOnly: true, walletReports: [] });
  });
  await import('../public/portal/portal.js?reminder');
  await flush();
  const page = document.getElementById('flow');
  await document.getElementById('use-embedded').fire('click');
  await document.getElementById('connect').fire('click');
  await page.querySelectorAll('button').find(button => button.text === 'Send payment from wallet').fire('click');
  assert.deepEqual(calls, ['connect', 'sendTransaction', 'readEffectHistory'], document.getElementById('log').text);
  assert.deepEqual(checks, ['payment', 'payment']);
  assert.match(page.text, /the price was not sent to the seller.*storage and network fees/i);
  assert.match(page.text, /cannot approve anything new/i);
  assert.doesNotMatch(page.text, /report a payment automatically|status is unknown|ask to cancel/i);
});
