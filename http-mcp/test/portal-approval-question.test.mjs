import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { approvalMessage } from './helpers/approved-record.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { tabStorage } from './helpers/portal-auto-harness.mjs';

export function openEmbeddedWallet(_root, { onProviderReady }) {
  onProviderReady(window.fixture);
  return { getPublicState: () => ({ locked: false }), lock() {} };
}

const id = 'fixture-purchase', address = '0x' + '1'.repeat(64);
const profile = { profile: 'testnet-tp1', methods: ['sendTransaction'], network: 'TEST', chainIdentity: 'b'.repeat(64), evidenceMode: 'testnet-tp1-pinned' };

for (const [change, notice] of [
  ['pause', /paused/i], ['wallet', /wallet/i], ['link', /link/i], ['listing', /changed/i],
  ['expired', /expired/i], ['lost', /unknown/i], ['late', /unknown/i], ['ready', null],
]) test('approval refresh while the wallet question is open for ' + change, async t => {
  let now = 100, open = false, checks = 0, questions = 0, signatures = 0, sent = 0;
  t.mock.method(performance, 'now', () => now);
  const at = Date.now(), terms = {
    network: profile.network, rail: 'demos-native:DEM', domain: { mode: 'public-chain-read', network: profile.network, chainIdentity: profile.chainIdentity },
    buyer: { wallet: address }, seller: { claim: 'fixture', payee: '0x' + '7'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' },
    listing: { listingId: 'fixture', version: 1, contentHash: 'c'.repeat(64) }, approvalExpiresAt: at + 60_000, paymentPossibleUntil: at + 60_000,
  };
  const view = { id, address, terms, termsHash: 'fixture-terms', status: 'awaiting_approval', serverNow: at, evidence: {} };
  const document = fakeDocument(), window = new Node('window'), localStorage = tabStorage();
  window.demos = { request: () => assert.fail('unexpected extension request') };
  window.fixture = {
    isDacsEmbeddedWallet: true, writeProfile: () => profile, setRelayAccess() {},
    async request({ method, effect }) {
      if (method === 'connect') return { data: address };
      assert.equal(method, 'sign');
      questions++;
      open = true;
      if (await effect.approvalRefresh() !== true) throw new Error('approval held');
      signatures++;
      return { data: { signature: 'fixture-signature' } };
    },
  };
  const fetch = async path => {
    const route = path.split('/').at(-1), reply = data => ({ status: 200, ok: true, json: async () => data });
    if (route === 'profile') return reply({ writes: 'off' });
    if (route === 'challenge') return reply({ challengeId: 'fixture', message: approvalMessage(view), expiresAt: new Date(terms.approvalExpiresAt).toISOString() });
    if (route === 'view') {
      const current = structuredClone(view);
      if (open) {
        if (change === 'pause') current.writesStopped = true;
        if (change === 'wallet') current.terms.buyer.wallet = terms.seller.payee;
        if (change === 'link') current.linkChanged = true;
        if (change === 'listing') current.terms.listing.contentHash = 'd'.repeat(64);
        if (change === 'expired') current.linkExpiresAt = new Date(at).toISOString();
        if (change === 'lost') throw new Error('unavailable');
      }
      return reply(current);
    }
    if (route === 'wallet-check') {
      checks++;
      if (open && change === 'late') now += 10_000;
      return reply({ id, ready: true });
    }
    assert.equal(route, 'approve');
    sent++;
    return reply({ ...view, status: 'approved' });
  };
  const location = { pathname: '/portal/purchase/' + id, hash: '' };
  const navigator = { locks: { request: async (_key, _options, work) => work({}) } };
  for (const [key, value] of Object.entries({ Node, document, window, fetch, location, localStorage, sessionStorage: tabStorage(), navigator })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
  }
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return specifier === '/portal/assets/embedded-wallet-bridge.mjs' ? { url: import.meta.url, shortCircuit: true } : next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  await import('../public/portal/portal.js?approval=' + change);
  await flush();
  const element = key => document.getElementById(key);
  await element('use-embedded').fire('click');
  await element('connect').fire('click');
  const action = element('flow').querySelectorAll('button').find(b => b.text === 'Approve exact terms');
  assert.ok(action, element('flow').text);
  await action.fire('click');
  const saved = Number(localStorage.getItem('dacs:approved:' + id) !== null);
  assert.deepEqual([questions, signatures, saved, sent], notice ? [1, 0, 0, 0] : [1, 1, 1, 1], element('log').text);
  assert.equal(checks, change === 'late' || !notice ? 2 : 1);
  if (notice) assert.match(element('log').text, notice);
});
