// Interactions where the staged Start routes, staged Start page, stop file,
// unknown-outcome handling and plugin restarts meet on one branch.
import './helpers/lift-purchase-hold.mjs';
import { requestFor, signingProtocol, unsignedAgreement } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { registerHooks } from 'node:module';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SWITCH_ON = new URL('../src/sdk/switch-on.mjs', import.meta.url).href;
const begins = new WeakMap();
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const found = nextResolve(specifier, context);
    if (found.url !== SWITCH_ON || !context.parentURL?.endsWith('/src/portal/start-intent.mjs')) return found;
    globalThis.__startLineBegins = begins;
    const source = `import * as actual from ${JSON.stringify(SWITCH_ON)};
      export const invokeBuyerBegin = async (purchases, request) => (globalThis.__startLineBegins.get(purchases) ?? ((asked) => actual.invokeBuyerBegin(purchases, asked)))(request);`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, format: 'module', shortCircuit: true };
  },
});

const express = (await import('express')).default;
const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { boundedJson } = await import('../public/portal/embedded-wallet/bounded-http.mjs');
const { ebSign, ebTransmit } = await import('../public/portal/embedded-wallet/effect-boundary.mjs');
const { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } = await import('../public/portal/seller-session-delegation.mjs');
const { sellerTextLine } = await import('../public/portal/seller-text.mjs');
const { createIntentGate } = await import('../public/portal-intent/gate.mjs');
const { runStart } = await import('../public/portal-intent/start-flow.mjs');
const { createOperationStore, OperationError } = await import('../src/operations.mjs');
const { createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
const { createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { START_INTENT_TTL_MS, createStartIntents } = await import('../src/portal/start-intent.mjs');
const { createStopFileCheckSync } = await import('../src/stop-file.mjs');
const { createStopGuard } = await import('../src/stop-guard.mjs');
const { PURCHASE_SERVICE_PASSIVE } = await import('../src/sdk/activation-seams.mjs');
const { endAgreement, shownPurchase } = await import('../src/sdk/unsent-agreement.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { sha256Hex } = await import('../src/util/ids.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { createWorld } = await import('./helpers/effect-boundary-doubles.mjs');
const { makeStagedFixture, UUID_V4 } = await import('./helpers/start-staged-tp1-world.mjs');
const { now } = await import('./helpers/tp1-create-content.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');
const { flush } = await import('./helpers/portal-auto-dom.mjs');
const { createSdkWalletSession } = await import('../public/portal/embedded-wallet/sdk-provider.mjs');
const { createDurableRecordStore } = await import('../public/portal/embedded-wallet/effect-records.mjs');
const { createSignatureJournal } = await import('../public/portal-intent/signature-journal.mjs');
const { createFakeIndexedDb } = await import('./helpers/indexeddb-double.mjs');
const { authority, transport } = await import('./helpers/portal-tp1.mjs');
const { createFakeClock, createFakeLocks } = await import('./helpers/wallet-fence-doubles.mjs');

test.after(() => { hook.deregister(); delete globalThis.__startLineBegins; });

const later = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const hexOf = (bytes) => Buffer.from(bytes).toString('hex');
const emptyHistory = (lane) => ({ success: true, data: { lane, identity: null, hash: null, records: [] } });

// With `askWaitMs` the calls of a purchase wait for each other in the server's own delivery store, for at most that long.
async function makeLiveRestartWorld(t, { stopBeforeBegin = false, withStopGuard = false, buyerAddress = null, askWaitMs = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-start-line-'));
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true, buyerAddress });
  const wallet = fx.input.wallet;
  const accountId = fx.input.view.terms.buyer.accountId;
  const clock = { at: now };
  t.mock.method(Date, 'now', () => clock.at);

  const w = {
    fx, wallet, accountId, clock, dir, killPath: join(dir, 'KILL'),
    delivery: null, beginCalls: 0, submitCalls: 0, stopped: stopBeforeBegin,
    // before[step] runs ahead of that client step's first save; endRefusal is thrown in place of ending the purchase.
    before: {}, endRefusal: null,
    // asked: each step the client asked the seller for. nonce: the wallet nonce the next Start reads.
    asked: [], nonce: fx.input.start.wallet.plannedNonce - 1,
    origin: null, starts: null, stopGuard: null, id: null, token: null, onStep: null,
  };
  let db, ops, server;

  const row = () => ops.get(accountId, w.id);
  const proto = () => row().state.protocol;
  const write = ({ protocol, ...columns }) => {
    const values = { ...columns, ...(protocol ? { state: JSON.stringify({ ...row().state, protocol: { ...row().state.protocol, ...protocol } }) } : {}) };
    db.prepare(`UPDATE operations SET ${Object.keys(values).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(values), w.id);
  };
  w.write = write;
  w.row = row;
  w.suspendRows = () => db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(w.id);
  w.installKill = () => writeFileSync(w.killPath, '');
  w.removeKill = () => rmSync(w.killPath, { force: true });

  const challengeScope = {
    buyer: fx.scope.buyer, seller: fx.scope.seller, jobId: fx.scope.jobId,
    listingPin: fx.scope.listingPin, generatedAt: fx.generatedAt,
  };
  const proofPayload = JSON.parse(fx.proofMessage.slice('dacs-session-begin:v1:'.length));
  const claimDid = `did:demos:agent:${fx.delegation.payload.sessionPublicKey}`;

  // As the client, which saves these three signatures as base64url whatever form they came in.
  const kept = (signature) => (/^[0-9a-f]{128}$/.test(signature) ? Buffer.from(signature, 'hex').toString('base64url') : signature);
  const steps = {
    async agreementBeginRequest() {
      w.beginCalls += 1;
      if (w.stopped) throw new OperationError('writes_stopped', 'host stop refused: writes_stopped');
      if (!proto().sessionBegin) {
        write({ protocol: { sessionBegin: { requestId: UUID_V4, scope: fx.scope, challengeScope, proofPayload, buyerProofMessage: fx.proofMessage }, contextScopeHash: fx.scope.contextScopeHash, challengeScope } });
      }
      return { operation: row(), message: proto().sessionBegin.buyerProofMessage };
    },
    async agreementBeginAccept({ buyerProofSignature }) {
      w.beginCalls += 1;
      if (w.stopped) throw new OperationError('writes_stopped', 'host stop refused: writes_stopped');
      await w.onStep?.('agreementBeginAccept:entry');
      const p = proto();
      if (p.sellerSuspension) throw new OperationError('invalid_state', 'the purchase no longer authorizes this seller request');
      if (!p.sessionBegin.body) write({ protocol: { sessionBegin: { ...p.sessionBegin, body: { requestId: UUID_V4, scope: fx.scope, challengeScope, buyerProof: { payload: proofPayload, signature: kept(buyerProofSignature) } } } } });
      if (!proto().sessionBegin.claim) w.asked.push('begin');
      if (!proto().sessionBegin.claim) write({ protocol: { sessionBegin: { ...proto().sessionBegin, claim: claimDid } } });
      return { operation: row(), claim: proto().sessionBegin.claim };
    },
    async agreementIdentity() {
      if (!proto().delegationMessage) write({ protocol: { sessionDelegation: { payload: fx.delegation.payload }, delegationMessage: fx.delegation.message } });
      const p = proto();
      return { operation: row(), delegation: { payload: p.sessionDelegation.payload, message: p.delegationMessage } };
    },
    async agreementDelegation({ delegationSignature }) {
      if (!proto().sessionDelegation?.signature) write({ protocol: { sessionDelegation: { ...proto().sessionDelegation, signature: kept(delegationSignature) } } });
      if (!proto().identity) w.asked.push('delegation');
      if (!proto().identity) write({ protocol: { challenge: fx.challenge, challengeScope, identity: { bundle: fx.bundle, message: fx.identityMessage } } });
      return { operation: row(), message: proto().identity.message };
    },
    async agreementIdentityAccept({ presentationSignature }) {
      if (!proto().buyerBundle) w.asked.push('identity');
      if (!proto().buyerBundle) write({ protocol: { buyerBundle: { ...fx.bundle, presentation: { kind: 'per-claim', signatures: [{ ref: fx.scope.buyer, signature: kept(presentationSignature) }] } }, contextChallenge: { answer: { sessionNonce: fx.challenge.sessionNonce, expiresAt: fx.challenge.expiresAt } } } });
      return { operation: row() };
    },
    async agreementContextAccept() {
      if (!proto().contextAcceptance?.resolved) write({ protocol: { contextAcceptance: { requestId: 'ctx-1', resolved: { disposition: 'present' } } } });
      return { operation: row() };
    },
    async agreementPlan() {
      if (!proto().planned) write({ protocol: signingProtocol({ draft: fx.draft }) });
      return { operation: row(), request: requestFor(proto().planned) };
    },
    async agreementSubmit({ agreementSignature }) {
      w.submitCalls += 1;
      await w.onStep?.('agreementSubmit:entry');
      if (!proto().signatures) w.asked.push('agreement');
      if (!proto().signatures) write({ protocol: { revision: proto().revision + 1, signatures: { agreement: agreementSignature } } });
      w.delivery ??= { id: fx.delivery.id, state: 'issued' };
      await w.onStep?.('agreementSubmit:end');
      return { operation: row() };
    },
    // As in the client, a suspension is lifted only by the call that names it.
    async protocolRecheck({ resumeSuspensionId }) {
      if (proto().sellerSuspension && proto().sellerSuspension.id === resumeSuspensionId) write({ protocol: { sellerSuspension: undefined } });
      return { operation: row() };
    },
  };

  let accounts;
  async function open() {
    db = openDatabase(join(dir, 'app.sqlite'));
    ops = createOperationStore({ db, handoffSecret: 'start-line-secret'.repeat(3), now: () => clock.at });
    accounts = { walletLinkGeneration: addr => addr === wallet ? 'TEST-link' : null, walletOwner: (addr) => db.prepare('SELECT account_id FROM wallets WHERE address = ?').get(addr)?.account_id };
    const step = (k) => [k, async (args) => { await w.before[k]?.(args); return steps[k](args); }];
    const beginMap = Object.fromEntries(['agreementBeginRequest', 'agreementBeginAccept'].map(step));
    const stagedMap = Object.fromEntries(Object.keys(steps).filter((k) => !beginMap[k]).map(step));
    const purchases = Object.freeze({
      ...Object.fromEntries(PURCHASE_SERVICE_PASSIVE.map((k) => [k, () => { throw new OperationError('not_configured', 'passive off'); }])),
      portalOperation(id, token) {
        const op = ops.getByHandoff(id, token);
        if (!op || op.kind !== 'purchase') throw new OperationError('not_found', 'operation not found');
        return op;
      },
      portalEvidence(operation) {
        return { paymentMode: 'native', reportedTxHash: null, protocol: { layers: { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' }, ...(operation.state?.protocol ?? { stage: 'identity' }) } };
      },
      status(a, id) { return { operation: ops.get(a, id), history: ops.history(id) }; },
      planRunning() { return false; },
      ...stagedMap,
    });
    begins.set(purchases, ({ action, args }) => beginMap[action](args));
    const proven = new WeakSet();
    const readPurchase = (id, token) => { const op = ops.getByHandoff(id, token); if (op) proven.add(op); return op; };
    let queue = null;
    w.starts = createStartIntents({
      purchases, accounts, now: () => clock.at, paidWriteFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS, endWithdrawn: async (id) => Boolean(await queue?.endWithdrawn(id)),
      chain: { getAddressNonce: async () => w.nonce },
      readPurchase,
      admittedBindingFor: async (op) => (proven.has(op) ? Object.freeze({ state: 'admitted', wallet }) : null),
    });
    const signedLane = createSignedLaneReader({ db });
    const deliveryPort = { releaseRecord: ({ operationId }) => ({ operationId, complete: true, delivery: w.delivery && { ...w.delivery, requestHash: w.delivery.requestHash ?? '0'.repeat(64) } }) };
    const logger = createLogger({ level: 'error', sink: () => {} });
    const stopSync = withStopGuard ? createStopFileCheckSync({ dataDir: dir, logger }) : null;
    w.stopGuard = withStopGuard ? createStopGuard({ stopped: stopSync, db, dataDir: dir, now: () => clock.at, logger }) : null;
    w.stopGuard?.start();
    const endPurchase = async ({ accountId: a, operationId, why }) => {
      if (w.endRefusal) throw w.endRefusal;
      const ended = endAgreement({ db, ops, delivery: deliveryPort, signedLane, accountId: a, operationId, why, now: () => clock.at });
      const walletRelease = ended.state === 'ended' && w.delivery?.state === 'issued' ? { state: 'free', purchaseId: operationId } : null;
      return { ended, walletRelease };
    };
    queue = askWaitMs && createAgreementCreateDelivery({ db, starts: w.starts, signedLane, now: () => clock.at, askWaitMs,
      gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => existsSync(w.killPath), pathHeld: () => false, endPurchase } });
    const router = createPortalRouter({
      config: { publicOrigin: 'https://portal.example', intentApproval: 'on', portalAutoAdvance: 'off' },
      db, accounts, purchases, now: () => clock.at,
      logger, stopSync, stopGuard: w.stopGuard,
      createDelivery: { forOperation: () => w.delivery, ...(queue && { askClient: queue.askClient }) },
      shownPurchase: ({ accountId: a, operationId, status }) => shownPurchase({
        ops,
        delivery: deliveryPort,
        accountId: a,
        operationId,
        status,
        now: () => clock.at,
      }),
      endPurchase,
      startIntents: w.starts,
    });
    server = http.createServer(express().use(router));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    w.origin = `http://127.0.0.1:${server.address().port}`;
  }
  async function shut() {
    if (server) { await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }); server = null; }
    if (db) { db.close(); db = null; }
  }
  t.after(async () => { try { await shut(); } finally { rmSync(dir, { recursive: true, force: true }); } });

  await open();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, new Date(clock.at).toISOString());
  db.prepare("INSERT INTO wallets VALUES (?, ?, 'ed25519', ?, 'link-challenge')").run(wallet, accountId, new Date(clock.at).toISOString());
  /** Saves a purchase with the same terms; the world is about the one that `w.id` and `w.token` name. */
  w.addPurchase = (idempotencyKey, jobId) => {
    const { operation, handoffToken } = ops.createIdempotent({
      accountId, kind: 'purchase', idempotencyKey, request: {}, status: 'agreement_pending',
      terms: fx.input.view.terms, termsHash: fx.input.view.termsHash, jobId,
      state: { protocol: { stage: 'identity', listing: fx.input.start.listing } },
      expiresAt: fx.input.view.expiresAt,
    });
    createRecoveryRows({ db, now: () => clock.at }).create({ operationId: operation.id, accountId, wallet, accounts, currentBindingDigest: () => '1'.repeat(64) });
    return { id: operation.id, token: handoffToken };
  };
  Object.assign(w, w.addPurchase('start-line-interaction', fx.scope.jobId));
  w.restart = async () => { await shut(); await open(); };
  w.postStart = async () => {
    const res = await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: w.token, address: wallet }),
    });
    return { status: res.status, body: await res.json() };
  };
  return w;
}

async function postRoute(w, action, body = {}) {
  const res = await fetch(`${w.origin}/portal/api/purchase/${w.id}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: w.token, ...body }),
  });
  return { status: res.status, body: await res.json() };
}
const routeOf = (w, path) => path.slice(`/portal/api/purchase/${w.id}/`.length);

// `history` is the wallet's own record store: a map from lane to record that outlives the page and its gate.
function attachBrowserToLiveWorld(w, { dialog = () => true, stage5 = async ({ view }) => view, stopBeforeAgreementSign = false, history = null, api = async () => { throw new Error('unexpected passive api call'); } } = {}) {
  const b = { dialogs: [], signed: [], logs: [] };
  b.gate = createIntentGate({
    approve: async (request) => { b.dialogs.push(request); return dialog(request, b.dialogs.length); },
    checkDelegation: checkSellerSessionDelegation,
    sameWireProfile,
    tp1IdentityRecord: TP1_IDENTITY_RECORD,
    now: () => w.clock.at,
  });
  b.gate.attach({
    isLocked: () => false,
    getPublicAccount: () => ({ address: w.wallet }),
    request: async ({ method, params, effect }) => {
      if (method === 'readEffectHistory') return history?.has(params[0].lane) ? { success: true, data: structuredClone(history.get(params[0].lane)) } : emptyHistory(params[0].lane);
      if (method !== 'sign') return { success: false, error: { code: 'unexpected_method' } };
      if (stopBeforeAgreementSign && effect.purpose === 'agreement' && existsSync(w.killPath)) {
        return { success: false, error: { code: 'writes_stopped', message: 'writes are stopped while the stop file is present; readback stays available' } };
      }
      const message = params[0];
      const ok = await b.gate.approve({ method: 'sign', address: w.wallet, message });
      if (ok !== true) return { success: false, error: { code: 'user_rejected' } };
      const hash = sha256Hex(message);
      const lane = JSON.stringify(['msg', effect.operationId, effect.purpose, hash]);
      const ew = createWorld({ operationId: effect.operationId, lane });
      ew.checks.approval = () => effect.approval();
      const sigBytes = new Uint8Array(64).fill(0x41 + b.signed.length);
      const pass = await ew.runPass({
        approvalRevision: effect.approvalRevision,
        sign: (handle) => ebSign(async () => { b.signed.push({ purpose: effect.purpose, message }); return sigBytes; }, handle)(),
        stages: [{ name: 'dispatch', send: (handle, bytes) => ebTransmit((hex) => effect.submit(hexOf(hex)), handle)(bytes) }],
      });
      history?.set(lane, { lane, identity: { operationId: effect.operationId, pinVersion: 'pin-1', approvalRevision: effect.approvalRevision }, hash,
        records: ew.records.records(lane).map(({ kind, passId, stage }, i) => ({ seq: i + 1, kind, passId, ...(stage ? { stage } : {}) })) });
      const outcome = pass.outcomes[0];
      if (outcome?.state !== 'acknowledged') return { success: false, error: { code: 'dispatch_not_acknowledged' } };
      return { success: true, data: { signature: hexOf(sigBytes), type: 'ed25519', address: w.wallet, submitted: outcome.result } };
    },
  });
  b.run = () => runStart({
    id: w.id,
    token: w.token,
    address: w.wallet,
    gate: b.gate,
    api,
    origin: w.origin,
    sdk: true,
    boundedJson: (url, opts) => boundedJson(`${w.origin}${url}`, opts),
    sellerTextLine,
    stage5,
    log: (text, cls) => b.logs.push({ text, cls }),
    now: () => w.clock.at,
    wait: async () => {},
  });
  return b;
}

function mountOpenStartPage(w, b, view = unsignedAgreement('identity'), answer = async () => ({ ok: true, data: {} })) {
  const h = portalHarness(
    view,
    answer,
    {
      page: 'hooked',
      pageSdk: true,
      token: w.token,
      fixture: { id: w.id, terms: w.fx.input.view.terms, termsHash: w.fx.input.view.termsHash, address: w.wallet },
      profile: {
        profile: 'testnet-tp1',
        network: w.fx.input.view.terms.network,
        chainIdentity: w.fx.input.view.terms.domain.chainIdentity,
        evidenceMode: 'testnet-tp1-pinned',
        methods: ['sendTransaction'],
      },
    },
  );
  h.context.spy = { covers: () => true, run: () => b.run() };
  vm.runInContext('startIntent = spy', h.context);
  return h;
}

/** A page load over the mounted routes: a new gate over the same wallet record, and the view the server answers now. */
async function loadPage(w, options) {
  const api = async (path, body) => {
    const { status, body: data } = await postRoute(w, routeOf(w, path), body);
    if (status >= 400) throw Object.assign(new Error(data.message), { code: data.error });
    return data;
  };
  const b = attachBrowserToLiveWorld(w, { api, ...options }), { body: view } = await postRoute(w, 'view');
  const h = mountOpenStartPage(w, b, view, async (path, body) => { const { status, body: data } = await postRoute(w, routeOf(w, path), body); return { ok: status < 400, status, data }; });
  await h.start();
  const button = (id) => h.document.getElementById('flow').querySelector(`button[id="${id}"]`);
  return { b, text: () => h.document.getElementById('flow').text, log: () => b.logs.map(({ text }) => text).concat(h.document.getElementById('log').text).join('\n'),
    start: () => button('dacs-sign-agreement'), end: () => button('dacs-decline'),
    async click(id) { await button(id).fire('click'); await flush(); }, close: () => h.destroy?.() };
}

test('3a: a fresh Start click while the stop file is present refuses writes_stopped and sends nothing to the wallet', async (t) => {
  const w = await makeLiveRestartWorld(t, { stopBeforeBegin: true });
  const b = attachBrowserToLiveWorld(w);
  const h = mountOpenStartPage(w, b);
  await h.start();

  const btn = h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]');
  assert.ok(btn, 'Start button mounted on page');
  await btn.fire('click');
  await flush();

  assert.equal(b.dialogs.length, 0, 'no approval dialog opened while stopped');
  assert.equal(b.signed.length, 0, 'nothing sent to wallet while stopped');
  assert.equal(w.starts.current(w.id), null, 'no Start record kept after stop refusal');
  assert.match(h.document.getElementById('log').text, /writes_stopped/i);
  h.destroy?.();
});

test('3b: a purchase whose outcome is unknown is never offered a new Start on the hooked page or by /intent/start', async (t) => {
  // Hooked page side: outcomeUnknown suppresses Start button and never calls startIntent.run.
  for (const status of ['agreement_pending', 'awaiting_approval']) {
    let startRuns = 0;
    const h = portalHarness(
      {
        status,
        canDecline: false,
        evidence: {
          outcomeUnknown: true,
          next: 'The time to approve this purchase is over. It is not known whether your wallet signed or sent something for it.',
          protocol: { stage: 'identity' },
        },
      },
      async () => ({ ok: true, data: {} }),
      { page: 'hooked', pageSdk: true },
    );
    h.context.spy = { covers: () => true, run: async () => { startRuns += 1; return {}; } };
    vm.runInContext('startIntent = spy', h.context);
    await h.start();
    const flow = h.document.getElementById('flow');
    assert.equal(flow.querySelector('button[id="dacs-sign-agreement"]'), null, `${status}: Start button not offered`);
    assert.equal(flow.querySelector('button[id="dacs-decline"]'), null, `${status}: Decline button not offered`);
    assert.match(flow.text, /time to approve this purchase is over/i, `${status}: unknown-outcome warning shown`);
    assert.equal(startRuns, 0, `${status}: startIntent.run never called`);
    assert.equal(h.wallet.length, 0, `${status}: zero wallet calls`);
    h.destroy?.();
  }

  // Server side: elapsed agreement_pending with walletAnchorClaimed (outcomeUnknown), elapsed awaiting_approval (outcomeUnknown),
  // and payment_uncertain all refuse POST /intent/start with 409 intent_refused and zero begin calls or Start records.
  for (const [label, patch] of [
    ['elapsed agreement_pending with walletAnchorClaimed', { status: 'agreement_pending', expires_at: new Date(now - 60_000).toISOString(), protocol: { walletAnchorClaimed: true } }],
    ['elapsed awaiting_approval (outcomeUnknown)', { status: 'awaiting_approval', expires_at: new Date(now - 60_000).toISOString() }],
    ['payment_uncertain', { status: 'payment_uncertain' }],
  ]) {
    const w = await makeLiveRestartWorld(t);
    w.write(patch);
    const res = await w.postStart();
    assert.deepEqual([res.status, res.body.error], [409, 'intent_refused'], label);
    assert.equal(w.beginCalls, 0, `${label}: zero begin calls`);
    assert.equal(w.starts.current(w.id), null, `${label}: zero Start records issued`);
  }
});

test('3c: a Start page left open over a server restart signs nothing a second time', async (t) => {
  // Part A: Start pauses at step 2 dialog after step 1 signed, server restarts while page stays open,
  // step 2 checks the saved Start before asking for the delegation signature.
  // The page then reads the purchase, says that the plugin was restarted and has no Start button left,
  // and a click of the button from before it refuses 409 intent_refused with zero new dialogs or signatures.
  {
    const w = await makeLiveRestartWorld(t);
    const step2Reached = later(), releaseStep2 = later();
    const page = await loadPage(w, {
      dialog: async (_req, n) => {
        if (n === 1) return true;
        if (n === 2) { step2Reached.resolve(); await releaseStep2.promise; return true; }
        throw new Error(`unexpected dialog #${n}`);
      },
    });
    const { b } = page, btn = page.start();
    const firstClick = btn.fire('click');
    const reached = await Promise.race([
      step2Reached.promise.then(() => true),
      firstClick.then(() => false),
    ]);
    assert.equal(reached, true, `step 2 dialog never opened: ${page.log()}`);
    assert.equal(b.signed.length, 1, 'step 1 proof signed once before restart');

    await w.restart();
    releaseStep2.resolve();
    await firstClick;
    await flush();

    // Only the proof from before the restart is signed.
    const afterFirst = b.signed.length;
    assert.equal(afterFirst, 1, 'only the begin proof before the saved Start check');
    assert.equal(b.signed.filter((s) => s.purpose === 'identity-presentation').length, 0);
    assert.equal(b.signed.filter((s) => s.purpose === 'agreement').length, 0);
    assert.match(page.log(), /saved step, purchase or wallet link changed or expired/i);
    assert.doesNotMatch(page.log(), /restarted during this purchase/i);
    assert.match(page.text(), /restarted during this purchase, so it cannot be started again here, and nothing was paid/i);
    assert.equal(page.start(), null, 'the page that read the purchase again has no Start button');

    // Click the Start button from before the restart: server refuses before any dialog or signature.
    await btn.fire('click');
    await flush();
    assert.equal(b.dialogs.length, 2, 'no new dialog opened after restart');
    assert.equal(b.signed.length, afterFirst, 'nothing signed a second time on open page after restart');
    assert.match(page.log(), /restarted during this purchase/i);
    page.close();
  }

  // Part B: Open page completes a full Start (4 signatures, delivery issued), server restarts while page stays open,
  // clicking Start again on that open page refuses 409 intent_refused with zero new dialogs or signatures.
  {
    const w = await makeLiveRestartWorld(t);
    const b = attachBrowserToLiveWorld(w, {
      // The short intent/sign answer has no page evidence. Leave CREATE issued and read the saved view.
      stage5: async ({ view }) => {
        const { status, body } = await postRoute(w, 'view');
        assert.equal(status, 200);
        assert.deepEqual(body.delivery, view.delivery);
        assert.equal(body.agreementSignatureSaved, true);
        return body;
      },
    });
    const h = mountOpenStartPage(w, b);
    await h.start();

    const btn = () => h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]');
    await btn().fire('click');
    await flush();
    assert.equal(b.signed.length, 4, 'initial Start completed all 4 signatures');
    assert.equal(b.dialogs.length, 2);

    await w.restart();
    await btn().fire('click');
    await flush();
    assert.equal(b.dialogs.length, 2, 'no new dialog on open page after restart');
    assert.equal(b.signed.length, 4, 'nothing signed a second time after restart');
    assert.match(h.document.getElementById('log').text, /restarted during this purchase/i);
    h.destroy?.();
  }
});

test('3d: a page loaded after a server restart shows a signed purchase whose request nobody fetched, and starts, asks and signs nothing by itself', async (t) => {
  const w = await makeLiveRestartWorld(t), first = await loadPage(w);
  await first.click('dacs-sign-agreement');
  assert.equal(first.b.signed.length, 4, first.log());
  first.close();
  const row = w.row(), delivery = w.delivery, calls = [w.beginCalls, w.submitCalls];
  assert.deepEqual([typeof row.state.protocol.signatures.agreement, delivery.state], ['string', 'issued'], 'as saved');

  await w.restart();
  const { status, body: view } = await postRoute(w, 'view');
  assert.deepEqual([status, view.status, view.delivery, view.expiresAt], [200, 'agreement_pending', { id: delivery.id, state: 'issued' }, row.expiresAt], 'the saved delivery and deadline');
  const b = attachBrowserToLiveWorld(w), h = mountOpenStartPage(w, b, view);
  let starts = 0;
  b.run = async () => { starts += 1; return view; };
  await h.start();
  await flush();
  assert.ok(h.document.getElementById('flow').text.includes('agreement-signing'), 'the page shows the saved step');
  assert.deepEqual(h.requests.map(({ path }) => routeOf(w, path)), ['view'], 'the page only reads the purchase');
  assert.deepEqual([starts, b.dialogs.length, b.signed.length, h.wallet.length], [0, 0, 0, 0], 'no Start, dialog, signature or wallet request');
  assert.deepEqual([w.starts.current(w.id), w.beginCalls, w.submitCalls], [null, ...calls], 'no Start record and no client step');
  assert.deepEqual([w.row(), w.delivery], [row, delivery], 'nothing is saved');
  h.destroy?.();
});

test('4: follow one Start from the first page through all six routes to the signed Agreement and to a decline', async (t) => {
  // Path A: first page -> full 6-route Start -> signed Agreement (unfetched delivery) -> decline on Agreement page ends purchase and frees wallet.
  {
    const w = await makeLiveRestartWorld(t);
    const b = attachBrowserToLiveWorld(w);
    const firstPage = await postRoute(w, 'view');
    assert.deepEqual([firstPage.status, firstPage.body.status, firstPage.body.canDecline], [200, 'agreement_pending', true]);

    const h = mountOpenStartPage(w, b);
    await h.start();
    const btn = h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]');
    assert.ok(btn, 'Start button mounted on first page');
    await btn.fire('click');
    await flush();

    assert.equal(b.dialogs.length, 2, 'two approval dialogs across full Start');
    assert.deepEqual(b.signed.map((s) => s.purpose), ['delegation', 'delegation', 'identity-presentation', 'agreement']);
    assert.ok(w.row().state.protocol.signatures?.agreement, 'Agreement signature saved');
    assert.equal(w.delivery?.state, 'issued', 'CREATE delivery waits unfetched');

    // Declining as the Start page after the Agreement is signed refuses as already-started without ending the purchase.
    const startNo = await postRoute(w, 'decline', { page: 'start' });
    assert.deepEqual([startNo.status, startNo.body.status, startNo.body.ended.state], [200, 'agreement_pending', 'already-started']);
    assert.equal(w.row().status, 'agreement_pending');

    // Declining on the Agreement page before any wallet fetches the CREATE request ends the purchase and frees the wallet.
    const agreementNo = await postRoute(w, 'decline', { page: 'agreement' });
    assert.deepEqual([agreementNo.status, agreementNo.body.status, agreementNo.body.ended.state], [200, 'cancelled', 'ended']);
    assert.deepEqual(agreementNo.body.walletRelease, { state: 'free', purchaseId: w.id });
    assert.equal(agreementNo.body.canDecline, undefined);

    const afterView = await postRoute(w, 'view');
    assert.deepEqual([afterView.status, afterView.body.status, afterView.body.canDecline], [200, 'cancelled', undefined]);
    const lateStart = await w.postStart();
    assert.deepEqual([lateStart.status, lateStart.body.error], [409, 'intent_refused']);
    h.destroy?.();
  }

  // Path B: first page -> /intent/start (begin saved, nothing signed) -> decline on Start page ends purchase and blocks later Start steps.
  {
    const w = await makeLiveRestartWorld(t);
    const firstPage = await postRoute(w, 'view');
    assert.deepEqual([firstPage.status, firstPage.body.status, firstPage.body.canDecline], [200, 'agreement_pending', true]);
    const started = await w.postStart();
    assert.equal(started.status, 200);
    const intentId = started.body.start.intent.id;

    const declined = await postRoute(w, 'decline', { page: 'start' });
    assert.deepEqual([declined.status, declined.body.status, declined.body.ended.state], [200, 'cancelled', 'ended']);
    assert.equal(declined.body.walletRelease, undefined);

    const lateBegin = await postRoute(w, 'intent/begin', { intent: intentId, buyerProofSignature: 'ab'.repeat(64) });
    assert.deepEqual([lateBegin.status, lateBegin.body.error], [409, 'intent_refused']);
    const lateStart = await w.postStart();
    assert.deepEqual([lateStart.status, lateStart.body.error], [409, 'intent_refused']);
  }

  // Path C: once a wallet fetched the CREATE request after full Start, decline on Agreement page ends nothing.
  {
    const w = await makeLiveRestartWorld(t);
    const b = attachBrowserToLiveWorld(w);
    const h = mountOpenStartPage(w, b);
    await h.start();
    await h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]').fire('click');
    await flush();
    assert.equal(w.delivery?.state, 'issued');
    w.delivery = { ...w.delivery, state: 'claimed' };

    const lateNo = await postRoute(w, 'decline', { page: 'agreement' });
    assert.deepEqual([lateNo.status, lateNo.body.status, lateNo.body.ended.state], [200, 'agreement_pending', 'already-started']);
    assert.equal(lateNo.body.walletRelease, undefined);
    h.destroy?.();
  }
});

const NOT_KEPT = 'Your wallet already signed this step once, but the server did not have the signature when this start began. The wallet does not sign or send it again, so this start cannot go on. Nothing was paid. End this purchase and prepare a new one.';
const SENT_TWICE = 'Your wallet may have sent its signature for this step twice, but the server did not have it when this start began. The wallet does not sign or send it again, so this start cannot go on. Nothing was paid. End this purchase and prepare a new one.';
const WAY_OUT = 'Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. End this purchase and prepare a new one.';
// A kept signature that a Start sent: it may go out in a later Start, or this was its second and last send.
const KEPT_OUT = 'Your wallet sent the signature it already had, and it does not sign or send it again in this start. Nothing was paid. End this purchase and prepare a new one.';
const LAST_OUT = 'Your wallet sent the signature it already had once more, and no further start in this browser signs or sends it. Nothing was paid. End this purchase and prepare a new one.';
const RETRY_OR_UNSIGNED = /\b(?:try|start) again\b|nothing was (?:signed|offered|sent)/i;
const ENDED = /This purchase has ended\./;
// Each signed step: the client step that takes its signature, and how many signatures the wallet has made by then.
const SIGNED_STEPS = [['begin', 'agreementBeginAccept', 1], ['delegation', 'agreementDelegation', 2], ['identity', 'agreementIdentityAccept', 3], ['agreement', 'agreementSubmit', 4]];

for (const [step, action, signatures] of SIGNED_STEPS) {
  test(`5: a signed ${step} step the server refused before saving it says so, and the page ends the purchase, also after a reload`, async (t) => {
    const w = await makeLiveRestartWorld(t), history = new Map();
    w.before[action] = () => { throw new OperationError('write-fee-cap', 'over the limit'); };
    const first = await loadPage(w, { history });
    await first.click('dacs-sign-agreement');
    assert.equal(first.b.signed.length, signatures, 'the step was signed');
    assert.ok(first.log().includes(`The server refused this step (write-fee-cap): The fees, gas and storage of this purchase would pass its limit, or could not be read. ${WAY_OUT}`), first.log());
    assert.doesNotMatch(first.log(), RETRY_OR_UNSIGNED);
    assert.equal(first.end()?.disabled, false, 'the page offers to end the purchase');

    // The server saved nothing of the step, so the next Start asks for it again. The lane has no room for another send and its outcome.
    delete w.before[action];
    for (const { records } of history.values()) while (records.length < 63) records.push({ ...records.at(-1), seq: records.length + 1 });
    await first.click('dacs-sign-agreement');
    assert.ok(first.log().includes(NOT_KEPT), first.log());
    first.close();

    const second = await loadPage(w, { history });
    await second.click('dacs-sign-agreement');
    assert.ok(second.log().includes(NOT_KEPT), second.log());
    assert.doesNotMatch(second.log(), /outcome unknown/i);
    assert.deepEqual([first.b.signed.length, second.b.signed.length], [signatures, 0], 'nothing is signed a second time');
    assert.equal(second.end()?.disabled, false, 'the reloaded page offers it too');

    // A decline that fails or is refused changes nothing and never says that the purchase ended.
    for (const [failure, shown] of [[new Error('TEST broken'), /internal error$/], [new OperationError('purchases_held', 'purchases are held'), /purchases are held$/]]) {
      w.endRefusal = failure;
      await second.click('dacs-decline');
      assert.match(second.log(), shown, 'the page shows that the decline failed');
      assert.equal(w.row().status, 'agreement_pending');
      assert.doesNotMatch(second.text() + second.log(), ENDED);
      assert.ok(second.end(), 'the page still offers it');
    }
    w.endRefusal = null;
    await second.click('dacs-decline');
    assert.equal(w.row().status, 'cancelled');
    assert.match(second.text(), ENDED);
    assert.equal(second.start(), null, 'an ended purchase offers no Start');
    second.close();
  });
}

test('6: a Reject at step 2 after a signed step 1 ends the purchase over the mounted routes, and a refused end never says that it ended', async (t) => {
  for (const refusal of [null, new OperationError('purchases_held', 'purchases are held')]) {
    const w = await makeLiveRestartWorld(t);
    w.endRefusal = refusal;
    const page = await loadPage(w, { dialog: (_request, n) => (n === 1 ? true : 'rejected') });
    await page.click('dacs-sign-agreement');
    assert.deepEqual([page.b.dialogs.length, page.b.signed.length], [2, 1], 'step 1 was signed and step 2 rejected');
    assert.ok(w.row().state.protocol.sessionBegin.claim, 'the server kept step 1');
    if (refusal) {
      assert.equal(w.row().status, 'agreement_pending');
      assert.doesNotMatch(page.text() + page.log(), ENDED);
      assert.match(page.log(), /This purchase may still be open: purchases are held/);
    } else {
      assert.equal(w.row().status, 'cancelled');
      assert.match(page.text(), /No transaction was signed and nothing was paid\. This purchase has ended\./);
      assert.equal(page.start(), null);
    }
    page.close();
  }
});

test('5: stop file followed to its end at sign, once before and once after the wallet signed', async (t) => {
  const postRoute = async (w, action, body = {}) => {
    const res = await fetch(`${w.origin}/portal/api/purchase/${w.id}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: w.token, ...body }),
    });
    return { status: res.status, body: await res.json() };
  };

  // Case A: stop file appears at sign BEFORE the wallet signs -> nothing signed or sent, after stop lifted buyer can go on or end.
  for (const follow of ['go-on', 'end']) {
    const w = await makeLiveRestartWorld(t, { withStopGuard: true });
    let stopBeforeSign = true;
    const b = attachBrowserToLiveWorld(w, { stopBeforeAgreementSign: true });
    const wrappedRun = () => runStart({
      id: w.id, token: w.token, address: w.wallet, gate: b.gate,
      api: async () => { throw new Error('unexpected passive api call'); },
      origin: w.origin, sdk: true,
      boundedJson: async (url, opts) => {
        if (stopBeforeSign && url.endsWith('/intent/context')) {
          const reply = await boundedJson(`${w.origin}${url}`, opts);
          w.installKill();
          return reply;
        }
        return boundedJson(`${w.origin}${url}`, opts);
      },
      sellerTextLine, stage5: async ({ view }) => view,
      log: (text, cls) => b.logs.push({ text, cls }),
      now: () => w.clock.at, wait: async () => {},
    });
    await assert.rejects(wrappedRun(), (err) => err?.code === 'writes_stopped' || /writes_stopped/i.test(err?.message ?? ''));
    assert.equal(b.signed.filter((s) => s.purpose === 'agreement').length, 0, `${follow}: wallet did not sign Agreement while stopped`);
    // A direct /intent/sign request while still stopped refuses writes_stopped and records the pause.
    const stoppedSign = await postRoute(w, 'intent/sign', { intent: w.starts.current(w.id).id, agreementSignature: 'ab'.repeat(64) });
    assert.deepEqual([stoppedSign.status, stoppedSign.body.error], [409, 'writes_stopped']);
    assert.equal(w.submitCalls, 0, `${follow}: nothing sent while stopped before sign`);
    assert.equal(w.row().state.protocol.signatures, undefined);
    assert.equal(w.suspendRows().length, 1, `${follow}: pause row saved`);
    const viewStopped = await postRoute(w, 'view');
    assert.deepEqual([viewStopped.status, viewStopped.body.status, viewStopped.body.writesSuspended], [200, 'agreement_pending', true]);

    // Lift stop: automatic start stays refused until explicit buyer action.
    w.removeKill();
    stopBeforeSign = false;
    assert.deepEqual([(await w.postStart()).status, (await w.postStart()).body.error], [409, 'writes_suspended']);

    if (follow === 'go-on') {
      const finished = await b.run();
      assert.equal(finished.id, w.id);
      assert.equal(b.signed.filter((s) => s.purpose === 'agreement').length, 1, 'Agreement signed once after stop lifted');
      assert.equal(w.submitCalls, 1, 'agreementSubmit called once after stop lifted');
      assert.equal(w.delivery?.state, 'issued');
      assert.equal(w.suspendRows().length, 0, 'pause row cleared after continuing');
    } else {
      const ended = await postRoute(w, 'decline', { page: 'agreement' });
      assert.deepEqual([ended.status, ended.body.status, ended.body.ended.state], [200, 'cancelled', 'ended']);
      assert.equal(w.submitCalls, 0, 'nothing sent when ended');
      assert.equal(w.suspendRows().length, 0, 'pause row cleared after ending');
    }
  }

  // Case B: stop file appears at sign AFTER the wallet signed and agreementSubmit saved the signed Agreement.
  for (const follow of ['go-on', 'end']) {
    const w = await makeLiveRestartWorld(t, { withStopGuard: true });
    const b = attachBrowserToLiveWorld(w);
    let injectAtEnd = true;
    w.onStep = async (point) => {
      if (point === 'agreementSubmit:end' && injectAtEnd) { injectAtEnd = false; w.installKill(); }
    };
    await assert.rejects(b.run(), (err) => err?.code === 'writes_stopped');
    assert.equal(b.signed.filter((s) => s.purpose === 'agreement').length, 1, `${follow}: wallet signed Agreement once`);
    assert.equal(w.submitCalls, 1, `${follow}: agreementSubmit ran once`);
    assert.ok(w.row().state.protocol.signatures?.agreement, `${follow}: signed Agreement persisted`);
    assert.equal(w.suspendRows().length, 1, `${follow}: pause row saved on late stop`);

    // Signed Agreement is never shown as "nothing happened" / "nothing was signed".
    const viewStopped = await postRoute(w, 'view');
    assert.deepEqual([viewStopped.status, viewStopped.body.status, viewStopped.body.writesSuspended], [200, 'agreement_pending', true]);
    assert.ok(viewStopped.body.evidence.protocol.signatures?.agreement, `${follow}: view shows signed Agreement`);

    w.removeKill();
    const startDecline = await postRoute(w, 'decline', { page: 'start' });
    assert.deepEqual([startDecline.status, startDecline.body.status, startDecline.body.ended.state], [200, 'agreement_pending', 'already-started']);
    assert.doesNotMatch(startDecline.body.ended.text, /nothing was signed/i, `${follow}: start decline never claims nothing was signed`);
    assert.equal(w.suspendRows().length, 1, `${follow}: refused start decline keeps pause row`);

    if (follow === 'go-on') {
      const finished = await b.run();
      assert.equal(finished.id, w.id);
      assert.equal(b.signed.filter((s) => s.purpose === 'agreement').length, 1, 'wallet never signs Agreement a second time');
      assert.equal(w.delivery?.state, 'issued');
      assert.equal(w.suspendRows().length, 0, 'pause row cleared after continuing');
    } else {
      const ended = await postRoute(w, 'decline', { page: 'agreement' });
      assert.deepEqual([ended.status, ended.body.status, ended.body.ended.state], [200, 'cancelled', 'ended']);
      assert.doesNotMatch(ended.body.ended.text, /nothing was signed/i, 'signed Agreement decline never claims nothing was signed');
      assert.match(ended.body.ended.text, /no transaction was signed/i);
      assert.deepEqual(ended.body.walletRelease, { state: 'free', purchaseId: w.id });
      assert.equal(w.suspendRows().length, 0, 'pause row cleared after ending');
    }
  }
});

test('6: a purchase paused mid-staged-step by an older version either goes on after buyer click or the page explains in a plain sentence why it cannot', async (t) => {
  // Case A: paused in the middle of a staged step before restart -> buyer click on hooked page goes on and completes.
  {
    const w = await makeLiveRestartWorld(t, { withStopGuard: true });
    const b = attachBrowserToLiveWorld(w);
    const first = await w.postStart();
    assert.equal(first.status, 200);
    w.installKill();
    const paused = await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/begin`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: w.token, intent: first.body.start.intent.id }),
    });
    assert.equal(paused.status, 409);
    assert.equal(w.suspendRows().length, 1);
    w.removeKill();

    const h = mountOpenStartPage(w, b);
    await h.start();
    await h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]').fire('click');
    await flush();
    assert.equal(w.delivery?.state, 'issued', 'in-process paused purchase completes after buyer click');
    assert.equal(w.suspendRows().length, 0, 'pause cleared after buyer click completed');
    h.destroy?.();
  }

  // Case B: paused in the middle of a staged step by an older version (persisted stop_suspensions row + saved sessionBegin across restart) ->
  // hooked page shows a plain sentence explaining why it cannot be started again here, and signs nothing.
  {
    const w = await makeLiveRestartWorld(t, { withStopGuard: true });
    const b = attachBrowserToLiveWorld(w);
    const first = await w.postStart();
    assert.equal(first.status, 200);
    w.installKill();
    await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/begin`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: w.token, intent: first.body.start.intent.id }),
    });
    w.removeKill();
    assert.equal(w.suspendRows().length, 1);

    await w.restart();
    assert.equal(w.suspendRows().length, 1, 'pause row persists across version restart');
    const h = mountOpenStartPage(w, b);
    await h.start();
    await h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]').fire('click');
    await flush();

    assert.equal(b.dialogs.length, 0, 'no approval dialog opened');
    assert.equal(b.signed.length, 0, 'nothing signed');
    assert.match(h.document.getElementById('log').text, /The plugin restarted during this purchase, so it cannot be started again here\./);
    assert.equal(w.suspendRows().length, 1, 'refused Start leaves pause row intact');
    h.destroy?.();
  }

  // Case C: paused after Agreement CREATE was already claimed across restart -> buyer click goes on into create-recovery.
  {
    const w = await makeLiveRestartWorld(t, { withStopGuard: true });
    const b = attachBrowserToLiveWorld(w);
    await b.run();
    w.delivery = { ...w.delivery, state: 'claimed' };
    w.installKill();
    await w.postStart();
    w.removeKill();
    assert.equal(w.suspendRows().length, 1);

    await w.restart();
    const res = await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: w.token, address: w.wallet, buyerClick: true }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.start.resume.kind, 'create-recovery');
    assert.equal(w.suspendRows().length, 0, 'pause cleared once create-recovery Start was accepted');
  }
});

test('7: after a stop inside a client step the Start page names the button that lifts the client\'s own suspension, and the purchase then goes on to the signed Agreement', async (t) => {
  const w = await makeLiveRestartWorld(t, { withStopGuard: true }), b = attachBrowserToLiveWorld(w);
  // The client saves its suspension before it refuses, and the stop file is gone before the route looks again.
  w.onStep = async (point) => {
    if (point !== 'agreementBeginAccept:entry') return;
    w.onStep = null;
    w.installKill();
    w.write({ protocol: { sellerSuspension: { id: '5d1f0f5e-0000-4000-8000-000000000001', cause: 'writes_stopped', path: '/dacs/v1/sessions/begin', at: new Date(w.clock.at).toISOString() } } });
    throw new OperationError('writes_stopped', 'host stop refused: writes_stopped');
  };
  await assert.rejects(b.run(), { code: 'writes_stopped' });
  w.removeKill();
  assert.equal(w.suspendRows().length, 1);
  const signed = b.signed.length, calls = w.beginCalls;

  const h = mountOpenStartPage(w, b);
  await h.start();
  await h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]').fire('click');
  await flush();
  assert.match(h.document.getElementById('log').text, /Load this page again, use “Re-check DACS steps”/);
  assert.equal(h.document.getElementById('flow').querySelector('button[id="dacs-recheck"]').text, 'Re-check DACS steps');
  assert.deepEqual([b.signed.length, w.beginCalls, w.suspendRows().length], [signed, calls, 1], 'nothing is signed or sent, and the pause stays');
  h.destroy?.();

  const post = async (action, body = {}) => (await fetch(`${w.origin}/portal/api/purchase/${w.id}/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: w.token, ...body }) })).json();
  const { sellerSuspension } = await post('view');
  assert.equal((await post('protocol/recheck', { resume: true, resumeSuspensionId: sellerSuspension.id })).sellerSuspension, null);
  await b.run();
  assert.deepEqual([w.delivery?.state, w.suspendRows().length], ['issued', 0]);
  assert.equal(b.signed.filter((s) => s.purpose === 'agreement').length, 1);
});

// The four signed messages of a Start: its route, the member that carries the signature, the client step and the wallet's purpose.
const KEPT_STEPS = [['begin', 'begin', 'buyerProofSignature', 'agreementBeginAccept', 'delegation'], ['delegation', 'delegation', 'delegationSignature', 'agreementDelegation', 'delegation'],
  ['identity', 'presentation', 'signature', 'agreementIdentityAccept', 'identity-presentation'], ['agreement', 'sign', 'agreementSignature', 'agreementSubmit', 'agreement']]
  .map(([step, route, field, action, purpose], index) => ({ step, route, field, action, purpose, index }));
const FIRST_SEND = ['signed', 'dispatch-started', 'dispatch-unknown'], SENT_AGAIN = [...FIRST_SEND, 'dispatch-started', 'dispatch-acknowledged'];
const lost = () => { throw new TypeError('TEST lost'); };
async function until(done, what) {
  // The purchase's clock stands still here, so the limit is on real time.
  for (const started = performance.now(); !done(); await new Promise(setImmediate)) assert.ok(performance.now() - started < 10_000, `${what} never came`);
}

/**
 * One buyer's real wallet over the mounted routes. Its key, records and locks outlive the pages that `page` opens on them; `restart` ends
 * every open page. `signed` holds each message the key signed, and `afterSign` runs after each. A page's `net(route, send)` carries its requests.
 */
async function keptWorld(t, options = {}) {
  const origin = 'https://portal.example', before = globalThis.location, profile = transport(origin);
  globalThis.window ??= globalThis;
  globalThis.document ??= { baseURI: `${origin}/portal/assets/embedded-wallet/`, currentScript: null };
  globalThis.location = new URL(`${origin}/`);
  const { Demos, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');
  const k = { signed: [], sent: [], idb: createFakeIndexedDb(), locks: createFakeLocks(), clock: createFakeClock(), afterSign: null };
  const send = globalThis.fetch, sessions = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/portal/api/stop-state') return Response.json({ stopped: existsSync(k.w.killPath) });
    return String(url) === profile.authorityUrl ? Response.json(authority()) : send(url, init);
  });
  class Observed extends Demos {
    async signMessage(message, ...rest) {
      const answer = await super.signMessage(message, ...rest);
      k.signed.push(message);
      k.afterSign?.();
      return answer;
    }
  }
  const open = (approve) => {
    const session = createSdkWalletSession({ DemosCtor: Observed, validateMnemonic, approve, transactionTransport: profile, indexedDB: k.idb, locks: k.locks, clock: k.clock });
    sessions.push(session);
    return session;
  };
  t.after(() => { for (const session of sessions) session.lock(); globalThis.location = before; });
  const first = open(() => false), { address } = await first.create(), phrase = first.exportMnemonicForUser();
  first.lock();
  k.w = await makeLiveRestartWorld(t, { ...options, buyerAddress: address });
  k.restart = () => { k.idb = k.idb.restart(); k.locks = createFakeLocks(); };
  k.page = async ({ dialog = () => true, net = (_route, go) => go() } = {}) => {
    const { w } = k, b = { dialogs: [], posts: [], net };
    b.gate = createIntentGate({ approve: async (request) => { b.dialogs.push(request); return dialog(b.dialogs.length); }, checkDelegation: checkSellerSessionDelegation, sameWireProfile,
      tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => w.clock.at, claimSignature: createSignatureJournal({ indexedDB: k.idb }) });
    b.session = open(b.gate.approve);
    assert.equal((await b.session.importMnemonic(phrase)).address, address);
    b.gate.attach(b.session);
    const fetchImpl = (url, init) => {
      const post = { route: String(url).split('/').at(-1), body: JSON.parse(init.body) };
      b.posts.push(post);
      return b.net(post.route, () => fetch(url, { ...init, signal: undefined }));
    };
    b.run = () => runStart({ id: w.id, token: w.token, address, gate: b.gate, api: async () => { throw new Error('unexpected passive api call'); }, origin, sdk: true,
      boundedJson: (url, init) => boundedJson(`${w.origin}${url}`, { ...init, fetchImpl }), sellerTextLine, stage5: async ({ view }) => view, now: () => w.clock.at, wait: async () => {} });
    b.sent = ({ route, field }) => b.posts.filter((post) => post.route === route && post.body[field] !== undefined).map(({ body }) => body[field]);
    return b;
  };
  k.lane = ({ index, purpose }) => JSON.stringify(['msg', k.w.id, purpose, sha256Hex(k.signed[index])]);
  k.kinds = (at) => k.idb.committedRecords(k.lane(at)).map(({ kind }) => kind);
  /** Adds sends that were held back until the lane holds `count` records. */
  k.fill = async (at, count) => {
    const store = createDurableRecordStore({ indexedDB: k.idb, locks: k.locks }), lane = k.lane(at), rows = k.idb.committedRecords(lane), { operationId, pinVersion, approvalRevision } = rows[0];
    for (let revision = rows.length; revision < count; revision++) await store.append(lane, revision, { operationId, lane, pinVersion, approvalRevision, passId: 'TEST', kind: 'signed-held', stage: 'dispatch' });
  };
  /** The purchase reached its signed Agreement with one signature for each message and one question to the seller for each step. */
  k.finished = (view) => {
    assert.equal(view.id, k.w.id);
    assert.deepEqual([k.signed.length, new Set(k.signed).size, k.w.delivery?.state], [4, 4, 'issued']);
    assert.deepEqual(k.w.asked, KEPT_STEPS.map(({ step }) => step));
  };
  return k;
}

for (const at of KEPT_STEPS) {
  const { step, route, action, index } = at;
  const refuseOnce = (w) => { w.before[action] = () => { delete w.before[action]; throw new OperationError('write-fee-cap', 'over the limit'); }; };

  for (const [name, stop] of [['refused', (k) => refuseOnce(k.w)], ['lost', (k, page) => { page.net = (path, go) => (path === route ? lost() : go()); }]]) {
    for (const reload of [false, true]) {
      test(`kept ${step} signature: ${name} before the save, the next Start${reload ? ' after a reload' : ''} sends the same one and the purchase goes on`, async (t) => {
        const k = await keptWorld(t), first = await k.page();
        stop(k, first);
        await assert.rejects(first.run());
        assert.deepEqual([k.signed.length, k.kinds(at), k.w.asked.includes(step)], [index + 1, FIRST_SEND, false]);
        if (reload) k.restart();
        const next = await k.page();
        k.finished(await next.run());
        assert.deepEqual([next.sent(at), first.sent(at).length, k.kinds(at)], [first.sent(at), 1, SENT_AGAIN]);
      });
    }
  }

  test(`kept ${step} signature: saved with the answer lost, the next Start asks for none and the wallet sends none`, async (t) => {
    const k = await keptWorld(t), first = await k.page({ net: async (path, go) => { const answer = await go(); return path === route ? lost() : answer; } });
    await assert.rejects(first.run(), { outcomeUnknown: true });
    const next = await k.page();
    k.finished(await next.run());
    assert.deepEqual([first.sent(at).length, next.sent(at), k.kinds(at)], [1, [], FIRST_SEND]);
  });

  test(`kept ${step} signature: a page that ends between signing and the answer leaves one signature, which the next page sends`, async (t) => {
    for (const [kind, kinds] of [['signed', ['signed']], ['dispatch-started', ['signed', 'dispatch-started']]]) {
      const k = await keptWorld(t), first = await k.page();
      k.idb.cutAt(([record]) => record?.kind === kind && k.signed.length === index + 1, 'after');
      first.run().catch(() => {});
      await until(() => k.idb.dead, kind);
      k.restart();
      assert.deepEqual([k.kinds(at), first.sent(at)], [kinds, []]);
      const next = await k.page();
      k.finished(await next.run());
      assert.deepEqual([next.sent(at).length, k.kinds(at)], [1, [...kinds, 'dispatch-started', 'dispatch-acknowledged']]);
      t.mock.restoreAll();
    }
  });

  test(`kept ${step} signature: nothing is sent while the stop file is there, and the same one goes out once it is gone`, async (t) => {
    const k = await keptWorld(t, { withStopGuard: true }), first = await k.page();
    k.afterSign = () => { if (k.signed.length === index + 1) k.w.installKill(); };
    await assert.rejects(first.run());
    await assert.rejects(first.run(), { code: 'writes_stopped' });
    assert.deepEqual([k.signed.length, first.sent(at), k.w.asked.includes(step)], [index + 1, [], false]);
    k.w.removeKill();
    const next = await k.page();
    k.finished(await next.run());
    assert.equal(next.sent(at).length, 1);
  });

  test(`kept ${step} signature: a second tab waits for the first tab's send, then sends the same signature once`, async (t) => {
    const k = await keptWorld(t), open = later(), first = await k.page({ net: async (path, go) => { if (path === route) await open.promise; return go(); } }), second = await k.page();
    const older = assert.rejects(first.run());
    await until(() => first.sent(at).length === 1, 'the first send');
    const newer = second.run();
    await until(() => second.dialogs.length === 1, 'the second tab\'s approval');
    for (let turn = 0; turn < 50; turn++) await flush();
    assert.deepEqual(second.sent(at), [], 'the wallet sends one at a time');
    open.resolve();
    await older;
    k.finished(await newer);
    assert.deepEqual([second.sent(at), k.kinds(at)], [first.sent(at), SENT_AGAIN]);
  });

  test(`kept ${step} signature: a first request that lands after the second one changes nothing`, async (t) => {
    let land;
    const k = await keptWorld(t), first = await k.page({ net: (path, go) => { if (path !== route) return go(); land = go; return lost(); } });
    await assert.rejects(first.run(), { outcomeUnknown: true });
    k.finished(await (await k.page()).run());
    const row = JSON.stringify(k.w.row()), answer = await land();
    assert.deepEqual([answer.status, (await answer.json()).error, JSON.stringify(k.w.row())], [409, 'intent_refused', row]);
    assert.deepEqual([k.w.asked.length, k.signed.length], [4, 4]);
  });
}

const STEP_RUNNING = 'An earlier step of this purchase is still being finished. This request signed and sent nothing. Try again shortly.';

/**
 * Resolves the check of a Start while the older request of `at`, sent by the page `first`, runs: `heldBack(tab)` clicks Start in `tab` and
 * checks that this asks the wallet for nothing and changes nothing.
 */
function refusedMeanwhile({ w, signed, kinds }, at, first) {
  const facts = () => [first.sent(at).length, signed.length, kinds(at), w.starts.current(w.id), JSON.stringify(w.row()), w.asked.includes(at.step)], before = facts();
  assert.deepEqual(before.slice(0, 3), [1, at.index + 1, FIRST_SEND]);
  return async function heldBack(tab) {
    const seen = [tab.dialogs.length, tab.posts.length];
    await assert.rejects(tab.run(), { code: 'intent_refused', status: 409, message: STEP_RUNNING });
    assert.deepEqual([tab.dialogs.length, tab.posts.slice(seen[1]).map(({ route }) => route), facts()], [seen[0], ['start'], before]);
  };
}

/**
 * The Start of one tab, `first`, sends its `at` signature, a begin or a delegation one, and the page gives up while that request is with the
 * client, which has not saved the signature. `older` resolves with the answer of that request. `end(act)` lets the client go on: it does `act`
 * and then its step, unless `act` throws.
 */
async function runningStep(t, at, options = {}) {
  const k = await keptWorld(t, { askWaitMs: 29_999, ...options }), { w } = k, inside = later(), go = later(), older = later();
  w.before[at.action] = async () => { delete w.before[at.action]; inside.resolve(); (await go.promise)?.(); };
  const first = await k.page({ net: (path, send) => { if (path !== at.route) return send(); send().then(older.resolve, older.resolve); return inside.promise.then(lost); } });
  await assert.rejects(first.run(), { outcomeUnknown: true });
  return { k, w, at, first, older: older.promise, end: go.resolve, heldBack: refusedMeanwhile(k, at, first) };
}

/**
 * A re-check of the purchase runs in one tab. The Start of a second tab, `first`, sends its Agreement signature, that `sign` request waits on the
 * server for the re-check, and the page gives up. `older` resolves with the answer of that request, `end` ends the re-check, and `limit`
 * ends the server's own limit of the wait.
 */
async function waitingSign(t, options = {}) {
  const askWaitMs = 29_999, k = await keptWorld(t, { askWaitMs, ...options }), { w } = k, at = KEPT_STEPS[3], begun = later(), recheck = later(), waits = later(), older = later();
  let limit;
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...given) => {
    if (ms !== askWaitMs) return timer(run, ms, ...given);
    limit = () => run(...given);
    waits.resolve();
    return undefined;
  });
  w.before.protocolRecheck = () => { begun.resolve(); return recheck.promise; };
  postRoute(w, 'protocol/recheck').catch(() => {});
  await begun.promise;
  const first = await k.page({ net: (path, go) => { if (path !== at.route) return go(); go().then(older.resolve, older.resolve); return waits.promise.then(lost); } });
  await assert.rejects(first.run(), { outcomeUnknown: true });
  return { k, w, at, first, older: older.promise, end: recheck.resolve, limit: () => limit(), heldBack: refusedMeanwhile(k, at, first) };
}

for (const [name, status, end] of [
  ['failed', 409, () => { throw new OperationError('write-fee-cap', 'over the limit'); }],
  ['threw', 500, () => { throw new Error('TEST broken'); }],
  ['ran out of its wait', 409, null],
  ['succeeded late', 200, () => {}],
]) {
  test(`kept agreement signature: a Start is refused before the wallet is asked while the older sign request runs, and the next one goes on once that request ${name}`, async (t) => {
    const s = await waitingSign(t), { k, w, at, first } = s, next = await k.page();
    for (const tab of [first, next]) await s.heldBack(tab);
    if (end) {
      const inside = later(), go = later();
      w.before[at.action] = async () => { delete w.before[at.action]; inside.resolve(); await go.promise; end(); };
      s.end();
      await inside.promise;
      await s.heldBack(next);
      go.resolve();
    } else s.limit();
    const answer = await s.older;
    assert.deepEqual([answer.status, (await answer.json()).error], [status, { failed: 'write-fee-cap', threw: 'server_error', 'ran out of its wait': 'purchase_busy' }[name]]);
    s.end();
    k.finished(await next.run());
    assert.deepEqual([next.sent(at), k.kinds(at)], status === 200 ? [[], FIRST_SEND] : [first.sent(at), SENT_AGAIN]);
  });
}

for (const at of KEPT_STEPS.slice(0, 2)) {
  for (const [name, status, error, end] of [
    ['saved its signature late', 200, undefined, () => {}],
    // The purchase has more time than this Start, and the seller gives its challenge after that.
    ['saved its signature after the end of its Start', 409, 'intent_refused', (w) => {
      w.write({ expires_at: new Date(w.clock.at + 3 * START_INTENT_TTL_MS).toISOString() });
      w.clock.at += START_INTENT_TTL_MS;
      w.fx.challenge.expiresAt += START_INTENT_TTL_MS;
    }],
    ['failed', 409, 'write-fee-cap', () => { throw new OperationError('write-fee-cap', 'over the limit'); }],
    ['threw', 500, 'server_error', () => { throw new Error('TEST broken'); }],
    ['ran out of its time', 409, 'seller_unavailable', () => { throw new OperationError('seller_unavailable', 'the seller did not answer in time'); }],
  ]) {
    test(`kept ${at.step} signature: a Start is refused before the wallet is asked while the older ${at.route} request runs, and the next one goes on once that request ${name}`, async (t) => {
      const s = await runningStep(t, at), { k, w, first } = s, next = await k.page();
      for (const tab of [first, next, next]) await s.heldBack(tab);
      s.end(() => end(w));
      const answer = await s.older, saved = name.startsWith('saved');
      assert.deepEqual([answer.status, (await answer.json()).error, w.asked.includes(at.step)], [status, error, saved]);
      k.finished(await next.run());
      assert.deepEqual([next.sent(at), k.kinds(at)], saved ? [[], FIRST_SEND] : [first.sent(at), SENT_AGAIN]);
    });
  }
}

const ENDED_TEXT = 'This purchase has ended. Open the saved purchase to see where it stands.';
// The three steps whose running request holds back a Start; a `presentation` request holds back none.
for (const at of KEPT_STEPS.filter(({ step }) => step !== 'identity')) {
  const olderRequest = (t, options) => (at.step === 'agreement' ? waitingSign(t, options) : runningStep(t, at, options));

  test(`kept ${at.step} signature: while the older ${at.route} request runs, a stop and a pause are told first, and the refused Start lifts no pause`, async (t) => {
    const s = await olderRequest(t, { withStopGuard: true }), { k, w, first } = s, page = await k.page();
    w.installKill();
    await assert.rejects(page.run(), { code: 'writes_stopped' });
    w.removeKill();
    assert.equal((await w.postStart()).body.error, 'writes_suspended', 'a Start without a click');
    w.write({ protocol: { sellerSuspension: { id: '5d1f0f5e-0000-4000-8000-000000000001', cause: 'writes_stopped', path: '/dacs/v1/sessions/begin', at: new Date(w.clock.at).toISOString() } } });
    await assert.rejects(page.run(), { code: 'seller_suspended' });
    w.write({ protocol: { sellerSuspension: undefined } });
    const pause = w.suspendRows();
    assert.equal(pause.length, 1);
    await s.heldBack(page);
    assert.deepEqual(w.suspendRows(), pause);
    s.end();
    assert.equal((await (await s.older).json()).error, 'writes_suspended');
    k.finished(await page.run());
    // The sign step meets the pause before the client is asked. The two others were with the client, which saved the signature.
    assert.deepEqual([w.suspendRows(), page.sent(at), k.kinds(at)], [[], ...(at.step === 'agreement' ? [first.sent(at), SENT_AGAIN] : [[], FIRST_SEND])]);
  });

  for (const [name, route] of [['decline', 'decline'], ['withdrawal', 'withdraw-approval']]) {
    test(`kept ${at.step} signature: a ${name} while the older ${at.route} request runs ends the purchase, and a Start says so`, async (t) => {
      const s = await olderRequest(t), { k, w, first } = s, page = await k.page();
      await s.heldBack(page);
      assert.equal((await postRoute(w, route, { page: 'start' })).status, 200);
      for (const tab of [page, first]) {
        const seen = [tab.dialogs.length, tab.posts.length];
        await assert.rejects(tab.run(), { code: 'intent_refused', message: ENDED_TEXT });
        assert.deepEqual([tab.dialogs.length, tab.posts.length, w.row().status], [seen[0], seen[1] + 1, 'cancelled']);
      }
      s.end();
      assert.deepEqual([(await s.older).status, w.row().status, w.delivery], [409, 'cancelled', null]);
      await assert.rejects(page.run(), { code: 'intent_refused', message: ENDED_TEXT });
      assert.deepEqual([first.sent(at).length, page.sent(at), k.signed.length, k.kinds(at)], [1, [], at.index + 1, FIRST_SEND]);
    });
  }

  test(`kept ${at.step} signature: the older ${at.route} request of one purchase holds back no Start of another one`, async (t) => {
    const s = await olderRequest(t), { k, w } = s, own = { id: w.id, token: w.token };
    Object.assign(w, w.addPurchase('another', 'another-job'));
    const other = await w.postStart();
    assert.deepEqual([other.status, other.body.start?.resume.kind], [200, 'begin']);
    Object.assign(w, own);
    await s.heldBack(await k.page());
    s.end();
    assert.equal((await s.older).status, 200);
  });
}

const SENT_TWICE_KINDS = [...FIRST_SEND, ...FIRST_SEND.slice(1)];

for (const at of KEPT_STEPS) {
  test(`kept ${at.step} signature: it goes out once more after a refusal, and then no Start sends it, also after a reload and in another tab`, async (t) => {
    const k = await keptWorld(t), page = await k.page(), signatures = at.index + 1;
    k.w.before[at.action] = () => { throw new OperationError('write-fee-cap', 'over the limit'); };
    for (const end of [WAY_OUT, LAST_OUT]) {
      const refusal = await page.run().then(() => null, (error) => error);
      assert.equal(refusal?.code, 'write-fee-cap');
      assert.ok(refusal.message.endsWith(` ${end}`), refusal.message);
    }
    assert.deepEqual([page.sent(at).length, new Set(page.sent(at)).size, k.signed.length, k.kinds(at)], [2, 1, signatures, SENT_TWICE_KINDS]);
    // The server would take it now, and no Start sends it.
    delete k.w.before[at.action];
    const other = await k.page();
    for (const tab of [page, other, null]) {
      if (!tab) k.restart();
      const next = tab ?? await k.page(), sent = next.sent(at).length;
      const refusal = await next.run().then(() => null, (error) => error);
      assert.deepEqual([refusal?.message, refusal?.outcomeUnknown], [SENT_TWICE, undefined]);
      assert.deepEqual([next.sent(at).length, k.signed.length, k.kinds(at), k.w.asked.includes(at.step)], [sent, signatures, SENT_TWICE_KINDS, false]);
    }
    // The wallet is free: it signs for another purchase at once, and it was handed nothing to pay or create.
    const session = (await k.page()).session, effect = { purpose: at.purpose, operationId: 'other', approvalRevision: 'revision', approval: () => true, submit: async () => 'taken' };
    assert.deepEqual([(await session.request({ method: 'sign', params: ['another purchase'], effect })).success, k.w.delivery ?? null], [true, null]);
  });
}

test('kept signature: one that never left the wallet goes out and once more after a refusal, and then not again', async (t) => {
  const k = await keptWorld(t), at = KEPT_STEPS[1], first = await k.page();
  k.idb.cutAt(([record]) => record?.kind === 'signed' && k.signed.length === at.index + 1, 'after');
  first.run().catch(() => {});
  await until(() => k.idb.dead, 'signed');
  k.restart();
  const page = await k.page();
  k.w.before[at.action] = () => { throw new OperationError('write-fee-cap', 'over the limit'); };
  for (const end of [KEPT_OUT, LAST_OUT]) {
    const refusal = await page.run().then(() => null, (error) => error);
    assert.equal(refusal?.code, 'write-fee-cap');
    assert.ok(refusal.message.endsWith(` ${end}`), refusal.message);
  }
  delete k.w.before[at.action];
  await assert.rejects(page.run(), { message: SENT_TWICE });
  assert.deepEqual([first.sent(at), page.sent(at).length, k.signed.length, k.kinds(at)], [[], 2, 2, SENT_TWICE_KINDS]);
});

test('kept signature: a new signature that the same Start makes after it is told as a new one when the server refuses it', async (t) => {
  const k = await keptWorld(t), [begin, delegation] = KEPT_STEPS, page = await k.page({ net: (path, go) => (path === begin.route ? lost() : go()) });
  await assert.rejects(page.run(), { outcomeUnknown: true });
  page.net = (_path, go) => go();
  k.w.before[delegation.action] = () => { throw new OperationError('write-fee-cap', 'over the limit'); };
  const refusal = await page.run().then(() => null, (error) => error);
  assert.deepEqual([page.sent(begin).length, new Set(page.sent(begin)).size, page.sent(delegation).length, k.signed.length, k.w.asked], [2, 1, 1, 2, ['begin']], 'the server took the kept signature and refused the new one');
  assert.equal(refusal?.code, 'write-fee-cap');
  assert.ok(refusal.message.endsWith(` ${WAY_OUT}`), refusal.message);
});

test('kept signature: of two tabs that both approved to send it once more, one sends it', async (t) => {
  const k = await keptWorld(t), at = KEPT_STEPS[0], open = later(), lose = (path, go) => (path === at.route ? lost() : go()), page = await k.page({ net: lose });
  await assert.rejects(page.run());
  // Both read the wallet's records before either sends; the second one approves once the first request is on its way.
  const approve = later(), second = await k.page({ net: lose, dialog: async () => { await approve.promise; return true; } });
  const newer = second.run().then(() => null, (error) => error);
  await until(() => second.dialogs.length === 1, 'the second tab\'s dialog');
  const first = await k.page({ net: async (path, go) => { if (path !== at.route) return go(); approve.resolve(); await open.promise; return lost(); } }), older = assert.rejects(first.run(), { outcomeUnknown: true });
  await until(() => first.sent(at).length === 1, 'the first tab\'s send');
  for (let turn = 0; turn < 50; turn++) await flush();
  open.resolve();
  await older;
  assert.equal((await newer)?.outcomeUnknown, true, 'this tab cannot tell what became of the other one\'s request');
  assert.deepEqual([first.sent(at).length, second.sent(at), k.signed.length, k.kinds(at)], [1, [], 1, SENT_TWICE_KINDS]);
  await assert.rejects((await k.page()).run(), { message: SENT_TWICE });
});

test('kept signature: it goes out while its lane has room for the send and its outcome, and not after', async (t) => {
  for (const [records, sends] of [[62, 1], [63, 0]]) {
    const k = await keptWorld(t), at = KEPT_STEPS[0], page = await k.page({ net: (path, go) => (path === 'begin' ? lost() : go()) });
    await assert.rejects(page.run());
    await k.fill(at, records);
    const next = await k.page();
    if (sends) k.finished(await next.run());
    else await assert.rejects(next.run(), { message: NOT_KEPT });
    assert.deepEqual([next.sent(at).length, k.kinds(at).length], [sends, sends ? 64 : 63]);
    t.mock.restoreAll();
  }
});

test('kept signature: while the older request still runs, a Start whose wallet has no room to send it hears that it runs, and the next one goes on', async (t) => {
  const k = await keptWorld(t), at = KEPT_STEPS[0], reached = later(), go = later(), done = later();
  k.w.before[at.action] = async () => { delete k.w.before[at.action]; reached.resolve(); await go.promise; };
  const first = await k.page({ net: (path, send) => { if (path !== at.route) return send(); send().then(done.resolve); return reached.promise.then(lost); } });
  await assert.rejects(first.run(), { outcomeUnknown: true });
  await k.fill(at, 63);
  const during = await (await k.page()).run().then(() => null, (error) => error);
  assert.equal(during?.message, STEP_RUNNING);
  go.resolve();
  await done.promise;
  const next = await k.page();
  k.finished(await next.run());
  assert.deepEqual(next.sent(at), [], 'the older request saved the signature meanwhile');
});

test('kept signature: another approval revision or an ended deadline sends nothing', async (t) => {
  const k = await keptWorld(t), at = KEPT_STEPS[1], page = await k.page({ net: (path, go) => (path === at.route ? lost() : go()) });
  await assert.rejects(page.run());
  // Another wallet nonce is another approval of the same delegation message.
  k.w.nonce += 1;
  const other = await k.page();
  await assert.rejects(other.run(), { field: 'step', outcomeUnknown: true });
  assert.deepEqual([other.sent(at), k.signed.length, k.kinds(at)], [[], 2, FIRST_SEND]);
  t.mock.restoreAll();

  const late = await keptWorld(t), begin = KEPT_STEPS[0], first = await late.page({ net: (path, go) => (path === 'begin' ? lost() : go()) });
  await assert.rejects(first.run());
  const next = await late.page({ dialog: () => { late.w.clock.at += 31 * 60_000; return true; } });
  await assert.rejects(next.run(), { name: 'IntentMismatch', outcomeUnknown: true });
  assert.deepEqual([next.dialogs.length, next.sent(begin), late.signed.length, late.kinds(begin)], [1, [], 1, FIRST_SEND]);
});

test('kept signature: a Reject in this Start sends nothing, and an approval in the next one sends it', async (t) => {
  // The first is asked for in the step 1 dialog, the second in the step 2 dialog.
  for (const at of KEPT_STEPS.slice(0, 2)) {
    const k = await keptWorld(t), page = await k.page({ net: (path, go) => (path === at.route ? lost() : go()) });
    await assert.rejects(page.run());
    const signed = k.signed.length, rejected = await k.page({ dialog: () => 'rejected' });
    await assert.rejects(rejected.run(), { code: 'not_approved_in_time' }, at.step);
    assert.deepEqual([rejected.dialogs.length, rejected.sent(at), k.signed.length, k.kinds(at)], [1, [], signed, FIRST_SEND], at.step);
    const next = await k.page();
    k.finished(await next.run());
    assert.deepEqual([next.sent(at), k.kinds(at)], [page.sent(at), SENT_AGAIN], at.step);
    t.mock.restoreAll();
  }
});

test('kept signature: the step 1 dialog of a second send says that nothing new is signed', async (t) => {
  const k = await keptWorld(t), page = await k.page({ net: (path, go) => (path === 'begin' ? lost() : go()) }), says = /Your wallet already signed this proof\. It sends that signature once more and signs nothing new\./;
  await assert.rejects(page.run());
  page.net = (_path, go) => go();
  await page.run();
  assert.doesNotMatch(page.dialogs[0].message, says);
  assert.match(page.dialogs[1].message, says);
});
