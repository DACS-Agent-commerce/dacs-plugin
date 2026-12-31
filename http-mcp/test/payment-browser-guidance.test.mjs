import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { matchingPayment, saveApproval } from './helpers/approved-record.mjs';
import { fakeDocument, flush, Node } from './helpers/portal-auto-dom.mjs';
import { tabLocks, tabStorage } from './helpers/portal-auto-harness.mjs';

const guidance = 'Open this purchase in the browser where you signed in. This browser cannot use your wallet for it.';
const address = '0x' + '1'.repeat(64), network = 'TEST', chainIdentity = 'b'.repeat(64);
const terms = {
  buyer: { wallet: address }, seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) },
  listing: { listingId: 'TEST', version: 1, contentHash: 'TEST' }, price: { amount: '1', amountOs: '1000000000' },
  domain: { mode: 'public-chain-read', network, chainIdentity }, network, rail: 'demos-native:DEM',
};
const layers = { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' };
const view = { id: 'TEST', terms, termsHash: 'TEST-terms', evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {}, layers } } };

// The page imports this test module for the wallet bridge. Each page has its own document and payment notes.
export function openEmbeddedWallet(_root, { onProviderReady }) {
  onProviderReady(window.testWallet);
  return { ready: Promise.resolve() };
}

for (const [code, empty] of [['relay_access_denied', true], ['relay_access_denied', false], ['upstream_unavailable', false]]) {
  test(`native payment guidance for ${code} with ${empty ? 'empty' : 'incomplete'} wallet history`, async (t) => {
    const document = fakeDocument(), window = new EventTarget(), localStorage = tabStorage(), sessionStorage = tabStorage();
    const location = { origin: 'https://portal.test', pathname: '/portal/purchase/TEST', hash: '' };
    const calls = [], reports = [];
    sessionStorage.setItem('dacs:TEST', 'TEST');
    saveApproval({ storage: localStorage, address, ...view });
    window.demos = { request: assert.fail };
    window.testWallet = {
      isDacsEmbeddedWallet: true,
      writeProfile: () => ({ profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network, chainIdentity, methods: ['sendTransaction'] }),
      async request({ method, params }) {
        calls.push(method);
        if (method === 'connect') return { success: true, data: address };
        if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, hash: null, records: empty ? [] : [{ kind: 'signing-started' }] } };
        return { success: false, data: { state: 'held' }, error: { code, message: 'TEST wallet response' } };
      },
    };
    for (const [name, value] of Object.entries({ document, Node, window, location, localStorage, sessionStorage, navigator: { locks: tabLocks(localStorage) } })) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, name);
      Object.defineProperty(globalThis, name, { value, configurable: true });
      t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : Reflect.deleteProperty(globalThis, name));
    }
    const hooks = registerHooks({ resolve(specifier, context, next) {
      if (specifier === '/portal/assets/embedded-wallet-bridge.mjs') return { url: import.meta.url, shortCircuit: true };
      const found = next(specifier, context);
      if (specifier === '../public/portal/portal.js') found.url += `?${code}-${empty}`;
      return found;
    } });
    t.after(() => hooks.deregister());
    t.mock.method(globalThis, 'fetch', async (path, { body }) => {
      if (path.endsWith('/profile')) return Response.json({ writes: 'testnet-tp1', profile: 'testnet-tp1' });
      if (path.endsWith('/view')) {
        const serverNow = Date.now();
        return Response.json({ ...view, status: 'approved', serverNow, terms: { ...terms, paymentPossibleUntil: serverNow + 60_000 } });
      }
      if (path.endsWith('/wallet-check')) return Response.json({ id: view.id, ready: true });
      if (path.endsWith('/handoff')) {
        const serverNow = Date.now();
        return Response.json({ ...view, status: 'payment_handoff', serverNow, paymentEnd: serverNow + 60_000, payload: matchingPayment(terms, address, { nonce: 7 }) });
      }
      if (path.endsWith('/report')) {
        reports.push(JSON.parse(body));
        return Response.json({ ...view, status: 'payment_uncertain', verification: null });
      }
      assert.fail(path);
    });

    await import('../public/portal/portal.js');
    await flush();
    const flow = document.getElementById('flow'), log = document.getElementById('log');
    await document.getElementById('use-embedded').fire('click');
    await document.getElementById('connect').fire('click');
    const send = 'Send payment from wallet';
    const button = flow.querySelectorAll('button').find((node) => node.text === send);
    assert.ok(button, flow.text + log.text);
    await button.fire('click');
    assert.deepEqual(calls, ['connect', 'sendTransaction', 'readEffectHistory'], log.text);
    assert.deepEqual(reports, [{ token: 'TEST', walletError: code === 'relay_access_denied' ? guidance : 'TEST wallet response', walletErrorCode: code }]);
    assert.ok(!flow.text.includes(send));
    if (empty) {
      assert.match(flow.text, /The price was not sent to the seller\. Recording the order may already have cost storage and network fees\./);
      assert.deepEqual(localStorage.notes(), []);
    } else {
      assert.match(log.text, /This payment may have been sent\. Do not pay again\./);
      assert.doesNotMatch(flow.text + log.text, /The price was not sent|Nothing was sent|Nothing was paid/);
      assert.deepEqual(JSON.parse(localStorage.getItem('dacs:payment:TEST')), { nonce: 7, txHash: null });
    }
    assert.equal((flow.text + log.text).split(guidance).length - 1, code === 'relay_access_denied' ? 1 : 0, log.text);
  });
}
