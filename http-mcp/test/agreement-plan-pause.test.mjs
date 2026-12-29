import { requestFor, signingProtocol } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createAccountService } from '../src/accounts.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { createStopFileCheckSync } from '../src/stop-file.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { BUYER, HOUR, PUBLIC_ORIGIN, recordingLogger } from './helpers/relay-world.mjs';

// The page opens this fixture through its usual lazy bridge import.
export function openEmbeddedWallet(panel, { onProviderReady }) {
  onProviderReady(panel.provider);
  return {};
}

async function purchase(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'plan-'));
  const db = openDatabase(join(dataDir, 'state.db'));
  t.after(() => { db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const now = Date.now, deadline = now() + HOUR, logger = recordingLogger();
  const signing = signingProtocol({ generatedAt: deadline - HOUR });
  const accounts = createAccountService({ db, builtinIssuer: 'builtin', now });
  const { id: accountId } = accounts.resolveFromToken({ issuer: 'external', subject: 'buyer' });
  db.prepare("INSERT INTO wallets VALUES (?, ?, 'ed25519', ?, 'link')").run(BUYER, accountId, new Date().toISOString());
  const ops = createOperationStore({ db, handoffSecret: 'test'.repeat(10), now });
  const terms = {
    buyer: { accountId, wallet: BUYER }, seller: { claim: 'seller', payee: 'recipient' },
    listing: { listingId: 'item', version: 1, contentHash: 'a'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' },
    network: 'test', domain: { mode: 'simulated-fixture', network: 'test' }, protocol: { jobId: signing.planned.draft.jobId },
  };
  const { operation: { id }, handoffToken: token } = ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: 'order', request: {}, status: 'agreement_pending',
    terms, termsHash: 'b'.repeat(64), expiresAt: new Date(deadline).toISOString(),
    state: { protocol: { stage: 'identity', identity: { message: 'presentation' } } },
  });
  createRecoveryRows({ db, now }).create({ operationId: id, accountId, wallet: BUYER, accounts, currentBindingDigest: () => 'c'.repeat(64) });
  const stopSync = createStopFileCheckSync({ dataDir, logger });
  const stopGuard = createStopGuard({ stopped: stopSync, db, dataDir, now, logger });
  stopGuard.start();
  const read = () => ops.get(accountId, id);
  const save = protocol => ops.transition(id, 'agreement_pending', 'agreement_pending', { state: { protocol } });
  const submissions = [];
  const purchases = {
    portalOperation: ops.getByHandoff,
    status: () => ({ operation: read() }),
    portalEvidence: ({ state }) => ({ protocol: { stage: state.protocol.stage, revision: state.protocol.revision, layers: {} } }),
    planRunning: () => false,
    agreementIdentity: () => ({ operation: read(), message: 'presentation' }),
    agreementPlan({ signature }) {
      if (signature) save(signing);
      const operation = read();
      return { operation, request: { ...requestFor(operation.state.protocol.planned), summary: { ...terms.price, payee: terms.seller.payee, deadline } } };
    },
    agreementSubmit({ agreementSignature }) {
      submissions.push(agreementSignature);
      return { operation: save({ ...read().state.protocol, revision: signing.revision + 1, signatures: { agreement: agreementSignature } }) };
    },
  };
  const config = { dataDir, publicOrigin: PUBLIC_ORIGIN, embeddedWallet: { writes: 'off' }, portalAutoAdvance: 'off' };
  const router = createPortalRouter({ config, db, accounts, purchases, stopSync, stopGuard, logger, now });
  const server = express().use(router).listen(0, '127.0.0.1');
  t.after(async () => {
    await router.drainPurchasePolls();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stop = join(dataDir, 'KILL');
  return {
    id, token, origin, read, submissions, agreementMessage: signing.planned.agreementMessage, paused: () => stopGuard.isSuspended(id),
    pause() {
      writeFileSync(stop, '');
      try { stopGuard.isPaused({ operationId: id, route: 'agreement/plan' }); } finally { unlinkSync(stop); }
    },
    suspendSeller() {
      save({ ...read().state.protocol, sellerSuspension: { id: 'pause', cause: 'seller_stopped', at: new Date().toISOString() } });
    },
  };
}

async function page(t, { pause, seller, refusal, unreadable } = {}) {
  const order = await purchase(t);
  const { id, token, origin } = order, path = `/portal/api/purchase/${id}/`;
  const document = fakeDocument(), window = new Node('window'), element = name => document.getElementById(name);
  const requests = [], signs = [], views = [];
  window.demos = { request: assert.fail };
  element('embedded-wallet').provider = {
    isDacsEmbeddedWallet: true,
    writeProfile: () => ({ profile: 'simulated-loopback', evidenceMode: 'simulated-fixture', network: 'test', methods: ['sendTransaction'] }),
    request({ method, params }) {
      if (method === 'connect') return { data: BUYER };
      assert.equal(method, 'sign');
      signs.push(params[0]);
      return 'fixture signature';
    },
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier === '/portal/assets/embedded-wallet-bridge.mjs' ? { url: import.meta.url, shortCircuit: true } : next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const globals = {
    Node, document, window, location: { pathname: `/portal/purchase/${id}`, hash: `#t=${token}` },
    history: { replaceState() {} }, sessionStorage: { setItem() {} }, localStorage: { getItem: () => null, removeItem() {} },
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else Reflect.deleteProperty(globalThis, key); });
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const send = globalThis.fetch;
  const initial = await send(origin + path + 'view', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  let answered = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/profile')) return Response.json({ writes: 'off' });
    assert.ok(url.startsWith(path));
    const action = url.slice(path.length), body = JSON.parse(options.body);
    requests.push([action, body]);
    if (action === 'view' && answered && unreadable) return new Response('{');
    const response = requests.length === 1 ? initial : await send(origin + url, options);
    if (action === 'view') views.push(await response.clone().json());
    if (action === 'agreement/plan' && body.signature && response.ok) {
      await response.json();
      answered = true;
      if (pause) order.pause();
      if (seller) order.suspendSeller();
      if (refusal) return Response.json({ error: refusal, message: 'Paused' }, { status: 409 });
      throw new Error('No response');
    }
    return response;
  });
  await import(`../public/portal/portal.js?purchase=${id}`);
  await flush();
  await element('use-embedded').fire('click');
  await element('connect').fire('click');
  const button = () => element('flow').querySelector('[id="dacs-sign-agreement"]');
  const first = button();
  assert.ok(first, element('flow').text + element('log').text);
  await first.fire('click');
  assert.ok(answered, element('log').text);
  const plans = () => requests.filter(([action]) => action === 'agreement/plan').map(([, body]) => body);
  return { ...order, signs, plans, views, button, first, requests };
}

function waiting(p) {
  assert.deepEqual(p.plans(), [{ token: p.token, signature: 'fixture signature' }]);
  assert.deepEqual(p.signs, ['presentation']);
  assert.deepEqual(p.submissions, []);
  assert.equal(p.requests.at(-1)[0], 'view');
  assert.equal(p.read().state.protocol.planned.agreementMessage, p.agreementMessage);
}

function continued(p) {
  assert.deepEqual(p.plans(), [{ token: p.token, signature: 'fixture signature' }, { token: p.token }]);
  assert.deepEqual(p.signs, ['presentation', p.agreementMessage]);
  assert.deepEqual(p.submissions, ['fixture signature']);
  assert.equal(p.paused(), false);
}

for (const refusal of [undefined, 'writes_stopped']) {
  test(`a saved pause waits for a new click after ${refusal ?? 'a lost plan reply'}`, async t => {
    const p = await page(t, { pause: true, refusal });
    assert.equal(p.views[2].writesSuspended, true);
    assert.equal(p.views[2].writesStopped, undefined);
    waiting(p);
    assert.equal(p.paused(), true);
    assert.ok(p.button() && p.button() !== p.first);
    await p.button().fire('click');
    continued(p);
  });
}

for (const refusal of ['writes_stopped', 'writes_suspended', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout', 'seller_refused', 'seller_suspended']) {
  test(`the page draws the saved plan and waits after ${refusal} even with a clear view`, async t => {
    const p = await page(t, { refusal });
    waiting(p);
    assert.equal(p.views.at(-1).writesSuspended, false);
    assert.ok(p.button() && p.button() !== p.first);
  });
}

test('a seller suspension in the fresh view waits for a click', async t => {
  const p = await page(t, { seller: true });
  waiting(p);
  assert.equal(p.views.at(-1).sellerSuspension.id, 'pause');
  assert.equal(p.views.at(-1).writesSuspended, false);
  assert.ok(p.button() && p.button() !== p.first);
});

test('an unreadable view leaves the saved plan and pause in place', async t => {
  const p = await page(t, { pause: true, unreadable: true });
  waiting(p);
  assert.equal(p.paused(), true);
});

test('a lost plan reply with a clear view continues once from the saved plan', async t => {
  continued(await page(t));
});
