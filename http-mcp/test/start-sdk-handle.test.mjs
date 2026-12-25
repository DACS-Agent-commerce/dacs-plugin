// The production start.mjs with what the page knows of SDK purchases (`sdk`): only the wallet UI and the SDK session are
// replaced, at the absolute URLs the browser loads them from. The gate, the Start sequence and the delegation checker are real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { TP1_IDENTITY_RECORD, sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import * as portal from '../public/portal-intent/intent.mjs';
import { now, offlinePurchase, purchase } from './helpers/tp1-create-content.mjs';

const page = globalThis.__startPage = {};
const sources = {
  '/portal/assets/embedded-wallet-bridge.mjs': 'export const sessionFactory = (args) => globalThis.__startPage.session(args);',
  '/portal/assets/embedded-wallet/ui.mjs': 'export const createIndexedDbVaultStore = () => ({ get: async () => null }); export const mountEmbeddedWallet = (_root, options) => { globalThis.__startPage.options = options; return {}; };',
  '/portal/assets/embedded-wallet/sdk-provider.mjs': 'export class EmbeddedWalletError extends Error {} export const INTENT_SOURCE_PHASE_FENCE = true;',
  '/portal/assets/embedded-wallet/bounded-http.mjs': 'export const boundedJson = (url, opts) => globalThis.__startPage.bounded(url, opts);',
};
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (sources[specifier]) return { url: `data:text/javascript,${encodeURIComponent(sources[specifier])}`, shortCircuit: true };
  if (specifier === '/portal/assets/seller-session-delegation.mjs') return next(new URL('../public/portal/seller-session-delegation.mjs', import.meta.url).href, context);
  if (specifier === '/portal/assets/seller-text.mjs') return next(new URL('../public/portal/seller-text.mjs', import.meta.url).href, context);
  if (/^\/portal\/assets\/agreement-create-(descriptor|journal)\.mjs$/.test(specifier)) return next(new URL(`../public/portal/${specifier.split('/').at(-1)}`, import.meta.url).href, context);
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
    return { isLocked: () => false, getPublicAccount: () => ({ address: testnet.wallet }), request: async ({ method, params, effect }) => {
      if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, identity: null, hash: null, records: [] } };
      if (!await approve({ method, address: testnet.wallet, message: params[0] })) return { success: false };
      w.signed.push(params[0]);
      const signature = 'signature';
      const submitted = effect ? await effect.submit(signature) : undefined;
      return { success: true, data: { signature, type: 'ed25519', address: testnet.wallet, ...(effect ? { submitted } : {}) } };
    } };
  };
  await start.openEmbeddedWallet({}, options);
  await page.options.sessionFactory({ approve: async (request) => { w.dialogs.push(request); request.onShown?.(); return true; } });
  return w;
}
function stageStartAnswer(input, { feeCeilingOs = PAID_WRITE_FEE_CEILING_OS, delegationPayload = input.start.delegation?.payload } = {}) {
  const message = delegationPayload ? `dacs-seller-http:v1:delegation:${portal.canonicalJson(delegationPayload)}` : null;
  return {
    id: input.view.id, status: 'agreement_pending', terms: input.view.terms, termsHash: input.view.termsHash,
    delivery: null, expiresAt: input.view.expiresAt,
    ...(feeCeilingOs !== undefined ? { paidWriteFeeCeilingOs: feeCeilingOs } : {}),
    start: { intent: input.start.intent, listing: input.start.listing, delegation: delegationPayload ? { payload: delegationPayload, message } : null, wallet: input.start.wallet, resume: null },
  };
}

const run = (input, answerOpts = {}, posts = []) => {
  page.bounded = async (url, opts) => {
    posts.push(String(url));
    if (String(url).endsWith('/start')) {
      const json = stageStartAnswer(input, answerOpts);
      if (opts.accept(json, { status: 200 }) !== true) throw Object.assign(new Error('bounded_shape'), { code: 'bounded_shape' });
      return { status: 200, json };
    }
    throw new Error('stop after the first signature');
  };
  return start.run({ id: input.view.id, token: 'token', address: input.wallet, api: async () => ({}), log() {} });
};

test('production start.mjs covers a Start as before when the caller passes no sdk option, and refuses it for its profile before any request when the caller passes null', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const asked = { provider, terms: plain.view.terms };
  for (const sdk of [null, 'off']) {
    const w = await open({ sdk }), posts = [];
    assert.throws(() => start.covers(asked), { code: 'intent_mismatch', field: 'profile' });
    await assert.rejects(run(testnet, {}, posts), { code: 'intent_mismatch', field: 'profile' });
    assert.deepEqual([posts, w.dialogs, w.signed], [[], [], []]);
  }
  for (const options of [undefined, {}, { sdk: undefined }, { sdk: false }]) {
    const w = await open(options);
    assert.equal(start.covers(asked), true);
    assert.equal(start.covers({ provider, terms: testnet.view.terms }), false);
    assert.deepEqual([w.dialogs, w.signed], [[], []]);
  }
});

test('production start.mjs covers only a matching testnet purchase once SDK purchases are on, forwards the fee ceiling, and refuses a missing ceiling', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const w = await open({ sdk: true }), { terms } = testnet.view;
  assert.equal(start.covers({ provider, terms: plain.view.terms }), false);
  assert.equal(start.covers({ provider, terms }), true);
  assert.equal(start.covers({ provider, terms: { ...terms, protocol: { ...terms.protocol, wireProfile: { ...terms.protocol.wireProfile, revision: 'TP-1.1' } } } }), false);
  await assert.rejects(run(testnet, { feeCeilingOs: null }), { code: 'bounded_shape' });
  assert.deepEqual([w.dialogs, w.signed], [[], []]);
  await assert.rejects(run(testnet), (err) => err.outcomeUnknown === true && /outcome unknown/i.test(err.message) && /stop after the first signature/.test(err.cause?.message ?? ''));
  assert.deepEqual([w.dialogs.length, w.signed.length], [1, 1]);
});

test('production start.mjs returns the answer of the Start sequence itself', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const w = await open({ sdk: true }), json = stageStartAnswer(testnet);
  let rechecked = 0;
  json.start = { ...json.start, delegation: null, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } };
  page.bounded = async (_url, opts) => {
    assert.equal(opts.accept(json, { status: 200 }), true);
    return { status: 200, json };
  };
  const result = await start.run({ id: testnet.view.id, token: 'token', address: testnet.wallet, api: async () => ({}), recheck: async () => { rechecked += 1; return {}; }, log() {} });
  assert.deepEqual(result, { kind: 'recovery', answer: 'readback_only', code: 'not_read', scope: null, recheck: false });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual([w.dialogs.map(({ method, informationOnly }) => [method, informationOnly]), w.signed, rechecked], [[['showRecoveryReadback', true]], [], 0]);
});

test('a testnet Start checks its app-session authorization against the approved record before dialog or signing', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const { payload } = testnet.start.delegation;
  assert.equal(payload.profile.chainIdentity, TP1_IDENTITY_RECORD.chainIdentity);
  const w = await open({ sdk: true });
  await assert.rejects(run(testnet, { delegationPayload: { ...payload, profile: { ...payload.profile, chainIdentity: 'ab'.repeat(32) } } }), { code: 'intent_mismatch', field: 'delegation' });
  assert.deepEqual([w.dialogs, w.signed], [[], []]);
});
