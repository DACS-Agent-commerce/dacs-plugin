// The production start.mjs with what the page knows of SDK purchases (`sdk`): only the wallet UI and the SDK session are
// replaced, at the absolute URLs the browser loads them from. The gate, the Start sequence and the delegation checker are real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { TP1_IDENTITY_RECORD, sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import * as portal from '../public/portal-intent/intent.mjs';
import { now, offlinePurchase, purchase } from './helpers/tp1-create-content.mjs';

import { createDurableRecordStore } from '../public/portal/embedded-wallet/effect-records.mjs';
import { createSessionBoundary } from '../public/portal/embedded-wallet/session-boundary.mjs';
import { createFakeLocks } from './helpers/wallet-fence-doubles.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';

const page = {};
export const sessionFactory = (args) => page.session(args);
export const createIndexedDbVaultStore = () => ({ get: async () => null });
export const mountEmbeddedWallet = (_root, options) => { page.options = options; return {}; };
export class EmbeddedWalletError extends Error {}
export const INTENT_SOURCE_PHASE_FENCE = true;
export const boundedJson = (url, opts) => page.bounded(url, opts);

const substitutes = new Set(['/portal/assets/embedded-wallet-bridge.mjs', '/portal/assets/embedded-wallet/ui.mjs',
  '/portal/assets/embedded-wallet/sdk-provider.mjs', '/portal/assets/embedded-wallet/bounded-http.mjs']);
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (substitutes.has(specifier)) return { url: import.meta.url, shortCircuit: true };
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
test.after(() => { hooks.deregister(); delete globalThis.indexedDB; });

const plain = offlinePurchase(portal), testnet = purchase(sameWireProfile);
const provider = { isDacsEmbeddedWallet: true, isLocked: () => false };

/** Opens the wallet as the page does and counts dialogs and signatures. */
async function open(options) {
  const w = { dialogs: [], signed: [], calls: [] };
  page.session = ({ approve, fenceSdk }) => {
    fenceSdk(class {});
    return { isLocked: () => false, getPublicAccount: () => ({ address: testnet.wallet }), request: async (args) => {
      const { method, params, effect } = args;
      w.calls.push(args);
      if (w.history && method === 'readEffectHistory') return w.history(params[0].lane);
      if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, identity: null, hash: null, records: [] } };
      if (!await approve({ method, address: testnet.wallet, message: params[0] })) return { success: false };
      w.signed.push(params[0]);
      const signature = 'signature';
      const submitted = effect ? await effect.submit(signature) : undefined;
      return { success: true, data: { signature, type: 'ed25519', address: testnet.wallet, ...(effect ? { submitted } : {}) } };
    } };
  };
  await start.openEmbeddedWallet({}, options);
  await page.options.sessionFactory({ approve: async (request) => { w.dialogs.push(request); w.onDialog?.(); request.onShown?.(); return true; } });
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
    if (String(url) === `/portal/api/purchase/${input.view.id}/wallet-check`) {
      const json = { id: input.view.id, ready: true };
      assert.equal(opts.accept(json, { status: 200 }), true);
      return { status: 200, json };
    }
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
  assert.deepEqual(result, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_unreadable', scope: null, recheck: false });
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

test('the page reads the create lane once and shows the wallet refusal or the signed history before Close', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const old = globalThis.indexedDB;
  globalThis.indexedDB = createFakeIndexedDb();
  t.after(() => { globalThis.indexedDB = old; });
  const w = await open({ sdk: true }), json = stageStartAnswer(testnet);
  const id = testnet.view.id, lane = JSON.stringify(['create', id]);
  const scope = { agreementHash: 'ab'.repeat(32), approvalRevision: 'start:' + 'cd'.repeat(32) };
  const saved = { operationId: id, deliveryId: 'del_1', requestHash: 'ef'.repeat(32), request: '{}', kind: 'create',
    ...scope, journalCapability: 'j'.repeat(43), relayCapabilities: [{ capability: 'r'.repeat(43), expiresAt: json.expiresAt }], confirmation: null };
  const store = createDescriptorStore({ indexedDB: globalThis.indexedDB });
  await store.commit(saved);
  json.start = { ...json.start, delegation: null, resume: { kind: 'create-recovery', delivery: { id: saved.deliveryId, state: 'claimed' } } };
  const posts = [], messages = [];
  page.bounded = async (url, opts) => {
    posts.push(url);
    assert.ok(opts.accept(json, { status: 200 }));
    return { status: 200, json };
  };
  const data = { lane, identity: { operationId: id, pinVersion: 'earlier' }, hash: '23'.repeat(32),
    records: [{ seq: 1, kind: 'signed', passId: 'first' }] };
  for (const [history, answer, code, held] of [
    [{ success: false, error: { code: 'wallet_unavailable', message: 'private' } }, 'readback_only', 'wallet_unavailable', 'The Agreement outcome is unknown.'],
    [{ success: true, data, error: null }, 'signed-held', null, 'The signed Agreement request is held. No broadcast is recorded.'],
  ]) {
    w.history = () => history;
    const result = await start.run({ id, token: 'token', address: testnet.wallet, api: () => assert.fail('unexpected view'),
      log: (message) => messages.push(message) });
    assert.deepEqual(result, { kind: 'recovery', answer, code, scope, recheck: false });
    assert.deepEqual(w.calls.splice(0), [{ method: 'readEffectHistory', params: [{ lane }] }]);
    assert.deepEqual(w.signed, []);
    assert.deepEqual(w.dialogs.splice(0).map(({ method, informationOnly, message }) => [method, informationOnly, message]),
      [['showRecoveryReadback', true, portal.describeRecovery(result)]]);
    if (code) assert.ok(portal.describeRecovery(result).includes('Code: wallet_unavailable'));
    assert.equal(posts.length, 1);
    assert.ok(posts.pop().endsWith('/start'));
    // After the wait the page also says that a purchase whose request a wallet fetched stays on hold.
    assert.deepEqual(messages.splice(0), ['This can take up to about 40 seconds.', `${held} This purchase stays on hold. Check its status again.`]);
    assert.deepEqual(await store.read(id), saved);
  }
});

test('after reopening the page each recovery reads the stored create history before its dialog', async (t) => {
  t.mock.method(Date, 'now', () => now);
  const old = globalThis.indexedDB;
  t.after(() => { globalThis.indexedDB = old; });
  const data = new Map(), indexedDB = createFakeIndexedDb({ data }), locks = createFakeLocks();
  const id = testnet.view.id, lane = JSON.stringify(['create', id]);
  const scope = { agreementHash: 'ab'.repeat(32), approvalRevision: 'start:' + 'cd'.repeat(32) };
  const saved = { operationId: id, deliveryId: 'del_1', requestHash: 'ef'.repeat(32), request: '{}', kind: 'create',
    ...scope, journalCapability: 'j'.repeat(43), relayCapabilities: [{ capability: 'r'.repeat(43), expiresAt: testnet.view.expiresAt }], confirmation: null };
  const store = createDescriptorStore({ indexedDB });
  await store.commit(saved);
  const effects = createDurableRecordStore({ indexedDB, locks });
  const fields = { operationId: id, lane, pinVersion: 'earlier', approvalRevision: scope.approvalRevision, passId: 'first' };
  const bytes = new TextEncoder().encode(JSON.stringify({ hash: 'ab'.repeat(32) }));
  await effects.append(lane, 0, { ...fields, kind: 'signed', bytes, workflow: 'create' });
  const json = stageStartAnswer(testnet);
  json.start = { ...json.start, delegation: null, resume: { kind: 'create-recovery', delivery: { id: saved.deliveryId, state: 'claimed' } } };
  globalThis.indexedDB = createFakeIndexedDb({ data });
  const w = await open({ sdk: true });
  const boundary = createSessionBoundary({ address: testnet.wallet, indexedDB: globalThis.indexedDB, locks });
  const order = [];
  w.onDialog = () => order.push('dialog');
  w.history = async key => {
    const history = await boundary.history(key);
    order.push('history');
    return { success: true, data: history, error: null };
  };
  page.bounded = async (url, opts) => {
    order.push(url.split('/').at(-1));
    assert.ok(opts.accept(json, { status: 200 }));
    return { status: 200, json };
  };
  const api = async (url, body) => {
    assert.deepEqual([url, body], ['/portal/api/purchase/' + id + '/view', { token: 'token' }]);
    order.push('view');
    return { id, status: 'settled_verified' };
  };
  for (const recheck of [false, true]) {
    if (recheck) await effects.append(lane, 1, { ...fields, kind: 'broadcast-started', stage: 'broadcast' });
    const before = await effects.history(lane);
    const result = await start.run({ id, token: 'token', address: testnet.wallet, api, log() {} });
    assert.deepEqual(result, { kind: 'recovery', answer: recheck ? 'broadcast-unknown' : 'signed-held', code: null, scope, recheck });
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.scope));
    assert.deepEqual(order.splice(0), recheck ? ['start', 'history', 'view', 'dialog'] : ['start', 'history', 'dialog']);
    assert.deepEqual(w.calls.splice(0), [{ method: 'readEffectHistory', params: [{ lane }] }]);
    assert.deepEqual(w.dialogs.splice(0).map(req => [req.informationOnly, req.message]), [[true, portal.describeRecovery(result)]]);
    assert.deepEqual(w.signed, []);
    assert.deepEqual(await effects.history(lane), before);
    assert.deepEqual(await store.read(id), saved);
  }
});
