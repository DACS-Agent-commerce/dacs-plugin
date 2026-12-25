// Start asks the delivery store whether an earlier call of this purchase is still running within its time limit.
// A slow call holds back a new Start without replacing it; a call that never ends stops holding after askWaitMs on the store's clock.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import express from 'express';
const SWITCH_ON = new URL('../src/sdk/switch-on.mjs', import.meta.url).href;
const begins = new WeakMap();
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const found = nextResolve(specifier, context);
    if (found.url !== SWITCH_ON || !context.parentURL?.endsWith('/src/portal/start-intent.mjs')) return found;
    globalThis.__askEarlierBegins = begins;
    const source = `import * as actual from ${JSON.stringify(SWITCH_ON)};
      export const invokeBuyerBegin = async (purchases, request) => (globalThis.__askEarlierBegins.get(purchases) ?? ((asked) => actual.invokeBuyerBegin(purchases, asked)))(request);`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, format: 'module', shortCircuit: true };
  },
});
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { createOperationStore, OperationError } = await import('../src/operations.mjs');
const { createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createStartIntents } = await import('../src/portal/start-intent.mjs');
const { PURCHASE_SERVICE_PASSIVE } = await import('../src/sdk/activation-seams.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { contentHash } = await import('@kynesyslabs/dacs');
const { openDatabase } = await import('../src/store/database.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const installedClient = await import('@kynesyslabs/dacs-client');
const { admittedSessionWorld, verifiedOffer } = await import('./helpers/admitted-session.mjs');
const { AGREEMENT_PROFILE } = await import('../src/sdk/purchase-hold.mjs');
const { makeStagedFixture, UUID_V4 } = await import('./helpers/start-staged-tp1-world.mjs');
const { saveRow } = await import('./helpers/switch-on-world.mjs');
const { now: NOW } = await import('./helpers/tp1-create-content.mjs');

test.after(() => { hook.deregister(); delete globalThis.__askEarlierBegins; });

const later = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

async function makeWorld(t, { askWaitMs = 30_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-ask-wait-'));
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const wallet = fx.input.wallet;
  const accountId = fx.input.view.terms.buyer.accountId;
  const clock = { at: NOW };
  t.mock.method(Date, 'now', () => clock.at);
  const db = openDatabase(join(dir, 'app.sqlite'));
  const ops = createOperationStore({ db, handoffSecret: 'ask-wait-secret'.repeat(3), now: () => clock.at });
  const accounts = { walletOwner: (addr) => db.prepare('SELECT account_id FROM wallets WHERE address = ?').get(addr)?.account_id };
  const proven = new WeakSet();
  const stagedStub = async () => { throw new Error('unexpected staged call'); };
  const purchases = Object.freeze({
    ...Object.fromEntries(PURCHASE_SERVICE_PASSIVE.map((k) => [k, () => { throw new OperationError('not_configured', 'passive off'); }])),
    portalOperation(id, token) {
      const op = ops.getByHandoff(id, token);
      if (!op || op.kind !== 'purchase') throw new OperationError('not_found', 'operation not found');
      return op;
    },
    portalEvidence() { return { paymentMode: 'native', reportedTxHash: null, protocol: { layers: {}, stage: 'identity' } }; },
    status(a, id) { return { operation: ops.get(a, id), history: ops.history(id) }; },
    planRunning: () => false,
    agreementIdentity: stagedStub, agreementDelegation: stagedStub, agreementIdentityAccept: stagedStub,
    agreementContextAccept: stagedStub, agreementPlan: stagedStub, agreementSubmit: stagedStub,
  });
  begins.set(purchases, async ({ args: { operationId } }) => {
    const op = ops.get(accountId, operationId);
    const challengeScope = { buyer: fx.scope.buyer, seller: fx.scope.seller, jobId: op.terms.protocol.jobId, listingPin: fx.scope.listingPin, generatedAt: fx.generatedAt };
    const proofPayload = JSON.parse(fx.proofMessage.slice('dacs-session-begin:v1:'.length));
    const protocol = { ...op.state.protocol, sessionBegin: { requestId: UUID_V4, scope: { ...fx.scope, jobId: op.terms.protocol.jobId }, challengeScope, proofPayload, buyerProofMessage: fx.proofMessage }, contextScopeHash: fx.scope.contextScopeHash, challengeScope };
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ ...op.state, protocol }), operationId);
    return { operation: ops.get(accountId, operationId), message: fx.proofMessage };
  });
  let delivery;
  const starts = createStartIntents({
    purchases, accounts, now: () => clock.at, paidWriteFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
    chain: { getAddressNonce: async () => fx.input.start.wallet.plannedNonce - 1 },
    readPurchase: (id, token) => { const op = ops.getByHandoff(id, token); if (op) proven.add(op); return op; },
    admittedBindingFor: async (op) => (proven.has(op) ? Object.freeze({ state: 'admitted', wallet }) : null),
    isAsking: (id) => delivery.isAsking(id),
  });
  delivery = createAgreementCreateDelivery({
    db, starts, signedLane: createSignedLaneReader({ db }), now: () => clock.at, askWaitMs,
    gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false },
  });
  const router = createPortalRouter({
    config: { publicOrigin: 'https://portal.example', intentApproval: 'on', portalAutoAdvance: 'off' },
    db, accounts, purchases, now: () => clock.at, logger: createLogger({ level: 'error', sink: () => {} }),
    createDelivery: { forOperation: () => null, askClient: delivery.askClient },
    startIntents: starts,
  });
  const server = http.createServer(express().use(router));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, new Date(clock.at).toISOString());
  db.prepare("INSERT INTO wallets VALUES (?, ?, 'ed25519', ?, 'link-challenge')").run(wallet, accountId, new Date(clock.at).toISOString());
  const add = (key, jobId) => {
    const { operation, handoffToken } = ops.createIdempotent({
      accountId, kind: 'purchase', idempotencyKey: key, request: {}, status: 'agreement_pending',
      terms: fx.input.view.terms, termsHash: fx.input.view.termsHash, jobId,
      state: { protocol: { stage: 'identity', listing: fx.input.start.listing } },
      expiresAt: new Date(clock.at + 120_000).toISOString(),
    });
    return { id: operation.id, token: handoffToken };
  };
  const first = add('first', fx.scope.jobId);
  const second = add('second', `${fx.scope.jobId}-2`);
  const postStart = async ({ id, token }) => {
    const res = await fetch(`${origin}/portal/api/purchase/${id}/intent/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, address: wallet, buyerClick: true }),
    });
    return { status: res.status, body: await res.json() };
  };
  return { clock, delivery, starts, first, second, postStart };
}

test('intent/start refuses while an earlier askClient call runs, and goes on once it ends', async (t) => {
  const w = await makeWorld(t), started = later(), release = later();
  assert.equal(typeof w.delivery.isAsking, 'function');
  assert.equal(w.delivery.isAsking(w.first.id), false);

  const running = w.delivery.askClient({
    operationId: w.first.id,
    journal: null,
    ask: async () => { started.resolve(); await release.promise; return 'done'; },
    readBack: async () => 'readback',
  });
  await started.promise;
  assert.equal(w.delivery.isAsking(w.first.id), true);
  assert.equal(w.delivery.isAsking(w.second.id), false);

  // This purchase refuses without creating or replacing a Start; another purchase is unaffected.
  const held = await w.postStart(w.first);
  assert.deepEqual([held.status, held.body.error], [409, 'intent_refused']);
  assert.match(held.body.message, /earlier step of this purchase is still being finished/i);
  assert.equal(w.starts.current(w.first.id), null);
  const secondStart = await w.postStart(w.second);
  assert.equal(secondStart.status, 200, JSON.stringify(secondStart.body));

  release.resolve();
  assert.equal(await running, 'done');
  assert.equal(w.delivery.isAsking(w.first.id), false);
  const firstAfter = await w.postStart(w.first);
  assert.equal(firstAfter.status, 200, JSON.stringify(firstAfter.body));
});

test('a call that never ends stops holding intent/start after askWaitMs on the store clock', async (t) => {
  const askWaitMs = 30_000;
  const w = await makeWorld(t, { askWaitMs }), started = later(), release = later();
  const stuck = w.delivery.askClient({
    operationId: w.first.id,
    journal: null,
    ask: async () => { started.resolve(); await release.promise; return 'late'; },
    readBack: async () => 'readback',
  });
  await started.promise;

  // Just before the limit: still held.
  w.clock.at += askWaitMs - 1;
  assert.equal(w.delivery.isAsking(w.first.id), true);
  const stillHeld = await w.postStart(w.first);
  assert.deepEqual([stillHeld.status, stillHeld.body.error], [409, 'intent_refused']);

  // At the limit: no longer held for good.
  w.clock.at += 1;
  assert.equal(w.delivery.isAsking(w.first.id), false);
  assert.equal((await w.postStart(w.first)).status, 200);

  // Clean up so the test exits cleanly.
  release.resolve();
  await stuck;
});

test('hold counts only from the oldest running call, and a backward clock jump holds nothing longer than one wait', async (t) => {
  const askWaitMs = 30_000;
  const w = await makeWorld(t, { askWaitMs }), firstStarted = later(), releaseFirst = later(), secondStarted = later(), releaseSecond = later(), otherStarted = later(), releaseOther = later();
  t.after(() => { releaseFirst.resolve(); releaseSecond.resolve(); releaseOther.resolve(); });
  const firstCall = w.delivery.askClient({
    operationId: w.first.id, journal: null,
    ask: async () => { firstStarted.resolve(); await releaseFirst.promise; return 'first'; },
    readBack: async () => 'readback',
  });
  await firstStarted.promise;

  // A second call at 29 s waits behind the first and must not lengthen the hold past 30 s.
  w.clock.at += askWaitMs - 1_000;
  assert.equal(w.delivery.isAsking(w.first.id), true);
  const secondCall = w.delivery.askClient({
    operationId: w.first.id, journal: null,
    ask: async () => { secondStarted.resolve(); await releaseSecond.promise; return 'second'; },
    readBack: async () => 'readback',
  });
  w.clock.at += 1_000;
  assert.equal(w.delivery.isAsking(w.first.id), false);
  assert.equal((await w.postStart(w.first)).status, 200);

  // Once the second call has its turn, it holds a Start for one whole wait of its own.
  releaseFirst.resolve();
  await firstCall;
  await secondStarted.promise;
  assert.equal(w.delivery.isAsking(w.first.id), true);
  w.clock.at += askWaitMs - 1;
  assert.equal(w.delivery.isAsking(w.first.id), true);
  w.clock.at += 1;
  assert.equal(w.delivery.isAsking(w.first.id), false);
  releaseSecond.resolve();
  await secondCall;

  // A clock jumping backwards must not extend the hold beyond one wait.
  const otherCall = w.delivery.askClient({
    operationId: w.second.id, journal: null,
    ask: async () => { otherStarted.resolve(); await releaseOther.promise; return 'other'; },
    readBack: async () => 'readback',
  });
  await otherStarted.promise;
  assert.equal(w.delivery.isAsking(w.second.id), true);
  w.clock.at -= 50_000;
  assert.equal(w.delivery.isAsking(w.second.id), false);

  releaseOther.resolve();
  await otherCall;
});

test('composed app with real switch-on wiring refuses intent/start while protocol/recheck hangs', async (t) => {
  const entered = later(), release = later();
  const baseClient = {
    ...installedClient,
    createPurchaseService(options) {
      const built = installedClient.createPurchaseService(options);
      if (options.passiveOnly === true) return built;
      return {
        ...built,
        async protocolRecheck() {
          entered.resolve();
          await release.promise;
          return { operation: null, verification: { outcome: 'readback_only' } };
        },
      };
    },
  };
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const w = await admittedSessionWorld(t, {
    settings: { intentApproval: 'on' },
    appOptions: {
      purchaseClientNamespace: baseClient,
      listingVerifierFactory: () => ({
        verify: async () => ({
          ...verifiedOffer({ listing: fx.input.start.listing, seller: fx.input.view.terms.seller.claim, payee: fx.input.view.terms.seller.payee }),
          anchor: fx.input.view.terms.listing.anchor,
        }),
      }),
    },
  });
  const buyer = await w.linkBuyer();
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const terms = {
    ...fx.input.view.terms,
    approvalExpiresAt: expiresAt,
    buyer: { accountId: buyer.accountId, wallet: buyer.wallet },
    protocol: {
      ...fx.input.view.terms.protocol,
      profile: AGREEMENT_PROFILE,
      sellerAgent: new URL(fx.input.start.listing.seller.publicEndpoint).origin,
    },
  };
  const { operation, handoffToken } = w.h.app.services.ops.createIdempotent({
    accountId: buyer.accountId, kind: 'purchase', idempotencyKey: 'composed-hanging-recheck', request: {}, status: 'agreement_pending',
    terms, termsHash: contentHash(terms), jobId: fx.scope.jobId,
    state: { protocol: { stage: 'identity', listing: fx.input.start.listing } },
    expiresAt,
  });
  saveRow(w.h, { operationId: operation.id, accountId: buyer.accountId, wallet: buyer.wallet });

  const recheckPromise = fetch(`${w.h.origin}/portal/api/purchase/${operation.id}/protocol/recheck`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: handoffToken }),
  });
  const outcome = await Promise.race([
    entered.promise.then(() => 'entered'),
    recheckPromise.then(async (res) => `recheck returned ${res.status}: ${await res.text()}`),
  ]);
  assert.equal(outcome, 'entered');

  const heldRes = await fetch(`${w.h.origin}/portal/api/purchase/${operation.id}/intent/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: handoffToken, address: buyer.wallet, buyerClick: true }),
  });
  const heldBody = await heldRes.json();
  assert.deepEqual([heldRes.status, heldBody.error], [409, 'intent_refused'], JSON.stringify(heldBody));
  assert.match(heldBody.message, /earlier step of this purchase is still being finished/i);
  assert.equal(w.h.app.services.switchOn.starts.current(operation.id), null);

  release.resolve();
  await recheckPromise.catch(() => {});
});
