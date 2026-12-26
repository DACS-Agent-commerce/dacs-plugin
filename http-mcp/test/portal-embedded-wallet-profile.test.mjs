// What the portal page does with each answer of POST /portal/api/embedded-wallet/profile when the person chooses the
// embedded wallet. The shipped portal.js runs on the minimal portal DOM; its bridge import is replaced by a recorder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
// portal.js imports these; the page runs here without its imports.
import { createApprovedPayments } from '../public/portal/approved-payment.mjs';
import { createPaymentNotes, neverLeftWallet } from '../public/portal/payment-notes.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';

const BRIDGE_IMPORT = "import('/portal/assets/embedded-wallet-bridge.mjs')";
const source = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
assert.equal(source.split(BRIDGE_IMPORT).length, 2, 'one bridge import');
const script = source.replace(/^import .*;$/gm, '').replace(BRIDGE_IMPORT, 'loadBridge()');

const origin = 'http://127.0.0.1:8080';
const tp1 = { profile: 'testnet-tp1', network: 'demos-testnet' };
const answered = (body, status = 200) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

/** Boots the page with a wallet extension present; `page.profile` answers each profile read and `opened` lists the transport of each wallet opened. */
async function openPage() {
  const document = fakeDocument();
  const page = { profile: answered({ writes: 'off' }), opened: [], state: () => document.getElementById('wallet-status').dataset.state,
    shown: (id) => !document.getElementById(id).hidden, click: (id) => document.getElementById(id).fire('click'),
    log: () => document.getElementById('log').textContent };
  const context = vm.createContext({ Node: document.constructor, document, URL, URLSearchParams, Event, setTimeout, clearTimeout, setInterval, clearInterval, createApprovedPayments, createPaymentNotes, neverLeftWallet, sellerTextLine,
    window: { demos: { request: async () => ({}) }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    location: { origin, pathname: '/portal/authorize/example', hash: '' }, history: { replaceState() {} },
    fetch: async (path) => (path === '/portal/api/embedded-wallet/profile' ? page.profile() : Response.json({ error: 'not_found' }, { status: 404 })),
    loadBridge: async () => ({ openEmbeddedWallet: async (_root, { transactionTransport }) => {
      page.opened.push(transactionTransport && { ...transactionTransport });
      return { ready: Promise.resolve(), destroy() {} };
    } }) });
  vm.runInContext(script, context);
  await flush();
  return page;
}

test('no wallet opens when the profile answer cannot be read or is not recognized, and the next click retries', async (t) => {
  const loopback = { writes: 'simulated-loopback', network: 'simulated' };
  for (const [name, profile] of [
    ['a dropped request', async () => { throw new TypeError('fetch failed'); }],
    ['429 from the limiter', answered({ error: 'rate_limited' }, 429)],
    ['503', answered('unavailable', 503)],
    ['a refusal that says writes are off', answered({ writes: 'off' }, 500)],
    ['a body that is not JSON', answered('<html>')],
    ['an empty object', answered({})],
    ['null', answered('null')],
    ['an unknown writes value', answered({ ...tp1, writes: 'testnet-tp2' })],
    ['a testnet profile without writes', answered(tp1)],
    ['a simulated profile without an RPC URL', answered(loopback)],
    ['a simulated profile with an unusable RPC URL', answered({ ...loopback, rpcUrl: 'relay' })],
    ['a simulated profile on another origin', answered({ ...loopback, rpcUrl: 'http://127.0.0.1:9/portal/api/wallet-rpc' })],
  ]) {
    await t.test(name, async () => {
      const page = await openPage();
      page.profile = profile;
      await page.click('use-embedded');
      assert.deepEqual(page.opened, []);
      assert.equal(page.state(), 'embedded_unavailable');
      assert.equal(page.shown('embedded-choice'), true, 'the wallet can be chosen again');
      assert.notEqual(page.log(), '', 'the page says why');
      page.profile = answered({ ...tp1, writes: 'testnet-tp1' });
      await page.click('use-embedded');
      assert.deepEqual(page.opened, [tp1]);
      assert.equal(page.shown('embedded-choice'), false);
    });
  }
});

test('each recognized profile answer opens one wallet with its own transport', async (t) => {
  const rpcUrl = `${origin}/portal/api/wallet-rpc`;
  for (const [name, profile, transport] of [
    ['writes off', { writes: 'off' }, undefined],
    ['the pinned testnet', { ...tp1, writes: 'testnet-tp1' }, tp1],
    ['a pinned testnet announcement with another profile', { ...tp1, writes: 'testnet-tp1', profile: 'other' }, { profile: 'testnet-tp1' }],
    ['the held testnet', { writes: 'off', testnet: { profile: 'held', network: 'demos-testnet' } }, { profile: 'testnet-held', network: 'demos-testnet' }],
    ['the simulated loopback', { writes: 'simulated-loopback', rpcUrl, network: 'simulated' }, { profile: 'simulated-loopback', rpcUrl, network: 'simulated', resolveGithubUser: undefined }],
  ]) {
    await t.test(name, async () => {
      const page = await openPage();
      page.profile = answered(profile);
      await page.click('use-embedded');
      await page.click('use-embedded');
      assert.deepEqual(page.opened, [transport]);
    });
  }
});

test('after a failed profile read the person can go back to the wallet extension, and a late failure does not disturb it', async () => {
  const page = await openPage();
  page.profile = answered('unavailable', 503);
  await page.click('use-embedded');
  await page.click('use-extension');
  assert.equal(page.state(), 'awaiting_wallet');
  let fail;
  page.profile = () => new Promise((_resolve, reject) => { fail = reject; });
  const pending = page.click('use-embedded');
  await page.click('use-extension');
  fail(new TypeError('fetch failed'));
  await pending;
  assert.equal(page.state(), 'awaiting_wallet');
  assert.deepEqual(page.opened, []);
});
