// Guarded portal routes, passive readback, simulated and native relay stop behavior,
// filesystem stop states, durable suspensions, explicit resume, /health and commit-failure recovery.
import { requestFor, signingProtocol } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { OperationError, SellerRefusedError } from '@kynesyslabs/dacs-client';
import { contentHash } from '@kynesyslabs/dacs';
import { openDatabase } from '../src/store/database.mjs';
import { createAccountService } from '../src/accounts.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createChallengeService } from '../src/wallet/challenges.mjs';
import { createStopFileCheck, createStopFileCheckSync } from '../src/stop-file.mjs';
import { createStopGuard, createStopOwner } from '../src/stop-guard.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createAgreementCreateDelivery } from '../src/portal/agreement-create-delivery.mjs';
import { endAgreement, shownPurchase } from '../src/sdk/unsent-agreement.mjs';
import { createSignedLaneReader } from '../src/wallet/signed-relay-admission.mjs';
import { createWalletRpcRouter, WALLET_RPC_PATH } from '../src/portal/wallet-rpc.mjs';
import { createPurchaseReportRecorder } from '../src/portal/purchase-report-evidence.mjs';
import { createLogger } from '../src/util/log.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { startHarness } from './helpers/harness.mjs';
import { linkedUser } from './helpers/flows.mjs';
import { postJson, purchaseArgs, switchOnHarness } from './helpers/switch-on-world.mjs';
import { START_ROUTES, startBody } from './helpers/start-routes.mjs';
import { BINDING_PATH, BUYER, HOUR, PUBLIC_ORIGIN, RPC_PATH, leasedRelease, nodeRead, openHeldTransport, readback, seedPurchase, testClock } from './helpers/relay-world.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const HASH_A = 'a'.repeat(64);
const SILENT_LOGGER = createLogger({ level: 'error', sink: () => {} });

const GUARDED_ORDINARY_ROUTES = [
  'challenge', 'approve', 'handoff', 'native-payment/lane', 'decline',
  'agreement/identity', 'agreement/plan', 'agreement/sign',
  'completion/request', 'completion/countersign', 'protocol/recheck',
];
const GUARDED_START_ROUTES = [
  'intent/start', 'intent/begin', 'intent/delegation', 'intent/presentation', 'intent/context', 'intent/sign',
];
const PASSIVE_ROUTES = ['view', 'native-payment/readback', 'withdraw-approval'];
const SPECIAL_ROUTES = ['report', 'auto/recheck', 'wallet-check'];

function listenApp(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      origin: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => { server.close(done); server.closeAllConnections?.(); }),
    });
  }));
}

async function postRaw(origin, path, body, headers = {}) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  let parsed = null;
  try { parsed = await response.json(); } catch { /* non-json */ }
  return { status: response.status, body: parsed };
}

function collectPurchaseRoutes(router) {
  const found = new Set();
  for (const layer of router.stack) {
    if (!layer.route) continue;
    const paths = [layer.route.path].flat();
    for (const p of paths) {
      if (typeof p === 'string' && p.startsWith('/portal/api/purchase/:id/')) {
        found.add(p.slice('/portal/api/purchase/:id/'.length));
      }
    }
  }
  return found;
}

function signingPurchase() {
  const protocol = signingProtocol();
  return { status: 'agreement_pending', state: { protocol }, jobId: protocol.planned.draft.jobId };
}

function makeMountedPortal(t, { portalAutoAdvance = 'off', intentApproval = 'off', purchasesOverride = {}, withRecorder = true, stopCallback, endPurchase = null, routerOptions = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-portal-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const db = openDatabase(join(dataDir, 'state.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const now = () => Date.now();
  const accounts = createAccountService({ db, builtinIssuer: 'builtin', now });
  const ops = createOperationStore({ db, handoffSecret: 's'.repeat(40), now });
  const challenges = createChallengeService({ db, origin: PUBLIC_ORIGIN, ttlSeconds: 300, now });
  const stopSync = stopCallback ?? createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
  const stopGuard = createStopGuard({ stopped: stopSync, db, dataDir, now, logger: SILENT_LOGGER });
  stopGuard.start();
  const account = accounts.resolveFromToken({ issuer: 'external', subject: 'buyer-1' });
  const wallet = BUYER;
  const challenge = challenges.issue({ purpose: 'link-wallet', address: wallet, accountId: account.id, binding: { a: '1' } });
  db.prepare('INSERT INTO wallets (address, account_id, scheme, linked_at, link_challenge_id) VALUES (?, ?, ?, ?, ?)')
    .run(wallet, account.id, 'ed25519', new Date(now()).toISOString(), challenge.challengeId);

  const calls = [];
  const baseTerms = {
    profile: 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1', operation: 'purchase',
    network: 'demos-testnet', rail: 'demos-native:DEM', domain: { mode: 'public-chain-read' },
    buyer: { accountId: account.id, wallet },
    seller: { claim: 'did:demos:agent:' + 'c'.repeat(64), payee: '0x' + 'd'.repeat(64) },
    listing: { listingId: 'item-1', version: 1, contentHash: HASH_A, anchor: null },
    price: { amount: '1', amountOs: '1000000000' },
    preparedAt: new Date(now()).toISOString(),
    approvalExpiresAt: new Date(now() + HOUR).toISOString(),
    protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: 'job-1' },
  };
  const seed = (key, { status = 'awaiting_approval', state = { protocol: { stage: 'identity' } }, jobId } = {}) => {
    const terms = jobId ? { ...baseTerms, protocol: { ...baseTerms.protocol, jobId } } : baseTerms;
    const { operation, handoffToken } = ops.createIdempotent({
      accountId: account.id, kind: 'purchase', idempotencyKey: key, request: { key },
      status, terms, termsHash: contentHash(terms), expiresAt: new Date(now() + HOUR).toISOString(), state,
    });
    return { id: operation.id, token: handoffToken, accountId: account.id, wallet };
  };

  const purchases = {
    portalOperation(operationId, token) {
      const op = ops.getByHandoff(operationId, token);
      if (!op || op.kind !== 'purchase') throw new OperationError('not_found', 'operation not found');
      return op;
    },
    portalEvidence(operation) {
      return { paymentMode: 'native', reportedTxHash: operation.state?.reportedTxHash ?? null, protocol: operation.state?.protocol ?? { stage: 'identity' } };
    },
    planRunning() { return false; },
    status(accountId, id) { return { operation: ops.get(accountId, id), history: ops.history(id) }; },
    async issueApprovalChallenge(args) { calls.push(['issueApprovalChallenge', args]); return { challengeId: 'c1', message: 'm', address: args.address, expiresAt: new Date(now() + HOUR).toISOString() }; },
    async approve(args) { calls.push(['approve', args]); return { operation: purchases.portalOperation(args.operationId, args.token), payload: null }; },
    async prepareHandoff(args) { calls.push(['prepareHandoff', args]); return { operation: purchases.portalOperation(args.operationId, args.token), payload: null }; },
    async nativePaymentLane(args) { calls.push(['nativePaymentLane', args]); return { state: 'lane-active' }; },
    async nativePaymentLaneRead(args) { calls.push(['nativePaymentLaneRead', args]); return { record: { readback: true, retained: { stage: 'broadcast-accepted', hash: HASH_A, nonce: 1 } } }; },
    async reportWalletResult(args) { calls.push(['reportWalletResult', args]); return { operation: purchases.portalOperation(args.operationId, args.token), verification: null }; },
    async agreementIdentity(args) { calls.push(['agreementIdentity', args]); return { operation: purchases.portalOperation(args.operationId, args.token), message: 'id' }; },
    async agreementPlan(args) { calls.push(['agreementPlan', args]); return { operation: purchases.portalOperation(args.operationId, args.token), request: { message: 'plan' } }; },
    async agreementSubmit(args) { calls.push(['agreementSubmit', args]); return { operation: purchases.portalOperation(args.operationId, args.token) }; },
    async completionRequest(args) { calls.push(['completionRequest', args]); return { operation: purchases.portalOperation(args.operationId, args.token), request: { message: 'comp' } }; },
    async completionCountersign(args) { calls.push(['completionCountersign', args]); return { operation: purchases.portalOperation(args.operationId, args.token) }; },
    async protocolRecheck(args) { calls.push(['protocolRecheck', args]); return { operation: purchases.portalOperation(args.operationId, args.token), verification: null }; },
    async verifyDeal(args) { calls.push(['verifyDeal', args]); return { operation: ops.get(args.accountId, args.operationId), verification: { outcome: 'readback_only' } }; },
    ...purchasesOverride,
  };
  const purchaseReportRecorder = withRecorder ? createPurchaseReportRecorder({ db, ops, now }) : null;
  const config = {
    publicOrigin: PUBLIC_ORIGIN, dataDir, portalAutoAdvance, intentApproval,
    showcaseWalkthrough: 'off', showcaseReportView: false, showcaseLedger: false, sellerIdentities: 'off',
    embeddedWallet: { writes: 'off' }, identityWrites: 'held',
  };
  const router = createPortalRouter({
    config, db, authServer: null, accounts, challenges, purchases,
    identityActions: {}, sellerIdentities: null, linkSecret: 'l'.repeat(40),
    logger: SILENT_LOGGER, authenticateProbeBearer: null, chain: null, now,
    stopped: createStopFileCheck({ dataDir, logger: SILENT_LOGGER }),
    stopSync, stopGuard, purchaseReportRecorder, endPurchase, ...routerOptions,
  });
  const app = express();
  app.use(router);
  return { dataDir, db, ops, accounts, purchases, stopSync, stopGuard, calls, seed, router, app };
}

test('every guarded ordinary portal route refuses writes_stopped before body parse or token check while KILL is present, and the whole purchase route table is classified', async (t) => {
  const declined = [];
  const world = makeMountedPortal(t, {
    portalAutoAdvance: 'on',
    endPurchase: async (args) => { declined.push(args); return { ended: { state: 'ended', page: args.why, buyerSigned: false }, walletRelease: null }; },
  });
  const routes = collectPurchaseRoutes(world.router);
  const known = new Set([...GUARDED_ORDINARY_ROUTES, ...GUARDED_START_ROUTES, ...PASSIVE_ROUTES, ...SPECIAL_ROUTES]);
  for (const route of routes) {
    assert.ok(known.has(route), `unclassified purchase route: ${route}`);
  }
  const intentWorld = makeMountedPortal(t, { intentApproval: 'on' });
  const intentRoutes = collectPurchaseRoutes(intentWorld.router);
  for (const route of START_ROUTES) assert.ok(intentRoutes.has(route), `mounted Start route: ${route}`);
  for (const route of intentRoutes) assert.ok(known.has(route), `unclassified intent-mode purchase route: ${route}`);
  const server = await listenApp(world.app);
  t.after(() => server.close());

  const purchase = world.seed('guarded-all');
  const otherAccount = world.accounts.resolveFromToken({ issuer: 'external', subject: 'buyer-2' });
  const otherPurchase = world.ops.createIdempotent({
    accountId: otherAccount.id, kind: 'purchase', idempotencyKey: 'guarded-other', request: { key: 'guarded-other' },
    status: 'awaiting_approval',
    terms: {
      profile: 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1', operation: 'purchase',
      network: 'demos-testnet', rail: 'demos-native:DEM', domain: { mode: 'public-chain-read' },
      buyer: { accountId: otherAccount.id, wallet: '0x' + 'ee'.repeat(32) },
      seller: { claim: 'did:demos:agent:' + 'c'.repeat(64), payee: '0x' + 'd'.repeat(64) },
      listing: { listingId: 'item-1', version: 1, contentHash: HASH_A, anchor: null },
      price: { amount: '1', amountOs: '1000000000' },
      preparedAt: new Date().toISOString(), approvalExpiresAt: new Date(Date.now() + HOUR).toISOString(),
      protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: 'job-2' },
    },
    termsHash: HASH_A, expiresAt: new Date(Date.now() + HOUR).toISOString(), state: { protocol: { stage: 'identity' } },
  });
  writeFileSync(join(world.dataDir, 'KILL'), '');

  for (const route of GUARDED_ORDINARY_ROUTES) {
    world.db.prepare('DELETE FROM stop_suspensions').run();
    const malformed = await postRaw(server.origin, `/portal/api/purchase/${purchase.id}/${route}`, '{bad-json-not-parsed', { origin: PUBLIC_ORIGIN });
    assert.equal(malformed.status, 409, `${route} status`);
    assert.equal(malformed.body.error, 'writes_stopped', `${route} code`);
    assert.equal(typeof malformed.body.message, 'string', `${route} message`);
    for (const [label, targetId, payload] of [
      ['other buyer token', purchase.id, { token: otherPurchase.handoffToken }],
      ['wrong token', purchase.id, { token: 'wrong-token' }],
      ['no token', purchase.id, {}],
      ['unknown purchase', 'pur_does_not_exist', { token: purchase.token }],
    ]) {
      const res = await postRaw(server.origin, `/portal/api/purchase/${targetId}/${route}`, payload, { origin: PUBLIC_ORIGIN });
      assert.deepEqual(res, malformed, `${route} ${label} answer matches`);
    }
    assert.equal(world.db.prepare('SELECT * FROM stop_suspensions').all().length, 0, `${route} unauthenticated writes no suspension row`);

    const owned = await postRaw(server.origin, `/portal/api/purchase/${purchase.id}/${route}`, { token: purchase.token }, { origin: PUBLIC_ORIGIN });
    assert.deepEqual(owned, malformed, `${route} owned answer matches`);
    const rows = world.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(purchase.id);
    assert.equal(rows.length, 1, `${route} owned token saves one suspension row`);
  }
  assert.deepEqual(world.calls, [], 'zero purchase service calls while stopped');
  assert.deepEqual(declined, [], 'zero decline calls while stopped');
});

test('passive reads stay available under KILL while a guarded write refuses, and mounted native-payment readback enforces separation from the active lane route', async (t) => {
  const { h } = await switchOnHarness(t);
  const user = await linkedUser(h);
  const { operation, handoffToken } = h.app.services.ops.createIdempotent(purchaseArgs(h, user, { key: 't2-passive' }));
  const purchase = { id: operation.id, token: handoffToken };
  writeFileSync(join(h.dataDir, 'KILL'), '');

  const viewRes = await postJson(h, `/portal/api/purchase/${purchase.id}/view`, { token: purchase.token });
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.body.id, purchase.id);

  const stopState = await postJson(h, '/portal/api/stop-state', {}, { origin: h.origin });
  assert.equal(stopState.status, 200);
  assert.equal(stopState.body.stopped, true);

  const challengeRes = await postJson(h, `/portal/api/purchase/${purchase.id}/challenge`, { token: purchase.token, address: user.wallet.address });
  assert.equal(challengeRes.status, 409);
  assert.equal(challengeRes.body.error, 'writes_stopped');

  // Readback route admission checks on real enabled app.
  const badOrigin = await postJson(h, `/portal/api/purchase/${purchase.id}/native-payment/readback`, { token: purchase.token, key: 'lane' }, { origin: 'https://other.invalid' });
  assert.equal(badOrigin.status, 409);
  assert.equal(badOrigin.body.error, 'origin_mismatch');

  const badToken = await postJson(h, `/portal/api/purchase/${purchase.id}/native-payment/readback`, { token: 'x'.repeat(43), key: 'lane' }, { origin: h.origin });
  assert.equal(badToken.status, 404);
  assert.equal(badToken.body.error, 'not_found');

  // Missing facade member refuses not_configured without calling active nativePaymentLane.
  const missingWorld = makeMountedPortal(t, { purchasesOverride: { nativePaymentLaneRead: undefined } });
  const missingServer = await listenApp(missingWorld.app);
  t.after(() => missingServer.close());
  const pMissing = missingWorld.seed('missing-readback');
  writeFileSync(join(missingWorld.dataDir, 'KILL'), '');
  const missingRes = await postRaw(missingServer.origin, `/portal/api/purchase/${pMissing.id}/native-payment/readback`, { token: pMissing.token, key: 'lane' }, { origin: PUBLIC_ORIGIN });
  assert.equal(missingRes.status, 503);
  assert.equal(missingRes.body.error, 'not_configured');
  assert.deepEqual(missingWorld.calls, [], 'must not fall back to nativePaymentLane');

  // Mounted portal router over the real installed SDK's nativePaymentLaneRead and nativePaymentLane.
  const sdkWorld = makeMountedPortal(t);
  sdkWorld.seed('sdk-lane-separation', { status: 'payment_handoff' });
  let laneIssued = true;
  const retainedRecord = { readback: true, retained: { stage: 'broadcast-accepted', hash: HASH_A, nonce: 7 } };
  const sdkFacadeWorld = makeMountedPortal(t, {
    purchasesOverride: {
      async nativePaymentLaneRead({ operationId, token, key }) {
        sdkWorld.calls.push(['nativePaymentLaneRead', operationId, key]);
        const op = sdkFacadeWorld.purchases.portalOperation(operationId, token);
        assert.equal(op.id, operationId);
        return { record: retainedRecord };
      },
      async nativePaymentLane({ operationId, token }) {
        sdkWorld.calls.push(['nativePaymentLane', operationId]);
        sdkFacadeWorld.purchases.portalOperation(operationId, token);
        if (laneIssued) throw new OperationError('native_payment_already_issued', 'the wallet guard was delivered once; readback only, never resend');
        laneIssued = true;
        return { record: { stage: 'issued', hash: HASH_A, nonce: 7 } };
      },
    },
  });
  const pSep = sdkFacadeWorld.seed('sep-1', { status: 'payment_handoff' });
  const sepServer = await listenApp(sdkFacadeWorld.app);
  t.after(() => sepServer.close());

  await t.test('the readback answer is not a wallet send guard and a second guard is refused', async () => {
    writeFileSync(join(sdkFacadeWorld.dataDir, 'KILL'), '');
    const first = await postRaw(sepServer.origin, `/portal/api/purchase/${pSep.id}/native-payment/readback`, { token: pSep.token, key: 'lane-key' }, { origin: PUBLIC_ORIGIN });
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.body.record).sort(), ['readback', 'retained']);
    assert.equal(first.body.record.readback, true);
    assert.deepEqual(first.body.record.retained, { stage: 'broadcast-accepted', hash: HASH_A, nonce: 7 });
    for (const guardField of ['stage', 'hash', 'nonce']) {
      assert.equal(Object.hasOwn(first.body, guardField), false, `no top-level ${guardField}`);
      assert.equal(Object.hasOwn(first.body.record, guardField), false, `no record top-level ${guardField}`);
    }
    const second = await postRaw(sepServer.origin, `/portal/api/purchase/${pSep.id}/native-payment/readback`, { token: pSep.token, key: 'lane-key' }, { origin: PUBLIC_ORIGIN });
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, first.body);

    rmSync(join(sdkFacadeWorld.dataDir, 'KILL'));
    const laneAttempt = await postRaw(sepServer.origin, `/portal/api/purchase/${pSep.id}/native-payment/lane`, { token: pSep.token, key: 'lane-key' }, { origin: PUBLIC_ORIGIN });
    assert.equal(laneAttempt.status, 409);
    assert.equal(laneAttempt.body.error, 'native_payment_already_issued');
  });

  await t.test('the portal readback route never serves a wallet lane request', async () => {
    writeFileSync(join(sdkFacadeWorld.dataDir, 'KILL'), '');
    const laneUnderKill = await postRaw(sepServer.origin, `/portal/api/purchase/${pSep.id}/native-payment/lane`, { token: pSep.token, key: 'lane-key' }, { origin: PUBLIC_ORIGIN });
    assert.equal(laneUnderKill.status, 409);
    assert.equal(laneUnderKill.body.error, 'writes_stopped');
    assert.equal(laneUnderKill.body.record, undefined);
  });
});

test('simulated wallet relay forwards execute when open, refuses execute with writes_stopped under KILL while keeping reads open, and rejects async stoppedNow', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-relay-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const asyncCheck = createStopFileCheck({ dataDir, logger: SILENT_LOGGER });
  assert.throws(() => createWalletRpcRouter({
    config: { publicOrigin: PUBLIC_ORIGIN, embeddedWallet: { writes: 'off' } },
    stoppedNow: asyncCheck,
  }), TypeError, 'async stoppedNow must be refused at construction');

  const upstreamCalls = [];
  const fetchImpl = async (_url, init) => {
    const parsed = JSON.parse(init.body);
    upstreamCalls.push(parsed.method === 'execute' ? `execute:${parsed.params[0].extra}` : `nodeCall:${parsed.params[0].message}`);
    return new Response(JSON.stringify({ result: 200, response: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-dacs-simulation': '1' },
    });
  };
  const stopSync = createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
  const app = express();
  app.use(createWalletRpcRouter({
    config: { publicOrigin: PUBLIC_ORIGIN, embeddedWallet: { writes: 'simulated-loopback' }, chain: { rpcUrl: 'http://127.0.0.1:9999', network: 'loopback', timeoutMs: 5000 } },
    fetchImpl, logger: SILENT_LOGGER, stoppedNow: stopSync,
  }));
  const server = await listenApp(app);
  t.after(() => server.close());

  // Positive unstopped control: read establishes simulation, then confirmTx and broadcastTx forward.
  assert.equal((await postRaw(server.origin, WALLET_RPC_PATH, nodeRead)).status, 200);
  const confirmReq = { method: 'execute', params: [{ extra: 'confirmTx', data: { tx: '1' } }] };
  const broadcastReq = { method: 'execute', params: [{ extra: 'broadcastTx', data: { tx: '1' } }] };
  assert.equal((await postRaw(server.origin, WALLET_RPC_PATH, confirmReq)).status, 200);
  assert.equal((await postRaw(server.origin, WALLET_RPC_PATH, broadcastReq)).status, 200);
  assert.deepEqual(upstreamCalls, ['nodeCall:getNetworkInfo', 'execute:confirmTx', 'execute:broadcastTx']);

  // With KILL present: execute calls refuse 409 writes_stopped with zero forwarding; nodeCall stays open.
  writeFileSync(join(dataDir, 'KILL'), '');
  const beforeCount = upstreamCalls.length;
  for (const body of [confirmReq, broadcastReq]) {
    const res = await postRaw(server.origin, WALLET_RPC_PATH, body);
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'writes_stopped');
  }
  assert.equal(upstreamCalls.length, beforeCount, 'nothing forwarded for execute while stopped');
  const readRes = await postRaw(server.origin, WALLET_RPC_PATH, nodeRead);
  assert.equal(readRes.status, 200);
  assert.equal(upstreamCalls.length, beforeCount + 1, 'nodeCall still forwarded while stopped');
});

test('KILL after approval prevents signing/handoff, KILL after signing prevents broadcast, and KILL during recovery allows readback only', async (t) => {
  const world = makeMountedPortal(t, { portalAutoAdvance: 'on' });
  const server = await listenApp(world.app);
  t.after(() => server.close());
  const purchase = world.seed('midflow', { status: 'approved' });

  writeFileSync(join(world.dataDir, 'KILL'), '');
  const handoffRes = await postRaw(server.origin, `/portal/api/purchase/${purchase.id}/handoff`, { token: purchase.token });
  assert.equal(handoffRes.status, 409);
  assert.equal(handoffRes.body.error, 'writes_stopped');
  assert.deepEqual(world.calls, [], 'zero handoff or signing calls');

  const viewRes = await postRaw(server.origin, `/portal/api/purchase/${purchase.id}/view`, { token: purchase.token });
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.body.writesSuspended, true);

  // /auto/recheck while stopped reaches verifyDeal (readback-only) rather than 409 writes_stopped.
  const autoRes = await postRaw(server.origin, `/portal/api/purchase/${purchase.id}/auto/recheck`, { token: purchase.token });
  assert.equal(autoRes.status, 200);
  assert.equal(autoRes.body.verification.outcome, 'readback_only');
});

test('every odd or unreadable stop-file or dataDir state and a throwing stop callback are treated as stopped', async (t) => {
  const cases = [
    ['regular KILL file', (dir) => writeFileSync(join(dir, 'KILL'), '')],
    ['directory named KILL', (dir) => mkdirSync(join(dir, 'KILL'))],
    ['broken symlink KILL', (dir) => symlinkSync(join(dir, 'does-not-exist'), join(dir, 'KILL'))],
    ['self-referencing symlink KILL', (dir) => symlinkSync(join(dir, 'KILL'), join(dir, 'KILL'))],
  ];
  for (const [label, setup] of cases) {
    const world = makeMountedPortal(t);
    const server = await listenApp(world.app);
    t.after(() => server.close());
    const p = world.seed('odd-state');
    setup(world.dataDir);
    const res = await postRaw(server.origin, `/portal/api/purchase/${p.id}/handoff`, { token: p.token });
    assert.equal(res.status, 409, label);
    assert.equal(res.body.error, 'writes_stopped', label);
  }

  // Symlinked dataDir and missing dataDir fail closed.
  const parent = mkdtempSync(join(tmpdir(), 'dacs-kill-parent-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const realDir = join(parent, 'real');
  mkdirSync(realDir);
  const linkDir = join(parent, 'link');
  symlinkSync(realDir, linkDir);
  assert.equal(createStopFileCheckSync({ dataDir: linkDir, logger: SILENT_LOGGER })(), true, 'symlinked dataDir');
  assert.equal(createStopFileCheckSync({ dataDir: join(parent, 'missing'), logger: SILENT_LOGGER })(), true, 'missing dataDir');

  // Unreadable dataDir (when not root).
  if (process.getuid?.() !== 0) {
    const locked = join(parent, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      assert.equal(createStopFileCheckSync({ dataDir: locked, logger: SILENT_LOGGER })(), true, 'unreadable dataDir');
    } finally {
      chmodSync(locked, 0o700);
    }
  }

  // Throwing stop callback fails closed.
  const throwingWorld = makeMountedPortal(t, { stopCallback: () => { throw new Error('disk_gone'); } });
  const throwingServer = await listenApp(throwingWorld.app);
  t.after(() => throwingServer.close());
  const pThrow = throwingWorld.seed('throw-stop');
  const throwRes = await postRaw(throwingServer.origin, `/portal/api/purchase/${pThrow.id}/handoff`, { token: pThrow.token });
  assert.equal(throwRes.status, 409);
  assert.equal(throwRes.body.error, 'writes_stopped');
});

test('removing KILL leaves automatic routes suspended across restart until explicit resume, supports pending first answer, and auto-recheck refuses writes_suspended', async (t) => {
  let releaseRecheck;
  const world = makeMountedPortal(t, {
    portalAutoAdvance: 'on',
    purchasesOverride: {
      async protocolRecheck(args) {
        world.calls.push(['protocolRecheck', args]);
        if (args.resumeSuspensionId === 'pending-id') {
          await new Promise((resolve) => { releaseRecheck = resolve; });
          const cur = world.ops.getByHandoff(args.operationId, args.token);
          const nextState = { ...cur.state, protocol: { ...cur.state.protocol, sellerSuspension: undefined } };
          world.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(nextState), cur.id);
        }
        return { operation: world.purchases.portalOperation(args.operationId, args.token), verification: null };
      },
    },
  });
  const server = await listenApp(world.app);
  t.after(() => server.close());

  const p = world.seed('suspend-resume', {
    status: 'payment_handoff',
    state: { protocol: { stage: 'payment-handoff', sellerSuspension: { id: 'pending-id', cause: 'seller_stopped', at: new Date().toISOString() } } },
  });

  // Trigger suspension under KILL, then remove KILL.
  writeFileSync(join(world.dataDir, 'KILL'), '');
  assert.equal((await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token })).body.error, 'writes_stopped');
  rmSync(join(world.dataDir, 'KILL'));

  // Automatic protocol/recheck and auto/recheck stay refused with writes_suspended.
  const autoPoll = await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token });
  assert.equal(autoPoll.status, 409);
  assert.equal(autoPoll.body.error, 'writes_suspended');
  const autoRecheck = await postRaw(server.origin, `/portal/api/purchase/${p.id}/auto/recheck`, { token: p.token });
  assert.equal(autoRecheck.status, 409);
  assert.equal(autoRecheck.body.error, 'writes_suspended');

  // Wrong or missing resumeSuspensionId refuses without clearing.
  assert.equal((await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token, resume: true })).status, 409);
  assert.equal((await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token, resume: true, resumeSuspensionId: 'wrong' })).status, 409);
  assert.equal(world.stopGuard.isSuspended(p.id), true);

  // Explicit resume with exact id lets the polls pass while the client works, so a pending follow-up poll joins the running work. The row itself stays until then.
  const firstClick = await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token, resume: true, resumeSuspensionId: 'pending-id' });
  assert.equal(firstClick.status, 200);
  assert.equal(firstClick.body.poll.pending, true);
  assert.equal(world.stopGuard.isSuspended(p.id), false, 'the pause holds up no poll while the client works');
  assert.equal(world.db.prepare('SELECT count(*) AS n FROM stop_suspensions WHERE operation_id = ?').get(p.id).n, 1, 'the row stays saved until the client is done');
  releaseRecheck();
  const followUp = await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token });
  assert.equal(followUp.status, 200);
  assert.equal(followUp.body.poll.pending, false);
  assert.equal(world.calls.length, 1, 'follow-up poll joined the running work');

  // Restart durability check in a fresh harness on a real dataDir.
  const h = await startHarness();
  t.after(() => h.close());
  h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, ?, ?)")
    .run('pur_restart_check', new Date().toISOString(), 'stopped', 'protocol/recheck');
  await h.restart();
  const rowAfter = h.app.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').get('pur_restart_check');
  assert.ok(rowAfter, 'suspension row survives restart');
  assert.ok(existsSync(h.config.databasePath));

  // Verify portal.js first-click recheck sends resume: true + resumeSuspensionId and subsequent polls send token only.
  const document = fakeDocument(), window = new Node('window'), sent = [];
  window.demos = { request: assert.fail };
  const globals = {
    Node, document, window, location: { pathname: '/portal/purchase/p1', hash: '#t=tok-1' },
    history: { replaceState() {} }, sessionStorage: { setItem() {} }, localStorage: { getItem: () => null, removeItem() {} },
    async fetch(path, { body }) {
      if (path.endsWith('/profile')) return Response.json({ writes: 'off' });
      const view = { id: 'p1', status: 'payment_uncertain', terms: { listing: {}, buyer: {}, seller: {}, price: {} },
        evidence: { protocol: { stage: 'agreement-anchored', layers: {}, nativePayment: {} } } };
      if (path.endsWith('/view')) return Response.json({ ...view, writesSuspended: true, sellerSuspension: { id: 'sus-1' } });
      assert.equal(path, '/portal/api/purchase/p1/protocol/recheck');
      sent.push(JSON.parse(body));
      return Response.json({ ...view, poll: { pending: sent.length === 1 } });
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else Reflect.deleteProperty(globalThis, key); });
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  await import('../public/portal/portal.js');
  await flush();
  const button = document.getElementById('flow').querySelector('[id="dacs-recheck"]');
  assert.ok(button);
  await button.fire('click');
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ token: 'tok-1', resume: true, resumeSuspensionId: 'sus-1' }, { token: 'tok-1' }]);
});

test('observed SDK sellerSuspension records a durable plugin row and keeps payment unknown until explicit resume', async (t) => {
  const suspension = { id: 'sdk-sus-42', cause: 'seller_stopped', at: new Date().toISOString() };
  const world = makeMountedPortal(t, {
    purchasesOverride: {
      async protocolRecheck(args) {
        const current = world.ops.getByHandoff(args.operationId, args.token);
        const nextState = { ...current.state, protocol: { ...(current.state.protocol ?? {}), sellerSuspension: suspension } };
        world.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(nextState), current.id);
        throw new OperationError('seller_stopped', 'seller paused writes');
      },
    },
  });
  const server = await listenApp(world.app);
  t.after(() => server.close());
  const p = world.seed('sdk-observed', { status: 'payment_handoff' });

  const res = await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token });
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'seller_stopped');
  assert.equal(world.stopGuard.isSuspended(p.id), true, 'plugin suspension row recorded from SDK state');
  assert.equal(world.ops.get(p.accountId, p.id).status, 'payment_handoff', 'payment stays unknown, not failed');

  const retry = await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token });
  assert.equal(retry.status, 409);
  assert.equal(retry.body.error, 'writes_suspended');
});

test('a KILL pulse unobserved by any check leaves no suspension row, and /health reports writes and suspension without unauthenticated purchase count', async (t) => {
  const h = await startHarness();
  t.after(() => h.close());
  writeFileSync(join(h.dataDir, 'KILL'), '');
  rmSync(join(h.dataDir, 'KILL'));
  assert.deepEqual(h.app.db.prepare('SELECT * FROM stop_suspensions').all(), [], 'unobserved pulse writes no row');

  const openHealth = await (await fetch(`${h.origin}/health`)).json();
  assert.equal(openHealth.writes, 'open');
  assert.equal(openHealth.suspension.acknowledged, true);
  assert.equal(openHealth.suspension.since, null);
  assert.equal(Object.hasOwn(openHealth.suspension, 'purchases'), false, 'unauthenticated /health omits purchase count');

  writeFileSync(join(h.dataDir, 'KILL'), '');
  const stoppedResp = await fetch(`${h.origin}/health`);
  assert.equal(stoppedResp.status, 200);
  const stoppedHealth = await stoppedResp.json();
  assert.equal(stoppedHealth.writes, 'stopped');
  assert.equal(stoppedHealth.suspension.acknowledged, true);
  assert.equal(Object.hasOwn(stoppedHealth.suspension, 'purchases'), false);
});

test('stop_suspension_commit_failure_restart: when the suspension row cannot be written the stop is not acknowledged, every guarded route stays refused after KILL is removed until the write succeeds, and a restarted process starts suspended', async (t) => {
  const h = await startHarness();
  t.after(() => h.close());
  const user = await linkedUser(h);
  const { operation, handoffToken } = h.app.services.ops.createIdempotent(purchaseArgs(h, user, { key: 't2-passive' }));
  const purchase = { id: operation.id, token: handoffToken };

  // Make the DB read-only so committing stop_suspensions fails.
  writeFileSync(join(h.dataDir, 'KILL'), '');
  h.app.db.exec('PRAGMA query_only = ON');
  const refused = await postJson(h, `/portal/api/purchase/${purchase.id}/handoff`, { token: purchase.token });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'writes_stopped');

  const health = await (await fetch(`${h.origin}/health`)).json();
  assert.equal(health.writes, 'stopped');
  assert.equal(health.suspension.acknowledged, false);
  const marker = join(h.dataDir, 'KILL.unrecorded');
  assert.equal(existsSync(marker), true, 'marker file created beside KILL');
  assert.equal(statSync(marker).size, 0);

  // Removing KILL while latched keeps refusing every guarded route.
  rmSync(join(h.dataDir, 'KILL'));
  const stillStopped = await postJson(h, `/portal/api/purchase/${purchase.id}/handoff`, { token: purchase.token });
  assert.equal(stillStopped.status, 409);
  assert.equal(stillStopped.body.error, 'writes_stopped');

  // A child process restarted on the same dataDir (KILL absent, marker present, DB writable) starts suspended and clears the marker.
  const child = spawnSync(process.execPath, [join(HERE, 'fixtures/restart-stop-marker.mjs'), h.dataDir, purchase.id], {
    cwd: join(HERE, '..'),
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);

  // Back in the first process: making DB writable again allows the latch to clear on the next observation.
  h.app.db.exec('PRAGMA query_only = OFF');
  const retryWrite = await postJson(h, `/portal/api/purchase/${purchase.id}/handoff`, { token: purchase.token });
  assert.equal(retryWrite.status, 409);
  assert.equal(retryWrite.body.error, 'writes_stopped');
  const afterHealth = await (await fetch(`${h.origin}/health`)).json();
  assert.equal(afterHealth.writes, 'open');
  assert.equal(afterHealth.suspension.acknowledged, true);
});

test('stop_guard_authorization_order: an unauthenticated POST naming a suspended purchase never clears its suspension, and while stopped only the purchase owner token saves a pause while answers stay identical', async (t) => {
  const world = makeMountedPortal(t);
  const server = await listenApp(world.app);
  t.after(() => server.close());
  const p = world.seed('auth-order');

  // While stopped: unknown id and wrong token get identical 409 writes_stopped and write NO row; own token writes one row.
  writeFileSync(join(world.dataDir, 'KILL'), '');
  const unknownRes = await postRaw(server.origin, '/portal/api/purchase/pur_does_not_exist/handoff', { token: 'bad' });
  const badTokenRes = await postRaw(server.origin, `/portal/api/purchase/${p.id}/handoff`, { token: 'bad' });
  assert.equal(unknownRes.status, 409);
  assert.equal(badTokenRes.status, 409);
  assert.deepEqual(unknownRes.body, badTokenRes.body, 'no existence oracle');
  assert.equal(world.stopGuard.isSuspended('pur_does_not_exist'), false, 'unknown id writes nothing');
  assert.equal(world.stopGuard.isSuspended(p.id), false, 'wrong token writes nothing');
  const ownRes = await postRaw(server.origin, `/portal/api/purchase/${p.id}/handoff`, { token: p.token });
  assert.deepEqual(ownRes, unknownRes, 'own token answer matches');
  assert.equal(world.stopGuard.isSuspended(p.id), true, 'own token saves one row');

  // While not stopped: unauthenticated POST to every guarded route never clears the suspension row.
  rmSync(join(world.dataDir, 'KILL'));
  for (const route of GUARDED_ORDINARY_ROUTES.filter((r) => r !== 'decline')) {
    const res = await postRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, { token: 'wrong-token', address: BUYER }, { origin: PUBLIC_ORIGIN });
    assert.equal(res.status, 404, `${route} unauthenticated refusal`);
    assert.equal(world.stopGuard.isSuspended(p.id), true, `${route} must not clear suspension`);
  }

  // One authorized explicit request clears the row.
  const ok = await postRaw(server.origin, `/portal/api/purchase/${p.id}/handoff`, { token: p.token });
  assert.equal(ok.status, 200);
  assert.equal(world.stopGuard.isSuspended(p.id), false);
});

test('native direct-fixture readback stays available under KILL and held execute never reaches transport', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-native-c4-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const clock = testClock();
  const db = openDatabase(join(dataDir, 'state.db'));
  t.after(() => db.close());
  const held = await openHeldTransport({ clock });
  t.after(() => held.close());
  seedPurchase(db, { operationId: 'op-c4' });
  const stopSync = createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
  const relayAccess = (await import('../src/wallet/relay-access.mjs')).createRelayAccess({ db, now: clock.now });
  const capability = relayAccess.mint({ operationId: 'op-c4', accountId: 'acct-relay', wallet: BUYER, phases: ['readback', 'release', 'rpc'] });
  const app = express();
  app.use(createWalletRpcRouter({ config: { publicOrigin: PUBLIC_ORIGIN }, logger: SILENT_LOGGER, nativeTransport: held.transport, relayAccess, stoppedNow: stopSync,
    requestAccount: async () => 'acct-relay', operations: createOperationStore({ db, handoffSecret: 'h'.repeat(40), now: clock.now }), accounts: createAccountService({ db }) }));
  const server = await listenApp(app);
  t.after(() => server.close());

  const headers = { 'x-dacs-relay-access': capability.capability, origin: PUBLIC_ORIGIN };
  for (const withKill of [false, true]) {
    if (withKill) writeFileSync(join(dataDir, 'KILL'), '');
    // Readback reaches the registered transport's journal identically with and without KILL (not_issued on empty journal, never 403 or 409 writes_stopped).
    const readRes = await postRaw(server.origin, BINDING_PATH, readback(), headers);
    assert.deepEqual([readRes.status, readRes.body.error], [500, 'not_issued'], `readback kill=${withKill}`);
    const relRes = await postRaw(server.origin, BINDING_PATH, leasedRelease(), headers);
    assert.deepEqual([relRes.status, relRes.body], [200, { released: true }], `release kill=${withKill}`);
    const nodeRes = await postRaw(server.origin, RPC_PATH, nodeRead, headers);
    assert.equal(nodeRes.status, 200, `nodeCall kill=${withKill}`);

    const beforeWrites = held.nodeRequests.length;
    for (const [path, body] of [
      [BINDING_PATH, { phase: 'bind', address: BUYER }],
      [BINDING_PATH, { phase: 'signature', address: BUYER }],
      [BINDING_PATH, { phase: 'broadcast', address: BUYER, hash: HASH_A }],
      [RPC_PATH, { method: 'execute', params: [{ extra: 'confirmTx', data: {} }] }],
      [RPC_PATH, { method: 'execute', params: [{ extra: 'broadcastTx', data: {} }] }],
    ]) {
      const denied = await postRaw(server.origin, path, body, headers);
      assert.equal(denied.status, 403, `held ${path} ${body.phase ?? body.params[0].extra} kill=${withKill}`);
    }
    assert.equal(held.nodeRequests.length, beforeWrites, 'zero node sends for held phases');
  }
});

test('work without a request that meets a stop keeps it as a pause of that purchase', (t) => {
  let stopped = true;
  const { stopGuard, seed } = makeMountedPortal(t, { stopCallback: () => stopped });
  const met = seed('met-a-stop', { status: 'agreement_pending' }), other = seed('met-none', { status: 'agreement_pending' });
  const paused = ({ id }) => stopGuard.isPaused({ operationId: id, route: 'restart-readback' });
  assert.equal(paused(met), true);
  stopped = false;
  assert.deepEqual([paused(met), stopGuard.isSuspended(met.id), paused(other)], [true, true, false]);
});

test('isPaused counts a purchase as paused when the stop itself could not be saved', (t) => {
  let stopped = true;
  const { stopGuard, db, seed } = makeMountedPortal(t, { stopCallback: () => stopped });
  const p = seed('unrecorded-is-paused', { status: 'agreement_pending' });
  db.exec('PRAGMA query_only = ON');
  const first = stopGuard.isPaused({ operationId: p.id, route: 'restart-readback' });
  db.exec('PRAGMA query_only = OFF');
  assert.equal(first, true);
  assert.equal(stopGuard.isSuspended(p.id), false);
  assert.equal(stopGuard.stoppedNow(), true);
  stopped = false;
  assert.equal(stopGuard.isPaused({ operationId: p.id, route: 'restart-readback' }), true);
});

test('a stop met after the door ends no purchase by decline, and a view under a stop never ends a purchase that ran out', async (t) => {
  const ended = [];
  let stops = [];
  const world = makeMountedPortal(t, {
    stopCallback: () => (stops.length > 1 ? stops.shift() : stops[0] ?? false),
    endPurchase: async (args) => { ended.push(args.why); return { ended: { state: 'ended', page: args.why, buyerSigned: false }, walletRelease: null }; },
  });
  const server = await listenApp(world.app);
  t.after(() => server.close());
  const p = world.seed('late-stop', { status: 'agreement_pending' }), out = world.seed('ran-out', { status: 'expired' });
  const decline = () => postRaw(server.origin, `/portal/api/purchase/${p.id}/decline`, { token: p.token, page: 'start' });
  const view = () => postRaw(server.origin, `/portal/api/purchase/${out.id}/view`, { token: out.token });

  stops = [false, true];
  const late = await decline();
  assert.deepEqual([late.status, late.body.error, ended, world.stopGuard.isSuspended(p.id)], [409, 'writes_stopped', [], true]);
  assert.deepEqual([(await view()).status, ended], [200, []]);
  stops = [];
  world.stopGuard.commitObservation({ operationId: out.id, route: 'view' });
  assert.deepEqual([(await view()).status, ended, world.stopGuard.isSuspended(out.id)], [200, [], true], 'the stop is over, the pause is not');
  world.stopGuard.beginResume({ operationId: out.id, route: 'view' }).taken();
  assert.deepEqual([(await view()).status, (await decline()).status, ended], [200, 200, ['expired', 'start']]);
});

test('every Start route refuses writes_stopped while KILL is present before running its handler and records one suspension', async (t) => {
  const world = makeMountedPortal(t, { intentApproval: 'on' });
  const server = await listenApp(world.app);
  t.after(() => server.close());
  const purchase = world.seed('stopped-start-routes', { status: 'agreement_pending' });
  writeFileSync(join(world.dataDir, 'KILL'), '');

  for (const route of START_ROUTES) {
    await t.test(route, async () => {
      world.db.prepare('DELETE FROM stop_suspensions').run();
      const base = await postRaw(server.origin, `/portal/api/purchase/${purchase.id}/${route}`, '{bad-json', { origin: PUBLIC_ORIGIN });
      assert.equal(base.status, 409, `${route} status`);
      assert.equal(base.body.error, 'writes_stopped', `${route} code`);
      for (const [label, targetId, payload] of [
        ['wrong token', purchase.id, startBody(route, { token: 'wrong', address: purchase.wallet, intent: 'intent-id' })],
        ['no token', purchase.id, {}],
        ['unknown purchase', 'pur_does_not_exist', startBody(route, { token: purchase.token, address: purchase.wallet, intent: 'intent-id' })],
      ]) {
        const res = await postRaw(server.origin, `/portal/api/purchase/${targetId}/${route}`, payload, { origin: PUBLIC_ORIGIN });
        assert.deepEqual(res, base, `${route} ${label}`);
      }
      assert.equal(world.db.prepare('SELECT * FROM stop_suspensions').all().length, 0, `${route} unauthenticated writes no row`);
      const owned = await postRaw(server.origin, `/portal/api/purchase/${purchase.id}/${route}`, startBody(route, { token: purchase.token, address: purchase.wallet, intent: 'intent-id' }), { origin: PUBLIC_ORIGIN });
      assert.deepEqual(owned, base, `${route} owned matches`);
      assert.equal(world.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(purchase.id).length, 1, `${route} owned saves one row`);
    });
  }
  assert.deepEqual(world.calls, [], 'zero purchase service calls while stopped');
});

test('explicit ordinary portal routes remove a saved pause only when accepted, and keep it on refusal or mid-request stop', async (t) => {
  let refuseWith = null, onCall = null, calls = 0;
  const checkRefusal = async (fn) => {
    calls++;
    if (onCall) await onCall();
    if (refuseWith) throw refuseWith;
    return fn();
  };
  const world = makeMountedPortal(t, {
    endPurchase: async (args) => checkRefusal(() => {
      if (world.ops.get(args.accountId, args.operationId).status !== 'cancelled') world.ops.transition(args.operationId, 'awaiting_approval', 'cancelled', { data: { reason: 'TEST' } });
      return { ended: { state: 'ended', page: args.why, buyerSigned: false }, walletRelease: null };
    }),
    purchasesOverride: {
      async issueApprovalChallenge(args) { return checkRefusal(() => ({ challengeId: 'c1', message: 'm', address: args.address, expiresAt: new Date(Date.now() + HOUR).toISOString() })); },
      async approve(args) { return checkRefusal(() => ({ operation: world.purchases.portalOperation(args.operationId, args.token), payload: null })); },
      async prepareHandoff(args) { return checkRefusal(() => ({ operation: world.purchases.portalOperation(args.operationId, args.token), payload: null })); },
      async nativePaymentLane() { return checkRefusal(() => ({ state: 'lane-active' })); },
      async agreementIdentity(args) { return checkRefusal(() => ({ operation: world.purchases.portalOperation(args.operationId, args.token), message: 'id' })); },
      async agreementPlan(args) { return checkRefusal(() => ({ operation: world.purchases.portalOperation(args.operationId, args.token), request: { message: 'plan' } })); },
      async agreementSubmit(args) { return checkRefusal(() => ({ operation: world.purchases.portalOperation(args.operationId, args.token) })); },
      async completionRequest(args) { return checkRefusal(() => ({ operation: world.purchases.portalOperation(args.operationId, args.token), request: { message: 'comp' } })); },
      async completionCountersign(args) { return checkRefusal(() => ({ operation: world.purchases.portalOperation(args.operationId, args.token) })); },
    },
  });
  const server = await listenApp(world.app);
  t.after(() => server.close());
  const p = world.seed('explicit-keep-row');
  const suspend = async () => {
    writeFileSync(join(world.dataDir, 'KILL'), '');
    assert.equal((await postRaw(server.origin, `/portal/api/purchase/${p.id}/handoff`, { token: p.token })).status, 409);
    rmSync(join(world.dataDir, 'KILL'));
    assert.equal(world.stopGuard.isSuspended(p.id), true);
  };
  const assertStillPaused = async (label) => {
    assert.equal(world.stopGuard.isSuspended(p.id), true, `${label}: row stays`);
    const auto = await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token });
    assert.deepEqual([auto.status, auto.body.error], [409, 'writes_suspended'], `${label}: automatic check still refuses`);
  };

  const explicitRoutes = [
    ['challenge', { token: p.token, address: p.wallet }, { token: p.token, address: 'not-a-wallet' }],
    ['approve', { token: p.token, challengeId: 'c1', signature: 'sig' }, null],
    ['handoff', { token: p.token }, null],
    ['native-payment/lane', { token: p.token, key: 'lane' }, null],
    ['decline', { token: p.token, page: 'start' }, { token: p.token, page: 'bad' }],
    ['agreement/identity', { token: p.token, address: p.wallet }, { token: p.token, address: 'not-a-wallet' }],
    ['agreement/plan', { token: p.token, signature: 'sig' }, null],
    ['agreement/sign', { token: p.token, agreementSignature: 'sig' }, null],
    ['completion/request', { token: p.token }, null],
    ['completion/countersign', { token: p.token, bundleSignature: 'sig' }, null],
  ];

  for (const [route, validBody, badBody] of explicitRoutes) {
    await suspend();
    const signed = ['approve', 'agreement/plan', 'agreement/sign', 'completion/countersign'].includes(route);
    const activity = () => [calls, world.db.prepare('SELECT total_changes() AS n').get().n];
    const before = activity();
    if (badBody) {
      refuseWith = null;
      const bad = await postRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, badBody, { origin: PUBLIC_ORIGIN });
      assert.ok(bad.status >= 400, `${route} bad body refused`);
      await assertStillPaused(`${route} bad body`);
    }
    for (const [label, err] of [
      ['wrong_wallet', new OperationError('wrong_wallet', 'connect the wallet bound to this purchase')],
      ['purchase_path_held', new OperationError('purchase_path_held', 'purchase path is held')],
    ]) {
      refuseWith = err;
      const res = await postRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, validBody, { origin: PUBLIC_ORIGIN });
      assert.deepEqual([res.status, res.body.error], [409, signed ? 'writes_suspended' : label], `${route} ${label}`);
      if (signed) assert.deepEqual(activity(), before, route);
      await assertStillPaused(`${route} ${label}`);
    }

    // A stop appearing during the request keeps the pause row even if KILL is removed before return.
    refuseWith = null;
    onCall = async () => {
      writeFileSync(join(world.dataDir, 'KILL'), '');
      world.stopGuard.stoppedNow();
      rmSync(join(world.dataDir, 'KILL'));
    };
    const duringStop = await postRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, validBody, { origin: PUBLIC_ORIGIN });
    if (signed) {
      assert.deepEqual([duringStop.status, duringStop.body.error], [409, 'writes_suspended'], route);
      assert.deepEqual(activity(), before, route);
    } else assert.equal(duringStop.status, 200, `${route} during-stop call`);
    onCall = null;
    await assertStillPaused(`${route} mid-request stop`);

    // Only a fresh click can resume the purchase.
    const ok = await postRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, validBody, { origin: PUBLIC_ORIGIN });
    if (signed) {
      assert.deepEqual([ok.status, ok.body.error], [409, 'writes_suspended'], route);
      assert.deepEqual(activity(), before, route);
      await assertStillPaused(route);
      continue;
    }
    assert.equal(ok.status, 200, `${route} accepted`);
    assert.equal(world.stopGuard.isSuspended(p.id), false, `${route} accepted removes pause row`);
  }
});

test('an approval keeps a pause and a handoff lifts it only when the client accepts', async (t) => {
  let given = null, calls = 0;
  const answer = async ({ operationId, token }) => {
    calls++;
    return { operation: world.purchases.portalOperation(operationId, token), ...given };
  };
  const world = makeMountedPortal(t, { purchasesOverride: { approve: answer, prepareHandoff: answer } });
  const server = await listenApp(world.app), p = world.seed('client-refusal', { status: 'approved' });
  t.after(() => server.close());
  for (const [route, more] of [['approve', { challengeId: 'c1', signature: 'sig' }], ['handoff', {}]]) {
    for (const [label, result, stays] of [
      ['a refusal', { payload: null, refused: 'node_build_unreviewed' }, true],
      ['a payment that was handed out before', { payload: null, refused: 'native_payment_already_issued' }, true],
      ['a payment', { payload: { TEST: 'payment' } }, false],
      ['no payment and no refusal', { payload: null }, false],
    ]) {
      world.stopGuard.commitObservation({ operationId: p.id, route: 'view' });
      given = result;
      const activity = () => [calls, world.db.prepare('SELECT total_changes() AS n').get().n];
      const before = activity();
      const res = await postRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, { token: p.token, ...more });
      if (route === 'approve') {
        assert.deepEqual([res.status, res.body.error], [409, 'writes_suspended'], label);
        assert.equal(world.stopGuard.isSuspended(p.id), true, label);
        assert.deepEqual(activity(), before, label);
        continue;
      }
      assert.deepEqual([res.status, Boolean(res.body.refusal), res.body.writesSuspended], [200, 'refused' in result, stays], `${route}, ${label}`);
      assert.equal(world.stopGuard.isSuspended(p.id), stays, `${route}, ${label}`);
    }
  }
});

test('a saved plan resumes on an accepted click without signature fields', async t => {
  let accept = false;
  const calls = [];
  const world = makeMountedPortal(t, { purchasesOverride: {
    async agreementPlan(args) {
      calls.push([args.signature, args.delegationSignature]);
      if (!accept) throw new OperationError('wrong_wallet', 'Connect the wallet bound to this purchase.');
      const operation = world.purchases.portalOperation(args.operationId, args.token);
      return { operation, request: { ...requestFor(operation.state.protocol.planned), message: 'saved plan' } };
    },
  } });
  const server = await listenApp(world.app);
  t.after(() => server.close());
  const saved = signingPurchase();
  const p = world.seed('saved-plan', saved);
  const plan = body => postRaw(server.origin, `/portal/api/purchase/${p.id}/agreement/plan`, { token: p.token, ...body });
  world.stopGuard.commitObservation({ operationId: p.id, route: 'view' });
  const changes = () => world.db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  for (const field of ['signature', 'delegationSignature']) {
    for (const value of ['sig', '', null, false, 0, [], {}]) {
      const result = await plan({ [field]: value });
      assert.deepEqual([result.status, result.body.error], [409, 'writes_suspended'], field);
      assert.equal(world.stopGuard.isSuspended(p.id), true);
      assert.deepEqual(calls, []);
      assert.equal(changes(), before);
    }
  }
  const refused = await plan({});
  assert.deepEqual([refused.status, refused.body.error], [409, 'wrong_wallet']);
  assert.equal(world.stopGuard.isSuspended(p.id), true);
  assert.deepEqual(calls, [['', undefined]]);
  accept = true;
  const accepted = await plan({});
  assert.equal(accepted.status, 200);
  const { plan: { agreementHash }, agreementMessage, anchorMessage } = saved.state.protocol.planned;
  assert.deepEqual(accepted.body.signRequest, { kind: 'agreement', message: 'saved plan', agreementHash, agreementMessage, anchorMessage });
  assert.equal(accepted.body.writesSuspended, false);
  assert.equal(world.stopGuard.isSuspended(p.id), false);
  assert.deepEqual(calls, [['', undefined], ['', undefined]]);
});

test('a No lifts a pause only when the purchase is saved as ended with a known outcome', async (t) => {
  let record = null, walletRelease = null;
  const delivery = { releaseRecord: args => record ?? saved.releaseRecord(args) };
  const stored = state => ({ complete: true, delivery: { state, requestHash: HASH_A } });
  const world = makeMountedPortal(t, {
    endPurchase: async (args) => ({ ended: endAgreement({ ...args, db: world.db, ops: world.ops, delivery, signedLane, now: Date.now }), walletRelease }),
    routerOptions: { shownPurchase: (args) => shownPurchase({ ...args, ops: world.ops, delivery, signedLane, now: Date.now }) },
  });
  const signedLane = createSignedLaneReader({ db: world.db });
  const saved = createAgreementCreateDelivery({ db: world.db, signedLane, gates: {} });
  const server = await listenApp(world.app);
  t.after(() => server.close());
  const signing = { stage: 'agreement-signing' };
  for (const [label, status, protocol, kept, ended, after, stays] of [
    ['nobody fetched the request', 'agreement_pending', signing, stored('issued'), 'ended', 'cancelled', false],
    ['it ended before', 'cancelled', signing, stored('issued'), 'ended', 'cancelled', false],
    ['a wallet fetched the request', 'agreement_pending', signing, stored('claimed'), 'already-started', 'agreement_pending', true],
    ['the delivery record cannot be read', 'agreement_pending', signing, { complete: false }, 'record-unreadable', 'agreement_pending', true],
    ['the payment is with the wallet', 'payment_handoff', { stage: 'agreement-anchored', agreement: {} }, stored('claimed'), undefined, 'payment_handoff', true],
    ['the payment is verified and the delivery is open', 'settled_verified', { stage: 'delivery-waiting', agreement: {} }, stored('claimed'), undefined, 'settled_verified', true],
    // The client's claim mark without a saved request is no complete record (saved-record-answers.test.mjs reads it from the database).
    ['it ran out with an unknown outcome', 'expired', { ...signing, walletAnchorClaimed: true }, { complete: false, delivery: null }, 'record-unreadable', 'expired', true],
    ['the expired claim is read from the delivery', 'expired', { ...signing, walletAnchorClaimed: true }, null, 'record-unreadable', 'expired', true],
  ]) {
    const p = world.seed(label, { status, state: { protocol } });
    record = kept && { operationId: p.id, ...kept };
    world.stopGuard.commitObservation({ operationId: p.id, route: 'view' });
    const res = await postRaw(server.origin, `/portal/api/purchase/${p.id}/decline`, { token: p.token, page: 'agreement' });
    if (!kept) {
      assert.equal(res.body.evidence.outcomeUnknown, true);
      assert.equal(world.stopGuard.isSuspended(p.id), true);
      assert.equal(world.ops.get(p.accountId, p.id).status, 'expired');
    }
    assert.deepEqual([res.status, res.body.ended?.state, world.ops.get(p.accountId, p.id).status], [200, ended, after], label);
    assert.deepEqual([world.stopGuard.isSuspended(p.id), res.body.writesSuspended], [stays, stays], label);
  }

  const p = world.seed('original connection required', { status: 'agreement_pending', state: { protocol: signing } });
  record = { operationId: p.id, ...stored('issued') };
  walletRelease = { state: 'binding-changed', purchaseId: p.id };
  world.stopGuard.commitObservation({ operationId: p.id, route: 'view' });
  const result = await postRaw(server.origin, `/portal/api/purchase/${p.id}/decline`, { token: p.token, page: 'agreement' });
  assert.deepEqual([result.status, result.body.status, result.body.walletRelease], [200, 'cancelled', walletRelease]);
  assert.deepEqual([world.stopGuard.isSuspended(p.id), result.body.writesSuspended], [false, false]);
});

// Each explicit route with a body it accepts and the client method it calls.
const CLIENT_CALLS = [
  ['challenge', 'issueApprovalChallenge', { address: BUYER }], ['approve', 'approve', { challengeId: 'c1', signature: 'sig' }], ['handoff', 'prepareHandoff', {}],
  ['native-payment/lane', 'nativePaymentLane', { key: 'lane' }],
  ['agreement/identity', 'agreementIdentity', { address: BUYER }], ['agreement/plan', 'agreementPlan', { signature: 'sig' }], ['agreement/sign', 'agreementSubmit', { agreementSignature: 'sig' }],
  ['completion/request', 'completionRequest', {}], ['completion/countersign', 'completionCountersign', { bundleSignature: 'sig' }],
];

test('a request of the buyer whose client call meets the stop saves the pause on each explicit route, and no other refusal or token does', async (t) => {
  let thrown = null;
  const refuse = async () => { throw thrown; };
  const world = makeMountedPortal(t, { purchasesOverride: Object.fromEntries(CLIENT_CALLS.map(([, method]) => [method, refuse])) });
  const server = await listenApp(world.app), ordinary = world.seed('stop-in-the-call');
  const signing = world.seed('stop-when-signing', signingPurchase());
  t.after(() => server.close());
  const rows = () => world.db.prepare('SELECT operation_id, route, cause FROM stop_suspensions').all().map((row) => ({ ...row }));
  for (const [route, , body] of CLIENT_CALLS) {
    const p = route === 'agreement/sign' ? signing : ordinary;
    const send = (token) => postRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, { token, ...body }, { origin: PUBLIC_ORIGIN });
    for (const code of ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
      world.db.prepare('DELETE FROM stop_suspensions').run();
      thrown = new OperationError(code, 'TEST');
      assert.deepEqual([(await send('x'.repeat(43))).status, rows()], [404, []], `${route} ${code}: a foreign token`);
      const res = await send(p.token);
      assert.deepEqual([res.status, res.body.error], [409, code], `${route} ${code}`);
      assert.deepEqual(rows(), [{ operation_id: p.id, route, cause: code }], `${route} ${code}: one pause`);
    }
    const auto = await postRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token });
    assert.deepEqual([auto.status, auto.body.error], [409, 'writes_suspended'], `${route}: an automatic check waits for a click`);

    // Another refusal, also a seller's own with the same code, is no stop of this server.
    world.db.prepare('DELETE FROM stop_suspensions').run();
    for (const [error, answered] of [[new OperationError('purchase_path_held', 'TEST'), 'purchase_path_held'], [new SellerRefusedError('writes_stopped', 'TEST', 409), 'seller_refused']]) {
      thrown = error;
      const res = await send(p.token);
      assert.deepEqual([res.status, res.body.error, rows()], [409, answered, []], `${route}: ${answered}`);
    }
  }
});

// Codes this server has a meaning of its own for, a name every object has, a code that is no plain one, and none.
const OWN_CODES = ['writes_stopped', 'plan_in_progress', 'agreement_context_held', 'session_gone_reapprove', 'writes_suspended'];
const SELLER_CODES = [...OWN_CODES, 'constructor', 'An odd code!', undefined];
const SELLER_TEXT = 'TEST seller text';
const sellerAnswer = (code, details) => ({ error: 'seller_refused', message: details ? 'the seller did not accept this request' : 'the seller refused this request', ...(/^[a-z0-9_]+$/.test(code ?? '!') ? { cause: code } : {}), ...(details ? { details } : {}) });

test("a seller's refusal on a step-by-step route is answered as the seller's with its code as the cause and saves no pause, and this server's own error with the same code answers and pauses as before", async (t) => {
  let thrown = null;
  const refuse = async (args) => { throw thrown(args); };
  const calls = [...CLIENT_CALLS, ['protocol/recheck', 'protocolRecheck', { resume: true }], ['protocol/recheck', 'protocolRecheck', {}], ['report', 'reportWalletResult', { txHash: HASH_A }], ['auto/recheck', 'verifyDeal', {}]];
  const world = makeMountedPortal(t, { portalAutoAdvance: 'on', purchasesOverride: Object.fromEntries(calls.map(([, method]) => [method, refuse])),
    routerOptions: { operations: { getByHandoff: (...args) => world.ops.getByHandoff(...args) } } });
  const server = await listenApp(world.app);
  t.after(() => server.close());
  let seeded = 0;
  const pauses = (id) => world.db.prepare('SELECT cause FROM stop_suspensions WHERE operation_id = ?').all(id).map(({ cause }) => cause);
  const ask = async (route, body, error, prepare = () => {}) => {
    const setup = route === 'agreement/sign' ? signingPurchase()
      : /^(?:agreement|protocol)\//.test(route) ? { status: 'agreement_pending', state: { protocol: { stage: 'identity', attempts: [] } } } : {};
    const p = world.seed(`seller-code-${seeded++}`, route === 'report' ? { status: 'payment_handoff' } : setup);
    prepare(p);
    thrown = () => error(p);
    const { status, body: answer } = await postRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, { token: p.token, ...body }, { origin: PUBLIC_ORIGIN });
    return { status, answer, pauses: pauses(p.id) };
  };
  const end = ({ id }, code, more = {}) => {
    const reason = more.local ? 'TEST' : `${code}: ${SELLER_TEXT}`;
    const attempt = { at: new Date().toISOString(), step: 'agreement-context', outcome: 'rejected', reason };
    const bootstrapEnd = { kind: 'failed-bootstrap', code, ...(more.local ? {} : { status: 429 }), ...more };
    world.db.prepare("UPDATE operations SET status = 'agreement_rejected', state = ? WHERE id = ?")
      .run(JSON.stringify({ protocol: { stage: 'bootstrap-failed', bootstrapEnd, attempts: [attempt] } }), id);
  };

  for (const [route, , body] of calls) {
    for (const code of SELLER_CODES) {
      const label = `${route} ${JSON.stringify(body)} ${code}`;
      assert.deepEqual(await ask(route, body, () => new OperationError(code, SELLER_TEXT, { status: 403 })), { status: 409, answer: sellerAnswer(code, { status: 403 }), pauses: [] }, `${label}: a session answer`);
      assert.deepEqual(await ask(route, body, () => new SellerRefusedError(code, SELLER_TEXT, 403)), { status: 409, answer: sellerAnswer(code), pauses: [] }, `${label}: a signed answer`);
      // A refusal that ended the seller session is saved first and then thrown with its code only.
      if (code && /^(?:agreement|protocol)\//.test(route)) {
        assert.deepEqual(await ask(route, body, (p) => { end(p, code); return new OperationError(code, `${code}: ${SELLER_TEXT}`); }), { status: 409, answer: sellerAnswer(code), pauses: [] }, `${label}: a saved end`);
      }
    }
    for (const code of OWN_CODES) {
      const label = `${route} ${JSON.stringify(body)} ${code}`, running = code === 'plan_in_progress', stopped = code === 'writes_stopped';
      const own = await ask(route, body, () => Object.assign(new OperationError(code, 'TEST'), running ? { httpStatus: 202 } : {}));
      // Under a stop the report route keeps the wallet's report and answers the saved purchase.
      if (stopped && route === 'report') assert.deepEqual([own.status, own.answer.verification, own.pauses], [200, null, [code]], label);
      else assert.deepEqual(own, { status: running ? 202 : 409, answer: { error: code, message: route === 'agreement/plan' && code === 'agreement_context_held'
        ? 'The Agreement context is not ready or could not be used; no Agreement was planned or signed.' : 'TEST' }, pauses: stopped ? [code] : [] }, label);
    }
  }

  // The client's own end of a session, another error on an ended purchase, and a stop that comes up on one, stay this server's.
  const plan = (error, prepare) => ask('agreement/plan', { signature: 'sig' }, error, prepare);
  const expired = 'context_challenge_expired';
  assert.deepEqual(await plan((p) => { end(p, expired, { local: true }); return new OperationError(expired, 'TEST'); }), { status: 409, answer: { error: expired, message: 'TEST' }, pauses: [] });
  assert.deepEqual(await plan(() => new OperationError('invalid_state', 'TEST'), (p) => end(p, 'writes_stopped')), { status: 409, answer: { error: 'invalid_state', message: 'TEST' }, pauses: [] });
  const kill = join(world.dataDir, 'KILL');
  assert.deepEqual(await plan(() => { writeFileSync(kill, ''); return new OperationError('writes_stopped', 'TEST'); }, (p) => end(p, 'writes_stopped')), { status: 409, answer: { error: 'writes_stopped', message: 'TEST' }, pauses: ['writes_stopped'] });
  rmSync(kill);
});

test("a wallet report that the seller refuses is not taken for a report this server cannot record or for a purchase it holds, and this server's own refusals of a report are as before", async (t) => {
  let thrown = null;
  const world = makeMountedPortal(t, { purchasesOverride: { async reportWalletResult() { throw thrown; } }, routerOptions: { restartCheck: { isHeld: () => true } } });
  const server = await listenApp(world.app), p = world.seed('seller-report', { status: 'payment_handoff' });
  t.after(() => server.close());
  const report = async (error) => { thrown = error; const { status, body } = await postRaw(server.origin, `/portal/api/purchase/${p.id}/report`, { token: p.token, txHash: HASH_A }); return [status, body]; };
  for (const code of ['sdk_purchases_off', 'profile_not_admitted', 'tp1_test', 'purchase_path_held', 'recovery_held']) {
    assert.deepEqual(await report(new OperationError(code, SELLER_TEXT, { status: 403 })), [409, sellerAnswer(code, { status: 403 })], code);
    const [status, own] = await report(new OperationError(code, 'TEST', code === 'recovery_held' ? { cause: 'recovery_readback_only' } : undefined));
    if (/_held$/.test(code)) assert.deepEqual([status, own.verification, own.id], [200, null, p.id], code);
    else assert.deepEqual([status, own.error, own.details], [503, 'not_configured', { reason: code }], code);
  }
});

test('a guarded route under the stop file reads a body of up to 65,536 bytes for its token and saves no pause for a larger one', async (t) => {
  const world = makeMountedPortal(t), server = await listenApp(world.app), p = world.seed('body-size');
  t.after(() => server.close());
  const sized = (bytes) => { const body = JSON.stringify({ token: p.token, pad: '' }); return body.replace('"pad":"', `"pad":"${'a'.repeat(bytes - body.length)}`); };
  writeFileSync(join(world.dataDir, 'KILL'), '');
  for (const [bytes, rows] of [[65_537, 0], [65_536, 1]]) {
    const body = sized(bytes);
    assert.equal(Buffer.byteLength(body), bytes);
    const res = await postRaw(server.origin, `/portal/api/purchase/${p.id}/handoff`, body);
    assert.deepEqual([res.status, res.body.error], [409, 'writes_stopped'], `${bytes} bytes`);
    assert.equal(world.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(p.id).length, rows, `${bytes} bytes`);
  }
});

test('a pause that another request saves for the same purchase while a click runs outlives that click, and one of another purchase does not count', async (t) => {
  let during = null;
  const world = makeMountedPortal(t, { purchasesOverride: { async prepareHandoff({ operationId, token }) {
    world.stopGuard.commitObservation({ operationId: during.id, route: 'view' });
    return { operation: world.purchases.portalOperation(operationId, token), payload: { TEST: 'payment' } };
  } } });
  const server = await listenApp(world.app), own = world.seed('own'), other = world.seed('other');
  t.after(() => server.close());
  for (const [saved, stays] of [[own, true], [other, false]]) {
    world.stopGuard.commitObservation({ operationId: own.id, route: 'view' });
    during = saved;
    assert.equal((await postRaw(server.origin, `/portal/api/purchase/${own.id}/handoff`, { token: own.token })).status, 200);
    assert.equal(world.stopGuard.isSuspended(own.id), stays, saved === own ? 'the same purchase' : 'another purchase');
  }
});

test('without a configured purchase service a guarded route saves the pause for an open token of the purchase and for no other', async (t) => {
  const world = makeMountedPortal(t, {
    purchasesOverride: { portalOperation() { throw new OperationError('not_configured', 'TEST'); } },
    routerOptions: { operations: { getByHandoff: (id, token) => world.ops.getByHandoff(id, token) } },
  });
  const server = await listenApp(world.app), p = world.seed('no-service'), other = world.seed('no-service-other');
  t.after(() => server.close());
  const rows = () => world.db.prepare('SELECT operation_id FROM stop_suspensions').all().map((row) => row.operation_id);
  const send = (token) => postRaw(server.origin, `/portal/api/purchase/${p.id}/handoff`, { token });
  const set = (column, value) => world.db.prepare(`UPDATE operations SET ${column} = ? WHERE id = ?`).run(value, p.id);
  const { handoff_expires_at: open } = world.db.prepare('SELECT handoff_expires_at FROM operations WHERE id = ?').get(p.id);
  writeFileSync(join(world.dataDir, 'KILL'), '');

  const first = await send('x'.repeat(43));
  assert.deepEqual([first.status, first.body.error], [409, 'writes_stopped']);
  assert.deepEqual([await send(other.token), rows()], [first, []], 'the token of another purchase');
  set('handoff_expires_at', new Date(Date.now() - 1).toISOString());
  assert.deepEqual([await send(p.token), rows()], [first, []], 'an expired token');
  set('handoff_expires_at', open);
  set('kind', 'identity');
  assert.deepEqual([await send(p.token), rows()], [first, []], 'an operation that is no purchase');
  set('kind', 'purchase');
  assert.deepEqual([await send(p.token), rows()], [first, [p.id]], 'the open token');
});

test('createStopOwner returns null when getByHandoff throws and leaves another purchase pause unchanged', async (t) => {
  const world = makeMountedPortal(t, {
    purchasesOverride: { portalOperation() { throw new OperationError('not_configured', 'TEST'); } },
    routerOptions: { operations: { getByHandoff() { throw new Error('TEST lookup failed'); } } },
  });
  const server = await listenApp(world.app), p = world.seed('throwing-owner'), other = world.seed('paused-other');
  t.after(() => server.close());
  const rows = () => world.db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all().map((row) => row.operation_id);
  world.stopGuard.commitObservation({ operationId: other.id, route: 'view' });

  const authorize = createStopOwner({
    purchases: { portalOperation() { throw new OperationError('not_configured', 'TEST'); } },
    operations: { getByHandoff() { throw new Error('TEST lookup failed'); } },
    accounts: world.accounts,
  });
  assert.equal(authorize({ params: { id: p.id } }, p.token), null);

  writeFileSync(join(world.dataDir, 'KILL'), '');
  const res = await postRaw(server.origin, `/portal/api/purchase/${p.id}/handoff`, { token: p.token });
  assert.deepEqual([res.status, res.body.error], [409, 'writes_stopped']);
  assert.deepEqual(rows(), [other.id]);
});
