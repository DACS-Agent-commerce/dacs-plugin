// Interactions where the staged Start routes, staged Start page, stop file,
// unknown-outcome handling and plugin restarts meet on one branch.
import './helpers/lift-purchase-hold.mjs';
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
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createStartIntents } = await import('../src/portal/start-intent.mjs');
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

test.after(() => { hook.deregister(); delete globalThis.__startLineBegins; });

const later = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const hexOf = (bytes) => Buffer.from(bytes).toString('hex');
const emptyHistory = (lane) => ({ success: true, data: { lane, identity: null, hash: null, records: [] } });

async function makeLiveRestartWorld(t, { stopBeforeBegin = false, withStopGuard = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-start-line-'));
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const wallet = fx.input.wallet;
  const accountId = fx.input.view.terms.buyer.accountId;
  const clock = { at: now };
  t.mock.method(Date, 'now', () => clock.at);

  const w = {
    fx, wallet, accountId, clock, dir, killPath: join(dir, 'KILL'),
    delivery: null, beginCalls: 0, submitCalls: 0, stopped: stopBeforeBegin,
    // before[step] runs ahead of that client step's first save; endRefusal is thrown in place of ending the purchase.
    before: {}, endRefusal: null,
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
      if (!p.sessionBegin.body) write({ protocol: { sessionBegin: { ...p.sessionBegin, body: { requestId: UUID_V4, scope: fx.scope, challengeScope, buyerProof: { payload: proofPayload, signature: buyerProofSignature } } } } });
      if (!proto().sessionBegin.claim) write({ protocol: { sessionBegin: { ...proto().sessionBegin, claim: claimDid } } });
      return { operation: row(), claim: proto().sessionBegin.claim };
    },
    async agreementIdentity() {
      if (!proto().delegationMessage) write({ protocol: { sessionDelegation: { payload: fx.delegation.payload }, delegationMessage: fx.delegation.message } });
      const p = proto();
      return { operation: row(), delegation: { payload: p.sessionDelegation.payload, message: p.delegationMessage } };
    },
    async agreementDelegation({ delegationSignature }) {
      if (!proto().sessionDelegation?.signature) write({ protocol: { sessionDelegation: { ...proto().sessionDelegation, signature: delegationSignature } } });
      if (!proto().identity) write({ protocol: { challenge: fx.challenge, challengeScope, identity: { bundle: fx.bundle, message: fx.identityMessage } } });
      return { operation: row(), message: proto().identity.message };
    },
    async agreementIdentityAccept({ presentationSignature }) {
      if (!proto().buyerBundle) write({ protocol: { buyerBundle: { ...fx.bundle, presentation: { kind: 'per-claim', signatures: [{ ref: fx.scope.buyer, signature: presentationSignature }] } }, contextChallenge: { answer: { sessionNonce: fx.challenge.sessionNonce, expiresAt: fx.challenge.expiresAt } } } });
      return { operation: row() };
    },
    async agreementContextAccept() {
      if (!proto().contextAcceptance?.resolved) write({ protocol: { contextAcceptance: { requestId: 'ctx-1', resolved: { disposition: 'present' } } } });
      return { operation: row() };
    },
    async agreementPlan() {
      if (!proto().planned) write({ protocol: { stage: 'agreement-signing', planned: { plan: fx.plan, draft: fx.draft } } });
      return { operation: row(), request: { kind: 'agreement' } };
    },
    async agreementSubmit({ agreementSignature }) {
      w.submitCalls += 1;
      await w.onStep?.('agreementSubmit:entry');
      if (!proto().signatures) write({ protocol: { signatures: { agreement: agreementSignature } } });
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

  async function open() {
    db = openDatabase(join(dir, 'app.sqlite'));
    ops = createOperationStore({ db, handoffSecret: 'start-line-secret'.repeat(3), now: () => clock.at });
    const accounts = { walletOwner: (addr) => db.prepare('SELECT account_id FROM wallets WHERE address = ?').get(addr)?.account_id };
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
    w.starts = createStartIntents({
      purchases, accounts, now: () => clock.at, paidWriteFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      chain: { getAddressNonce: async () => fx.input.start.wallet.plannedNonce - 1 },
      readPurchase,
      admittedBindingFor: async (op) => (proven.has(op) ? Object.freeze({ state: 'admitted', wallet }) : null),
    });
    const deliveryPort = { releaseRecord: () => ({ complete: true, delivery: w.delivery }) };
    const logger = createLogger({ level: 'error', sink: () => {} });
    const stopSync = withStopGuard ? createStopFileCheckSync({ dataDir: dir, logger }) : null;
    w.stopGuard = withStopGuard ? createStopGuard({ stopped: stopSync, db, dataDir: dir, now: () => clock.at, logger }) : null;
    w.stopGuard?.start();
    const router = createPortalRouter({
      config: { publicOrigin: 'https://portal.example', intentApproval: 'on', portalAutoAdvance: 'off' },
      db, accounts, purchases, now: () => clock.at,
      logger, stopSync, stopGuard: w.stopGuard,
      createDelivery: { forOperation: () => w.delivery },
      shownPurchase: ({ accountId: a, operationId, status }) => shownPurchase({
        ops,
        delivery: deliveryPort,
        accountId: a,
        operationId,
        status,
        now: () => clock.at,
      }),
      endPurchase: async ({ accountId: a, operationId, why }) => {
        if (w.endRefusal) throw w.endRefusal;
        const ended = endAgreement({ db, ops, delivery: deliveryPort, accountId: a, operationId, why, now: () => clock.at });
        const walletRelease = ended.state === 'ended' && w.delivery?.state === 'issued' ? { state: 'free', purchaseId: operationId } : null;
        return { ended, walletRelease };
      },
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
  const created = ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: 'start-line-interaction', request: {}, status: 'agreement_pending',
    terms: fx.input.view.terms, termsHash: fx.input.view.termsHash, jobId: fx.scope.jobId,
    state: { protocol: { stage: 'identity', listing: fx.input.start.listing } },
    expiresAt: fx.input.view.expiresAt,
  });
  w.id = created.operation.id;
  w.token = created.handoffToken;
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
function attachBrowserToLiveWorld(w, { dialog = () => true, stopBeforeAgreementSign = false, history = null, api = async () => { throw new Error('unexpected passive api call'); } } = {}) {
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
    stage5: async ({ view }) => view,
    log: (text, cls) => b.logs.push({ text, cls }),
    now: () => w.clock.at,
    wait: async () => {},
  });
  return b;
}

function mountOpenStartPage(w, b, view = { status: 'agreement_pending', evidence: { protocol: { stage: 'identity' } } }, answer = async () => ({ ok: true, data: {} })) {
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
  // approving step 2 fails 409 intent_refused at /delegation with no identity/agreement signature,
  // and clicking Start again on the same open page refuses 409 intent_refused with zero new dialogs or signatures.
  {
    const w = await makeLiveRestartWorld(t);
    const step2Reached = later(), releaseStep2 = later();
    const b = attachBrowserToLiveWorld(w, {
      dialog: async (_req, n) => {
        if (n === 1) return true;
        if (n === 2) { step2Reached.resolve(); await releaseStep2.promise; return true; }
        throw new Error(`unexpected dialog #${n}`);
      },
    });
    const h = mountOpenStartPage(w, b);
    await h.start();

    const btn = () => h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]');
    const firstClick = btn().fire('click');
    const reached = await Promise.race([
      step2Reached.promise.then(() => true),
      firstClick.then(() => false),
    ]);
    assert.equal(reached, true, `step 2 dialog never opened: ${h.document.getElementById('log').text}`);
    assert.equal(b.signed.length, 1, 'step 1 proof signed once before restart');

    await w.restart();
    releaseStep2.resolve();
    await firstClick;
    await flush();

    // Step 2 signed delegation once, posted to restarted server, got 409 intent_refused, and stopped before identity/agreement.
    const afterFirst = b.signed.length;
    assert.equal(afterFirst, 2, 'only begin proof and one delegation attempt before 409 refusal');
    assert.equal(b.signed.filter((s) => s.purpose === 'identity-presentation').length, 0);
    assert.equal(b.signed.filter((s) => s.purpose === 'agreement').length, 0);
    assert.match(h.document.getElementById('log').text, /unknown or was replaced/i);

    // Click Start again on the exact same open page after restart: server refuses before any dialog or signature.
    await btn().fire('click');
    await flush();
    assert.equal(b.dialogs.length, 2, 'no new dialog opened after restart');
    assert.equal(b.signed.length, afterFirst, 'nothing signed a second time on open page after restart');
    assert.match(h.document.getElementById('log').text, /restarted during this purchase/i);
    h.destroy?.();
  }

  // Part B: Open page completes a full Start (4 signatures, delivery issued), server restarts while page stays open,
  // clicking Start again on that open page refuses 409 intent_refused with zero new dialogs or signatures.
  {
    const w = await makeLiveRestartWorld(t);
    const b = attachBrowserToLiveWorld(w);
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

const NOT_KEPT = 'Your wallet already signed this step once, but the server has not kept the signature. The wallet does not sign or send it again, so this purchase cannot go on. Nothing was paid. End this purchase and prepare a new one.';
const WAY_OUT = 'Your wallet already made a signature in this start, and it does not sign or send it again. Nothing was paid. End this purchase and prepare a new one.';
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

    // The server saved nothing of the step, so the next Start asks for it again.
    delete w.before[action];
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
