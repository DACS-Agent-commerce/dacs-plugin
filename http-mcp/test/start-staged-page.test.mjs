import { unsignedAgreement } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DEVNET_SOURCE, FIXTURE_PROFILE, OFFLINE_PROFILE } from '../public/portal-intent/intent.mjs';
import { TP1_IDENTITY_RECORD } from '../public/portal/tp1-identity-record.mjs';
import * as pin from '../public/portal/embedded-wallet/tp1-pin.mjs';
import { startHarness } from './helpers/harness.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';
import { fakeDocument, flush, Node } from './helpers/portal-auto-dom.mjs';
import { makeStagedFixture, ORIGIN } from './helpers/start-staged-tp1-world.mjs';
import { now } from './helpers/tp1-create-content.mjs';

// The page uses its production Start module and gate. The wallet only records prompts.
let current;
export const createIndexedDbVaultStore = () => ({ get: async () => null });
export const INTENT_SOURCE_PHASE_FENCE = true;
export class EmbeddedWalletError extends Error {}
export function sessionFactory({ fenceSdk }) {
  fenceSdk(class {}, EmbeddedWalletError);
  return current.provider;
}
export function mountEmbeddedWallet(root, options) {
  const ready = options.sessionFactory({
    approve(request) { current.dialogs.push(request); return false; },
  }).then(options.onProviderReady);
  return { ready, destroy() {} };
}

const boot = {
  writes: 'testnet-tp1', profile: 'testnet-tp1', network: TP1_IDENTITY_RECORD.network,
  chainIdentity: TP1_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_IDENTITY_RECORD.pinVersion,
  rpcUrl: ORIGIN + '/portal/api/devnet-native-wallet-rpc',
  bindingUrl: ORIGIN + '/portal/api/devnet-native-wallet-binding',
  authorityUrl: ORIGIN + '/portal/api/tp1/authority',
};

async function pageModule(t) {
  const hooks = registerHooks({ resolve(name, context, next) {
    const prefix = '/portal/assets/';
    if (!name.startsWith(prefix)) return next(name, context);
    const asset = name.slice(prefix.length);
    if (['embedded-wallet-bridge.mjs', 'embedded-wallet/ui.mjs', 'embedded-wallet/sdk-provider.mjs'].includes(asset)) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(new URL('../public/portal/' + asset, import.meta.url).href, context);
  } });
  globalThis.indexedDB = createFakeIndexedDb();
  globalThis.location = { origin: ORIGIN };
  t.after(() => {
    hooks.deregister();
    delete globalThis.indexedDB;
    delete globalThis.location;
    current = null;
  });
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', (url, init) => {
    current.posts.push(url);
    return current.answer(url, init);
  });
  return import('../public/portal-intent/start.mjs');
}

async function click(start, fx, profile, writeProfile, answer) {
  const { wallet, view } = fx.input;
  view.termsHash = sha256Hex(canonicalize(view.terms));
  Object.assign(fx.answers.start.json, { terms: view.terms, termsHash: view.termsHash });
  const provider = {
    isDacsEmbeddedWallet: true,
    isLocked: () => false,
    getPublicAccount: () => ({ address: wallet }),
    writeProfile: () => ({ ...writeProfile, methods: ['sendTransaction'] }),
    async request({ method, params }) {
      if (method === 'connect') return { success: true, data: wallet };
      if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, records: [], hash: null, identity: null } };
      current.requests.push(method);
      throw new Error('No signature requested in this session');
    },
  };
  current = { provider, answer, dialogs: [], requests: [], posts: [], opened: [] };
  const page = portalHarness(unsignedAgreement('identity'), async (path) => {
    if (path.endsWith('/embedded-wallet/profile')) return { ok: true, data: profile };
    return { ok: false, status: 503, data: { error: 'unavailable' } };
  }, { page: 'hooked', pageSdk: 'boot', fixture: view });
  page.context.location.origin = ORIGIN;
  page.context.load = async (name) => {
    if (name.endsWith('/tp1-pin.mjs')) return pin;
    if (name.endsWith('/embedded-wallet-bridge.mjs')) return {};
    assert.equal(name, '/portal/assets/intent/start.mjs');
    return { ...start, openEmbeddedWallet(root, options) {
      current.opened.push(options.sdk);
      return start.openEmbeddedWallet(root, options);
    } };
  };
  try {
    await page.context.detectSimulatedProfile();
    await page.start();
    await page.context.useEmbeddedWallet();
    await page.context.connect();
    const button = page.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]');
    assert.ok(button);
    await button.fire('click');
    return { ...current, log: page.document.getElementById('log').text };
  } finally { page.destroy(); }
}

test('the pinned page profile reaches each applicable Start decision and other profiles ask for no signature', async (t) => {
  const start = await pageModule(t);
  const writeProfile = { ...boot, evidenceMode: 'testnet-tp1-pinned' };
  const { bindingUrl, ...incomplete } = boot;
  for (const [profile, sdk, resumeKind] of [
    [boot, true, 'begin'], [boot, true, 'draft'],
    [{ ...boot, extra: true }, null], [incomplete, null],
    [{ ...boot, chainIdentity: 'a'.repeat(64) }, null], [{ ...boot, rpcUrl: bindingUrl }, null],
    [{ writes: 'off', testnet: { profile: 'held', network: boot.network } }, null],
    [{ writes: 'off' }, false],
  ]) {
    const fx = await makeStagedFixture({ resumeKind });
    fx.input.view.terms.domain.chainIdentity = boot.chainIdentity;
    const result = await click(start, fx, profile, writeProfile, () => Response.json(fx.answers.start.json));
    assert.deepEqual(result.opened, [sdk]);
    assert.deepEqual(result.requests, []);
    assert.deepEqual(result.posts, sdk ? ['/portal/api/purchase/' + fx.input.view.id + '/intent/start'] : [], result.log);
    assert.equal(result.dialogs.length, sdk ? 1 : 0, result.log);
    if (sdk) assert.match(result.dialogs[0].message, resumeKind === 'begin' ? /Step 1 of 2/ : /Step 2 of 2/);
    else assert.match(result.log, sdk === null ? /profile is unknown/ : /cannot be signed step by step/);
  }
});

test('with purchases off the mounted fixture and devnet Start buttons stop at the configuration answer', async (t) => {
  const server = await startHarness({ env: { DACS_SDK_PURCHASES: 'off', DACS_INTENT_APPROVAL: 'on' } });
  t.after(() => server.close());
  const request = globalThis.fetch;
  const start = await pageModule(t);
  for (const devnet of [false, true]) {
    const fx = await makeStagedFixture();
    const terms = fx.input.view.terms;
    terms.domain.chainIdentity = boot.chainIdentity;
    const { network, chainIdentity } = terms.domain;
    const transportBinding = { source: DEVNET_SOURCE, bindingVersion: 1, bindingId: 'fixture', network, chainIdentity,
      pinVersion: 1, endpoint: ORIGIN, transportAuthority: 'test' };
    terms.protocol = { jobId: terms.protocol.jobId, profile: devnet ? OFFLINE_PROFILE : FIXTURE_PROFILE, ...(devnet ? { transportBinding } : {}) };
    if (!devnet) terms.domain = { mode: 'simulated-fixture', network };
    const writeProfile = devnet
      ? { profile: 'devnet-agreement', evidenceMode: 'explicit-pinned-transport-single-node', network, transportBinding }
      : { profile: 'simulated-loopback', evidenceMode: 'simulated-fixture', network };
    const replies = [];
    const result = await click(start, fx, { writes: 'off' }, writeProfile, async (path, init) => {
      const response = await request(server.origin + path, init);
      const body = await response.json();
      replies.push([response.status, body.error]);
      return Response.json(body, { status: response.status });
    });
    assert.deepEqual(result.opened, [false]);
    assert.deepEqual(result.posts, ['/portal/api/purchase/' + fx.input.view.id + '/intent/start'], result.log);
    assert.deepEqual(replies, [[503, 'not_configured']]);
    assert.match(result.log, /sdk_part_missing: P19/);
    assert.deepEqual([result.dialogs, result.requests], [[], []]);
  }
});

test('an inconclusive purchase read leaves the outcome unknown and makes no Start request', async () => {
  for (const response of [
    () => Response.json({ error: 'unavailable', message: 'Status unavailable' }, { status: 503 }),
    () => new Response('{'),
    () => { throw new Error('Connection closed'); },
  ]) {
    const paths = [];
    const page = portalHarness(null, null, { page: 'hooked', pageSdk: true, transport: async (path) => {
      paths.push(path);
      return response();
    } });
    try {
      await assert.rejects(page.start(), /purchase status is unknown/i);
      assert.deepEqual(paths, ['/portal/api/purchase/TEST/view']);
      assert.equal(page.wallet.length, 0);
      assert.equal(page.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]'), null);
    } finally { page.destroy(); }
  }
});

test('purchase reads keep the details of an error and say when the status is unknown', async () => {
  const { context } = portalHarness(null, null);
  const read = () => context.api('/portal/api/purchase/TEST/view', {});
  for (const [code, status, message] of [
    ['buyer_access_closed', 409, 'Buyer access is closed.'],
    ['not_found', 404, 'Operation not found.'],
    ['not_configured', 503, 'Purchases are off.'],
    ['protocol_check_stale', 409, 'The purchase changed.'],
  ]) {
    context.fetch = async () => Response.json({ error: code, message }, { status });
    const shown = code === 'buyer_access_closed' ? message : `Purchase status is unknown. ${message}`;
    await assert.rejects(read(), { code, status, message: shown });
  }
  const timeout = new DOMException('Read timed out.', 'TimeoutError');
  context.fetch = async () => { throw timeout; };
  await assert.rejects(read(), { code: timeout.code, indeterminate: true, message: 'Purchase status is unknown. Read timed out.' });
});

test('the first read of a saved purchase shows the status message on one line', async (t) => {
  const document = fakeDocument(), sessionStorage = tabStorage(), posts = [];
  sessionStorage.setItem('dacs:TEST', 'saved');
  const window = Object.assign(new EventTarget(), { demos: { request: t.mock.fn() } });
  const location = { origin: ORIGIN, pathname: '/portal/purchase/TEST', hash: '' };
  const remove = { document: () => delete globalThis.document, Node: () => delete globalThis.Node, window: () => delete globalThis.window,
    location: () => delete globalThis.location, sessionStorage: () => delete globalThis.sessionStorage };
  for (const [name, value] of Object.entries({ document, Node, window, location, sessionStorage })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else remove[name]();
    });
  }
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path === '/portal/api/embedded-wallet/profile') return Response.json({ writes: 'off' });
    posts.push([path, JSON.parse(options.body)]);
    return Response.json({ error: 'unavailable', message: 'Status\n\u202eunavailable' }, { status: 503 });
  });
  await import('../public/portal/portal.js');
  await flush();
  assert.deepEqual(posts, [['/portal/api/purchase/TEST/view', { token: 'saved' }]]);
  assert.equal(document.getElementById('flow').textContent, 'Purchase status is unknown. Status unavailable');
  assert.equal(window.demos.request.mock.callCount(), 0);
});
