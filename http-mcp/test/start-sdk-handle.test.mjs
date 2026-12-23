// The production start.mjs with what the page knows of SDK purchases (`sdk`): only the wallet UI and the SDK session are
// replaced, at the absolute URLs the browser loads them from. The gate, the Start sequence and the delegation checker are real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { TP1_IDENTITY_RECORD, sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import * as portal from '../public/portal-intent/intent.mjs';
import { now, offlinePurchase, purchase } from './helpers/tp1-create-content.mjs';

const page = globalThis.__startPage = {};
const sources = {
  '/portal/assets/embedded-wallet-bridge.mjs': 'export const sessionFactory = (args) => globalThis.__startPage.session(args);',
  '/portal/assets/embedded-wallet/ui.mjs': 'export const createIndexedDbVaultStore = () => ({ get: async () => null }); export const mountEmbeddedWallet = (_root, options) => { globalThis.__startPage.options = options; return {}; };',
  '/portal/assets/embedded-wallet/sdk-provider.mjs': 'export class EmbeddedWalletError extends Error {} export const INTENT_SOURCE_PHASE_FENCE = true;',
};
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (sources[specifier]) return { url: `data:text/javascript,${encodeURIComponent(sources[specifier])}`, shortCircuit: true };
  if (specifier === '/portal/assets/seller-session-delegation.mjs') return next(new URL('../public/portal/seller-session-delegation.mjs', import.meta.url).href, context);
  return next(specifier, context);
} });
globalThis.indexedDB = { open() {
  const request = {};
  queueMicrotask(() => { request.result = { transaction() {
    const tx = { objectStore: () => ({ add() { queueMicrotask(() => tx.oncomplete()); } }) };
    return tx;
  } }; request.onsuccess(); });
  return request;
} };
globalThis.location ??= new URL('https://portal.example/');
const start = await import('../public/portal-intent/start.mjs');
test.after(() => { hooks.deregister(); delete globalThis.__startPage; delete globalThis.indexedDB; });

const plain = offlinePurchase(portal), testnet = purchase(sameWireProfile);
const provider = { isDacsEmbeddedWallet: true, isLocked: () => false };
/** Opens the wallet as the page does and counts dialogs and signatures. */
async function open(options) {
  const w = { dialogs: [], signed: [] };
  page.session = ({ approve, fenceSdk }) => {
    fenceSdk(class {});
    return { isLocked: () => false, getPublicAccount: () => ({ address: plain.wallet }), request: async ({ method, params }) => {
      if (!await approve({ method, address: plain.wallet, message: params[0] })) return { success: false };
      w.signed.push(params[0]);
      return { success: true, data: { signature: 'signature' } };
    } };
  };
  await start.openEmbeddedWallet({}, options);
  await page.options.sessionFactory({ approve: async (request) => { w.dialogs.push(request); return true; } });
  return w;
}
const run = (input, needs, posts = []) => start.run({ id: input.view.id, token: 'token', address: input.wallet, provider, log() {},
  api: async (path) => { posts.push(path); if (path.endsWith('/start')) return { ...input.view, start: { ...input.start, needs } }; throw new Error('stop after the first signatures'); } });

test('production start.mjs covers a Start as before when the caller passes no sdk option, and refuses it for its profile before any request when the caller passes null', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const asked = { provider, terms: plain.view.terms }, needs = { identitySignature: true };
  for (const sdk of [null, 'off']) {
    const w = await open({ sdk }), posts = [];
    assert.throws(() => start.covers(asked), { code: 'intent_mismatch', field: 'profile' });
    await assert.rejects(run(plain, needs, posts), { code: 'intent_mismatch', field: 'profile' });
    assert.deepEqual([posts, w.dialogs, w.signed], [[], [], []]);
  }
  for (const options of [undefined, {}, { sdk: undefined }, { sdk: false }]) {
    const w = await open(options);
    assert.equal(start.covers(asked), true);
    await assert.rejects(run(plain, needs), /stop after the first signatures/);
    assert.deepEqual([w.dialogs.length, w.signed.length], [1, 1]);
  }
});

test('production start.mjs covers only a matching testnet purchase once SDK purchases are on, and still asks for the fee ceiling', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const w = await open({ sdk: true }), { terms } = testnet.view;
  assert.equal(start.covers({ provider, terms: plain.view.terms }), false);
  assert.equal(start.covers({ provider, terms }), true);
  assert.equal(start.covers({ provider, terms: { ...terms, protocol: { ...terms.protocol, wireProfile: { ...terms.protocol.wireProfile, revision: 'TP-1.1' } } } }), false);
  await assert.rejects(run(testnet, {}), { code: 'intent_mismatch', field: 'fee' });
  assert.deepEqual([w.dialogs, w.signed], [[], []]);
});

test('a Start without SDK purchases still checks its app-session authorization against the approved record', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const input = offlinePurchase(portal), { payload } = purchase(sameWireProfile).start.delegation;
  input.view.terms.protocol.sellerTransport = { delegation: true };
  const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  input.view.termsHash = sha256Hex(canonicalize(input.view.terms));
  input.start.delegation = { payload };
  const w = await open({});
  await assert.rejects(run(input, { identitySignature: true, delegationSignature: true }), /stop after the first signatures/);
  assert.equal(w.signed.length, 2);
  assert.equal(payload.profile.chainIdentity, TP1_IDENTITY_RECORD.chainIdentity);
  input.start.delegation = { payload: { ...payload, profile: { ...payload.profile, chainIdentity: 'ab'.repeat(32) } } };
  const other = await open({});
  await assert.rejects(run(input, { identitySignature: true, delegationSignature: true }), { code: 'intent_mismatch', field: 'delegation' });
  assert.deepEqual([other.dialogs, other.signed], [[], []]);
});
