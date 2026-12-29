// End-to-end browser-to-server staged Start integration: drives real runStart, real createIntentGate
// and real boundedJson over loopback HTTP against real createPortalRouter, createStartIntents,
// startPlan and SQLite operation storage. Lifts the purchase hold only through the existing test helper.
import './helpers/lift-purchase-hold.mjs';
import { requestFor, signingProtocol } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SWITCH_ON = new URL('../src/sdk/switch-on.mjs', import.meta.url).href;
const begins = new WeakMap();
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const found = nextResolve(specifier, context);
    if (found.url !== SWITCH_ON || !context.parentURL?.endsWith('/src/portal/start-intent.mjs')) return found;
    globalThis.__liveRoutesBegins = begins;
    const source = `import * as actual from ${JSON.stringify(SWITCH_ON)};
      export const invokeBuyerBegin = async (purchases, request) => (globalThis.__liveRoutesBegins.get(purchases) ?? ((asked) => actual.invokeBuyerBegin(purchases, asked)))(request);`;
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
const portal = await import('../public/portal-intent/intent.mjs');
const { createOperationStore, OperationError } = await import('../src/operations.mjs');
const { createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createStartIntents } = await import('../src/portal/start-intent.mjs');
const { PURCHASE_SERVICE_PASSIVE } = await import('../src/sdk/activation-seams.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { createWorld } = await import('./helpers/effect-boundary-doubles.mjs');
const { makeServedClaim, makeStagedFixture, UUID_V4 } = await import('./helpers/start-staged-tp1-world.mjs');
const { now } = await import('./helpers/tp1-create-content.mjs');

test.after(() => { hook.deregister(); delete globalThis.__liveRoutesBegins; });

const hexOf = (bytes) => Buffer.from(bytes).toString('hex');
const later = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

async function makeLiveWorld(t, { stored = false, jobId = null, sessionKeySeed = 3 } = {}) {
  const dir = stored ? mkdtempSync(join(tmpdir(), 'start-b2-live-')) : null;
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true, jobId, sessionKeySeed });
  const wallet = fx.input.wallet;
  const accountId = fx.input.view.terms.buyer.accountId;
  const clock = { at: now };
  t.mock.method(Date, 'now', () => clock.at);
  const w = {
    fx, wallet, accountId, clock, nonce: fx.input.start.wallet.plannedNonce - 1,
    delivery: null, calls: [], points: {}, origin: null, starts: null, id: null, token: null,
  };
  let db, ops, server;

  const row = () => ops.get(accountId, w.id);
  const proto = () => row().state.protocol;
  const write = ({ protocol, ...columns }) => {
    const values = { ...columns, ...(protocol ? { state: JSON.stringify({ ...row().state, protocol: { ...row().state.protocol, ...protocol } }) } : {}) };
    db.prepare(`UPDATE operations SET ${Object.keys(values).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(values), w.id);
  };
  w.write = write;
  w.saveClaim = (served, start) => {
    w.delivery = served.delivery;
    const binding = { address: wallet, account: accountId, operation: w.id, 'terms-hash': row().termsHash,
      'agreement-hash': fx.plan.agreementHash, start: start.id, delivery: w.delivery.id,
      'request-hash': w.delivery.requestHash, 'delivery-expires': String(Date.parse(start.expiresAt)) };
    db.prepare(`INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at)
      VALUES (?, ?, 'agreement-create-claim', ?, ?, ?, ?, ?)`).run(served.challengeId, 'n'.repeat(22), accountId,
      JSON.stringify(binding), served.message, new Date(clock.at).toISOString(), served.expiresAt);
  };
  w.row = row;
  w.proto = proto;

  const challengeScope = {
    buyer: fx.scope.buyer, seller: fx.scope.seller, jobId: fx.scope.jobId,
    listingPin: fx.scope.listingPin, generatedAt: fx.generatedAt,
  };
  const proofPayload = JSON.parse(fx.proofMessage.slice('dacs-session-begin:v1:'.length));
  const claimDid = `did:demos:agent:${fx.delegation.payload.sessionPublicKey}`;

  const saves = {
    begin: () => ({
      sessionBegin: { requestId: UUID_V4, scope: fx.scope, challengeScope, proofPayload, buyerProofMessage: fx.proofMessage },
      contextScopeHash: fx.scope.contextScopeHash, challengeScope,
    }),
    body: (p, sig = 'proof-sig') => ({ sessionBegin: { ...p.sessionBegin, body: { requestId: UUID_V4, scope: fx.scope, challengeScope, buyerProof: { payload: proofPayload, signature: sig } } } }),
    claim: (p) => ({ sessionBegin: { ...p.sessionBegin, claim: claimDid } }),
    draft: () => ({ sessionDelegation: { payload: fx.delegation.payload }, delegationMessage: fx.delegation.message }),
    signed: (p, sig = 'del-sig') => ({ sessionDelegation: { ...p.sessionDelegation, signature: sig } }),
    challenge: () => ({ challenge: fx.challenge, identity: { bundle: fx.bundle, message: fx.identityMessage } }),
    bundle: (p, sig = 'pres-sig') => ({ buyerBundle: { ...fx.bundle, presentation: { kind: 'per-claim', signatures: [{ ref: fx.scope.buyer, signature: sig }] } } }),
    answer: () => ({ contextChallenge: { answer: { sessionNonce: fx.challenge.sessionNonce, expiresAt: fx.challenge.expiresAt } } }),
    resolved: () => ({ contextAcceptance: { requestId: 'ctx-1', resolved: { disposition: 'present' } } }),
    planned: () => signingProtocol({ draft: fx.draft }),
    signatures: (p, sig = 'ag-sig') => ({ revision: p.revision + 1, signatures: { agreement: sig } }),
  };
  const ORDER = ['begin', 'body', 'claim', 'draft', 'signed', 'challenge', 'bundle', 'answer', 'resolved', 'planned', 'signatures'];
  w.saveThrough = (last) => {
    const idx = ORDER.indexOf(last);
    assert.ok(idx >= 0, last);
    const next = { stage: 'identity', listing: fx.input.start.listing };
    for (const k of ORDER.slice(0, idx + 1)) Object.assign(next, saves[k](next));
    write({ protocol: next, status: 'agreement_pending' });
  };

  const steps = {
    async agreementBeginRequest() {
      if (!proto().sessionBegin) write({ protocol: saves.begin() });
      return { operation: row(), message: proto().sessionBegin.buyerProofMessage };
    },
    async agreementBeginAccept({ buyerProofSignature }) {
      const p = proto();
      if (!p.sessionBegin.body) write({ protocol: saves.body(p, buyerProofSignature) });
      if (!proto().sessionBegin.claim) write({ protocol: saves.claim(proto()) });
      return { operation: row(), claim: proto().sessionBegin.claim };
    },
    async agreementIdentity() {
      if (!proto().delegationMessage) write({ protocol: saves.draft() });
      const p = proto();
      return { operation: row(), delegation: { payload: p.sessionDelegation.payload, message: p.delegationMessage } };
    },
    async agreementDelegation({ delegationSignature }) {
      const p = proto();
      if (p.identity) {
        if (!p.buyerBundle && clock.at >= p.challenge.expiresAt) {
          write({ protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code: 'context_challenge_expired', local: true } }, status: 'agreement_rejected' });
          throw new OperationError('context_challenge_expired', 'seller challenge expired');
        }
        return { operation: row(), message: p.identity.message };
      }
      if (!p.sessionDelegation.signature) write({ protocol: saves.signed(p, delegationSignature) });
      write({ protocol: saves.challenge() });
      return { operation: row(), message: proto().identity.message };
    },
    async agreementIdentityAccept({ presentationSignature }) {
      const p = proto();
      if (!p.buyerBundle) write({ protocol: saves.bundle(p, presentationSignature) });
      if (!proto().contextChallenge?.answer) write({ protocol: saves.answer() });
      return { operation: row() };
    },
    async agreementContextAccept() {
      if (!proto().contextAcceptance?.resolved) write({ protocol: saves.resolved() });
      return { operation: row() };
    },
    async agreementPlan({ intentGeneratedAt }) {
      assert.equal(intentGeneratedAt, proto().challengeScope.generatedAt);
      if (!proto().planned) write({ protocol: saves.planned() });
      return { operation: row(), request: requestFor(proto().planned) };
    },
    async agreementSubmit({ agreementSignature }) {
      if (!proto().signatures) write({ protocol: saves.signatures(proto(), agreementSignature) });
      w.delivery ??= { id: fx.delivery.id, state: 'issued' };
      return { operation: row() };
    },
  };

  const wrap = (action) => async (args) => {
    w.calls.push({ action, args });
    await w.points[`${action}:entry`]?.();
    const res = await steps[action](args);
    await w.points[`${action}:end`]?.();
    return res;
  };

  let accounts;
  async function open() {
    db = openDatabase(dir ? join(dir, 'app.sqlite') : ':memory:');
    ops = createOperationStore({ db, handoffSecret: 'live-routes-secret'.repeat(3), now: () => clock.at });
    accounts = { walletLinkGeneration: addr => addr === wallet ? 'TEST-link' : null, walletOwner: (addr) => db.prepare('SELECT account_id FROM wallets WHERE address = ?').get(addr)?.account_id };
    const beginMap = { agreementBeginRequest: wrap('agreementBeginRequest'), agreementBeginAccept: wrap('agreementBeginAccept') };
    const stagedMap = Object.fromEntries(Object.keys(steps).filter((k) => !beginMap[k]).map((k) => [k, wrap(k)]));
    const purchases = Object.freeze({
      ...Object.fromEntries(PURCHASE_SERVICE_PASSIVE.map((k) => [k, () => { throw new OperationError('not_configured', 'passive off'); }])),
      portalOperation(id, token) {
        const op = ops.getByHandoff(id, token);
        if (!op || op.kind !== 'purchase') throw new OperationError('not_found', 'operation not found');
        return op;
      },
      ...stagedMap,
    });
    begins.set(purchases, ({ action, args }) => beginMap[action](args));
    const proven = new WeakSet();
    const readPurchase = (id, token) => { const op = ops.getByHandoff(id, token); if (op) proven.add(op); return op; };
    w.starts = createStartIntents({
      purchases, accounts, now: () => clock.at, paidWriteFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      chain: { getAddressNonce: async () => w.nonce },
      readPurchase,
      admittedBindingFor: async (op) => (proven.has(op) ? Object.freeze({ state: 'admitted', wallet }) : null),
    });
    const router = createPortalRouter({
      config: { publicOrigin: 'https://portal.example', intentApproval: 'on', portalAutoAdvance: 'off' },
      db, accounts, purchases, now: () => clock.at,
      logger: createLogger({ level: 'error', sink: () => {} }),
      createDelivery: { forOperation: () => w.delivery },
      startIntents: w.starts,
    });
    server = http.createServer(express().use(router));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    w.origin = `http://127.0.0.1:${server.address().port}`;
  }
  async function shut() {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    db.close();
  }
  t.after(async () => { try { await shut(); } finally { if (dir) rmSync(dir, { recursive: true, force: true }); } });
  await open();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, new Date(clock.at).toISOString());
  db.prepare("INSERT INTO wallets VALUES (?, ?, 'ed25519', ?, 'link-challenge')").run(wallet, accountId, new Date(clock.at).toISOString());
  const created = ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: `live-${jobId ?? 'default'}`, request: {}, status: 'agreement_pending',
    terms: fx.input.view.terms, termsHash: fx.input.view.termsHash, jobId: fx.scope.jobId,
    state: { protocol: { stage: 'identity', listing: fx.input.start.listing } },
    expiresAt: fx.input.view.expiresAt,
  });
  w.id = created.operation.id;
  w.token = created.handoffToken;
  createRecoveryRows({ db, now: () => clock.at }).create({ operationId: w.id, accountId, wallet, accounts, currentBindingDigest: () => '1'.repeat(64) });
  w.restart = async () => { assert.ok(stored); await shut(); await open(); };

  w.makeBrowser = ({ dialog = () => true, stage5 } = {}) => {
    const b = { dialogs: [], signed: [], stage5Calls: [] };
    b.gate = createIntentGate({
      approve: async (req) => { b.dialogs.push(req); return dialog(req, b.dialogs.length); },
      checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD,
      now: () => clock.at,
    });
    b.gate.attach({
      isLocked: () => false,
      getPublicAccount: () => ({ address: wallet }),
      request: async ({ method, params, effect }) => {
        if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, identity: null, hash: null, records: [] } };
        if (method !== 'sign') return { success: false, error: { code: 'unexpected_method' } };
        const message = params[0];
        if (await b.gate.approve({ method: 'sign', address: wallet, message }) !== true) return { success: false, error: { code: 'user_rejected' } };
        const lane = JSON.stringify(['msg', effect.operationId, effect.purpose, await portal.sha256Hex(message)]);
        const world = createWorld({ operationId: effect.operationId, lane });
        world.checks.approval = () => effect.approval();
        const sigBytes = new Uint8Array(64).fill(0x31 + b.signed.length);
        const pass = await world.runPass({
          approvalRevision: effect.approvalRevision,
          sign: (h) => ebSign(async () => { b.signed.push({ purpose: effect.purpose, message }); return sigBytes; }, h)(),
          stages: [{ name: 'dispatch', send: (h, bytes) => ebTransmit(async (raw) => effect.submit(hexOf(raw)), h)(bytes) }],
        });
        const outcome = pass.outcomes[0];
        if (outcome?.state !== 'acknowledged') return { success: false, error: { code: 'dispatch_not_acknowledged' } };
        return { success: true, data: { signature: hexOf(sigBytes), type: 'ed25519', address: wallet, submitted: outcome.result } };
      },
    });
    const fetchImpl = (url, init) => fetch(new URL(url, w.origin), init);
    b.run = (overrideStage5) => runStart({
      id: w.id, token: w.token, address: wallet, gate: b.gate,
      api: async () => { throw new Error('unexpected passive api call'); },
      origin: w.origin, sdk: true,
      boundedJson: (url, opts) => boundedJson(url, { ...opts, fetchImpl }),
      sellerTextLine,
      stage5: overrideStage5 !== undefined ? overrideStage5 : (stage5 ?? (async (args) => { b.stage5Calls.push(args); return args.view; })),
      now: () => clock.at, wait: async (ms) => { clock.at += ms; },
    });
    return b;
  };
  return w;
}

test('real server routes + runStart: full 6-stage flow and stage5 handoff with exact contract shape', async (t) => {
  const w = await makeLiveWorld(t);
  const b = w.makeBrowser();
  const view = await b.run();
  assert.equal(view.id, w.id);
  assert.equal(view.delivery.state, 'issued');
  assert.equal(b.dialogs.length, 2);
  assert.deepEqual(b.signed.map((s) => s.purpose), ['delegation', 'delegation', 'identity-presentation', 'agreement']);
  assert.equal(b.stage5Calls.length, 1);
  assert.deepEqual(Object.keys(b.stage5Calls[0]).sort(), ['address', 'api', 'gate', 'id', 'origin', 'start', 'token', 'view']);
  assert.equal(b.stage5Calls[0].recovery, undefined);
});

test('real server routes + runStart: every saved stage resumes without repeating prior signatures, signed resume restores claim and refuses extra signature, and create-recovery hands off with recovery: true', async (t) => {
  const cases = [
    ['body (needsProof false)', 'body', ['delegation', 'identity-presentation', 'agreement']],
    ['draft (resume null)', 'draft', ['delegation', 'identity-presentation', 'agreement']],
    ['reuse-delegation', 'signed', ['identity-presentation', 'agreement']],
    ['pending presentation', 'bundle', ['agreement']],
    ['pending context', 'answer', ['agreement']],
    ['accepted', 'planned', ['agreement']],
    ['signed', 'signatures', []],
  ];
  for (const [label, step, expectedSigs] of cases) {
    const w = await makeLiveWorld(t);
    // Establish one Start in this process first so live-process resume is admitted.
    await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: w.token, address: w.wallet }),
    });
    w.saveThrough(step);
    if (step === 'signatures') w.delivery = { id: w.fx.delivery.id, state: 'issued' };
    w.calls.length = 0;

    let claimDone = false;
    const b = w.makeBrowser({
      stage5: async (args) => {
        b.stage5Calls.push(args);
        if (step === 'signatures') {
          const served = makeServedClaim({
            ...w.fx,
            intent: { ...w.fx.intent, purchase: w.id, record: args.start.intent.id, expiresAt: Date.parse(args.start.intent.expiresAt) },
          }, { time: w.clock.at, origin: args.origin });
          w.saveClaim(served, args.start.intent);
          const r = await args.gate.signCreateClaim(served, { origin: args.origin, start: args.start.intent.id, submit: async () => ({ claimed: true }) });
          claimDone = r.submitted.claimed === true;
        }
        return args.view;
      },
    });
    const view = await b.run();
    assert.equal(view.delivery.state, 'issued', label);
    assert.deepEqual(b.signed.filter((s) => s.purpose !== 'create-claim').map((s) => s.purpose), expectedSigs, label);
    if (step === 'signatures') {
      assert.equal(claimDone, true, 'signed resume restored gate for signCreateClaim');
      // Extra agreementSignature on signed resume is refused 409 intent_refused before client dispatch.
      const st = await (await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/start`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: w.token, address: w.wallet }),
      })).json();
      const extra = await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/sign`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: w.token, intent: st.start.intent.id, agreementSignature: 'extra' }),
      });
      assert.equal(extra.status, 409);
      assert.equal((await extra.json()).error, 'intent_refused');
    }
  }

  // S4: create-recovery sets starts.get(id).recovery === true, makes zero stage 2-4 client calls, calls stage5 with recovery: true.
  {
    const w = await makeLiveWorld(t);
    w.saveThrough('signatures');
    w.delivery = { id: w.fx.delivery.id, state: 'claimed' };
    w.calls.length = 0;
    const b = w.makeBrowser();
    await b.run();
    assert.equal(w.calls.length, 0, 'zero client calls on create-recovery');
    assert.equal(b.dialogs.length, 0);
    assert.equal(b.signed.length, 0);
    assert.equal(b.stage5Calls.length, 1);
    const call = b.stage5Calls[0];
    assert.equal(call.recovery, true);
    assert.equal(call.start.resume.kind, 'create-recovery');
    assert.equal(call.start.resume.delivery.state, 'claimed');
    assert.equal(w.starts.get(call.start.intent.id)?.recovery, true);
  }
});

test('real server routes + runStart: expired challenge records bootstrapEnd and fresh purchase completes; validator_lost returns failed', async (t) => {
  // T3: expire challenge after delegation -> expiry report ends bootstrap -> next Start answers failed -> fresh purchase succeeds.
  {
    const w = await makeLiveWorld(t);
    w.points['agreementDelegation:end'] = () => { w.clock.at = w.fx.challenge.expiresAt + 1; };
    const b1 = w.makeBrowser();
    await assert.rejects(b1.run(), { name: 'IntentMismatch', field: 'expiry' });
    assert.equal(b1.signed.filter((s) => s.purpose === 'identity-presentation').length, 0);
    assert.equal(w.proto().bootstrapEnd?.code, 'context_challenge_expired');
    assert.equal(w.proto().bootstrapEnd?.kind, 'failed-bootstrap');

    const b2 = w.makeBrowser();
    const err = await b2.run().then(() => null, (e) => e);
    assert.equal(err?.name, 'IntentMismatch');
    assert.equal(err?.field, 'bootstrap');
    assert.equal(err?.bootstrapCode, 'context_challenge_expired');
    assert.equal(err?.freshPurchase, true);
    assert.equal(b2.dialogs.length, 0);

    // Fresh purchase with new jobId completes.
    const wFresh = await makeLiveWorld(t, { jobId: '01M4F1QVZYWQKAXBWNQPHZXXZT' });
    const bFresh = wFresh.makeBrowser();
    const view = await bFresh.run();
    assert.equal(view.delivery.state, 'issued');
    assert.equal(bFresh.signed.length, 4);
  }

  // T13: context_challenge_failed with cause validator_lost returns failed with freshPurchase: true.
  {
    const w = await makeLiveWorld(t);
    w.write({ protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code: 'context_challenge_failed', cause: 'validator_lost' } }, status: 'agreement_rejected' });
    const b = w.makeBrowser();
    const err = await b.run().then(() => null, (e) => e);
    assert.equal(err?.name, 'IntentMismatch');
    assert.equal(err?.field, 'bootstrap');
    assert.equal(err?.bootstrapCode, 'context_challenge_failed');
    assert.equal(err?.freshPurchase, true);
    assert.equal(b.dialogs.length, 0);
    assert.equal(b.signed.length, 0);
  }
});

test("real server routes + runStart: a seller's refusal ends the Start at once with the seller's code in this plugin's sentence, and this plugin's own answers with the same codes read as before", async (t) => {
  const CODES = ['writes_stopped', 'plan_in_progress', 'agreement_context_held', 'session_gone_reapprove', 'writes_suspended'];
  const signedText = (code, message, end = 'End this purchase and prepare a new one.') => `The server refused this step (${code}): ${message}. Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. ${end}`;
  // This plugin's own stop and pause: the purchase goes on afterwards.
  const pausedEnd = (code) => (code.startsWith('writes_') ? 'This purchase is paused, and it goes on from its saved steps after the stop.' : undefined);
  const run = async (action, error, times = Infinity) => {
    const w = await makeLiveWorld(t), b = w.makeBrowser();
    let asked = 0;
    w.points[`${action}:entry`] = () => { asked += 1; if (asked <= times) throw error; };
    const [view, err] = await b.run().then((done) => [done, null], (failed) => [null, failed]);
    return { view, asked, told: err && [err.message, err.code, err.cause, err.status, err.outcomeUnknown] };
  };
  const steps = ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit'];
  for (const action of steps) for (const code of [...CODES, 'An odd code!', undefined]) {
    const plain = CODES.includes(code) ? code : undefined, { asked, told } = await run(action, new OperationError(code, 'TEST seller text', { status: 403 }));
    // The first call comes before any signature.
    const text = action === 'agreementBeginRequest' ? 'the seller did not accept this request' : signedText(plain ?? 'seller_refused', 'the seller did not accept this request');
    assert.deepEqual([told, asked], [[text, 'seller_refused', plain, 409, undefined], 1], `${action} ${code}`);
  }

  const gone = 'The seller session ended or changed. Prepare a new unpaid purchase and approve both its session request proof and start again.';
  for (const code of CODES) {
    assert.deepEqual((await run('agreementBeginRequest', new OperationError(code, 'TEST'))).told, [code === 'session_gone_reapprove' ? gone : 'TEST', code, undefined, 409, undefined], `${code}: before a signature`);
    // A signed request that has not finished says so. The saved purchase then decides.
    if (!['plan_in_progress', 'agreement_context_held'].includes(code)) assert.deepEqual((await run('agreementDelegation', new OperationError(code, 'TEST'))).told, [signedText(code, 'TEST', pausedEnd(code)), code, undefined, 409, undefined], `${code}: after a signature`);
  }
  const running = await run('agreementPlan', new OperationError('plan_in_progress', 'TEST'), 1);
  assert.deepEqual([running.told, running.view?.delivery.state, running.asked], [null, 'issued', 2], 'a plan that still runs is asked again');
  const held = await run('agreementPlan', new OperationError('agreement_context_held', 'TEST'));
  assert.deepEqual([held.told, held.asked], [['this step has not finished; ask again without a new signature', 'context_attempt_pending', undefined, 202, undefined], 1]);
});

test('real server routes + runStart: plugin restart refuses unfinished Start, changed seller key refuses session_gone_reapprove, and overlapping Starts supersede safely', async (t) => {
  // T5: plugin-only restart refuses unfinished Start (409 intent_refused); changed seller key gives 409 session_gone_reapprove; fresh purchase with new key completes.
  {
    const w = await makeLiveWorld(t, { stored: true });
    await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: w.token, address: w.wallet }),
    });
    w.saveThrough('signed');
    await w.restart();
    const bAfterRestart = w.makeBrowser();
    await assert.rejects(bAfterRestart.run(), { code: 'intent_refused', status: 409 });
    assert.deepEqual([bAfterRestart.dialogs.length, bAfterRestart.signed.length], [0, 0]);

    // Seller-key change in live process refuses session_gone_reapprove without renewal calls.
    const wKey = await makeLiveWorld(t);
    await fetch(`${wKey.origin}/portal/api/purchase/${wKey.id}/intent/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: wKey.token, address: wKey.wallet }),
    });
    wKey.saveThrough('signed');
    wKey.write({ protocol: { sessionBegin: { ...wKey.proto().sessionBegin, claim: `did:demos:agent:${'99'.repeat(32)}` } } });
    const bChanged = wKey.makeBrowser();
    await assert.rejects(bChanged.run(), { code: 'session_gone_reapprove', status: 409 });
    assert.deepEqual([bChanged.dialogs.length, bChanged.signed.length], [0, 0]);

    // Fresh unpaid purchase with new seller key and new jobId completes after both fresh approvals.
    const wNew = await makeLiveWorld(t, { jobId: '01M4F1QVZYWQKAXBWNQPHZXXZT', sessionKeySeed: 9 });
    const bNew = wNew.makeBrowser();
    const view = await bNew.run();
    assert.equal(view.delivery.state, 'issued');
    assert.equal(bNew.dialogs.length, 2);
    assert.equal(bNew.signed.length, 4);
  }

  // T6: overlapping Starts with stage-3 context held -> first answers 409 intent_refused (zero Agreement sig), second completes from saved progress without second presentation sig.
  {
    const w = await makeLiveWorld(t);
    const heldAtContext = later(), releaseContext = later();
    w.points['agreementContextAccept:entry'] = async () => { heldAtContext.resolve(); await releaseContext.promise; };
    const b1 = w.makeBrowser();
    const run1 = b1.run();
    await heldAtContext.promise;

    // Superseding Start arrives while run1 is awaiting context; release context so run1 observes supersession.
    delete w.points['agreementContextAccept:entry'];
    const b2 = w.makeBrowser();
    const firstStart2 = await fetch(`${w.origin}/portal/api/purchase/${w.id}/intent/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: w.token, address: w.wallet }),
    });
    assert.equal(firstStart2.status, 200);
    const rec2Id = (await firstStart2.json()).start.intent.id;
    releaseContext.resolve();

    await assert.rejects(run1, { code: 'intent_refused', status: 409 });
    assert.equal(b1.signed.filter((s) => s.purpose === 'agreement').length, 0, 'first Start never signed Agreement');
    assert.equal(w.starts.current(w.id)?.id, rec2Id, 'second Start record kept its id');

    const view2 = await b2.run();
    assert.equal(view2.delivery.state, 'issued');
    assert.equal(b2.signed.filter((s) => s.purpose === 'identity-presentation').length, 0, 'second Start signed no second presentation');
    assert.equal(b2.signed.filter((s) => s.purpose === 'agreement').length, 1);
  }
});
