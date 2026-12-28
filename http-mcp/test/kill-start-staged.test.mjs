// Stop-file guards on all six staged Start routes, buyerClick signal on stage 1 (including G10 runStart),
// failed-admission suspension preservation, and post-await late-stop barriers (F1, F9, F10, F24-F28; T1, T8, C2, C6).
// Imports staged-start-world.mjs first to lift the purchase hold in this process and hook the private begin import.
import { refused, stagedWorld, until } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../src/operations.mjs';
import { sha256Hex } from '../src/util/ids.mjs';
import { createStopFileCheckSync } from '../src/stop-file.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { createLogger } from '../src/util/log.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';
import { sameWireProfile } from '../public/portal/tp1-profile.mjs';
import { TP1_IDENTITY_RECORD } from '../public/portal/tp1-identity-record.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const SILENT_LOGGER = createLogger({ level: 'error', sink: () => {} });
const ROUTES = ['start', 'begin', 'delegation', 'presentation', 'context', 'sign'];
const REFUSED = [409, 'intent_refused'];
const STOPPED = [409, 'writes_stopped'];
const SUSPENDED = [409, 'writes_suspended'];
const CLAIMED_DELIVERY = { id: 'TEST-delivery', state: 'claimed', feeCeilingOs: '1' };

async function stopStagedWorld(t, { stored = false, startupRefusal = null, stopWrap = null, options = {}, routerOptions = {} } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-staged-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const rawStop = createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
  const stopped = stopWrap ? stopWrap(rawStop, dataDir) : rawStop;
  let currentGuard = null;
  const guardProxy = {
    stoppedNow: (...a) => currentGuard.stoppedNow(...a),
    rawStopped: (...a) => currentGuard.rawStopped(...a),
    isSuspended: (...a) => currentGuard.isSuspended(...a),
    afterAuthorization: (...a) => currentGuard.afterAuthorization(...a),
    beginResume: (...a) => currentGuard.beginResume(...a),
    checkEffect: (...a) => currentGuard.checkEffect(...a),
    commitObservation: (...a) => currentGuard.commitObservation(...a),
    noteObserved: (...a) => currentGuard.noteObserved(...a),
    status: (...a) => currentGuard.status(...a),
    start: (...a) => currentGuard.start(...a),
    middleware: (opts) => (req, res, next) => currentGuard.middleware(opts)(req, res, next),
  };
  const world = await stagedWorld(t, {
    stored,
    options,
    routerOptions: { stopGuard: guardProxy, ...(startupRefusal ? { startupRefusal } : {}), ...routerOptions },
  });
  const bindGuard = () => {
    currentGuard = createStopGuard({ stopped, db: world.db, dataDir, now: () => world.clock.at, logger: SILENT_LOGGER });
    currentGuard.start();
  };
  bindGuard();
  const baseRestart = world.restart;
  world.restart = async () => {
    await baseRestart();
    bindGuard();
  };
  const killPath = join(dataDir, 'KILL');
  const suspendRow = () => world.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').all(world.id);
  const installKill = () => writeFileSync(killPath, '');
  const removeKill = () => rmSync(killPath, { force: true });
  const suspendPurchase = async (stage = 'start') => {
    installKill();
    const res = stage === 'start'
      ? await world.start()
      : await world.stage(stage, {});
    assert.deepEqual(refused(res), STOPPED);
    assert.equal(suspendRow().length, 1);
    removeKill();
    world.forget();
  };
  return { world, dataDir, killPath, installKill, removeKill, suspendRow, suspendPurchase, guard: () => currentGuard };
}

test('T1: clean staged Start walks all six routes, and KILL stops each route before parser, preflight, timeline or client calls', async (t) => {
  const clean = await stopStagedWorld(t);
  assert.equal((await clean.world.start()).status, 200);
  clean.world.forget();
  const begun = await clean.world.stage('begin', clean.world.signed.begin());
  assert.equal(begun.status, 200);
  assert.deepEqual(clean.world.actions(), ['agreementBeginAccept', 'agreementIdentity']);
  assert.ok(begun.body.delegation?.payload && begun.body.delegation?.message);
  assert.equal((await clean.world.stage('delegation', clean.world.signed.delegation())).status, 200);
  assert.equal((await clean.world.stage('presentation', clean.world.signed.presentation())).status, 200);
  clean.world.forget();
  const ctx = await clean.world.stage('context');
  assert.equal(ctx.status, 200);
  assert.deepEqual(clean.world.actions(), ['agreementContextAccept', 'agreementPlan']);
  assert.ok(ctx.body.agreement?.draft);
  assert.equal((await clean.world.stage('sign', clean.world.signed.sign())).status, 200);

  // Each of the six routes under KILL refuses writes_stopped before body parsing (including 65,537 bytes) and before preflight.
  for (const route of ROUTES) {
    let preflightCalls = 0, preflightArmed = false;
    const { world, installKill, suspendRow } = await stopStagedWorld(t, {
      startupRefusal: () => {
        if (!preflightArmed) return null;
        preflightCalls += 1;
        return new OperationError('tp1_local_binding_invalid', 'tp1_local_binding_invalid');
      },
    });
    if (route !== 'start') await world.openStage(route);
    world.forget();
    preflightArmed = true;
    installKill();
    const oversized = '{"token":"' + 'a'.repeat(65_530) + '"}';
    assert.ok(Buffer.byteLength(oversized) > 65_536);
    const res = await world.send(`intent/${route}`, oversized);
    assert.deepEqual(refused(res), STOPPED, `${route} oversized under KILL`);
    assert.equal(typeof res.body.message, 'string');
    assert.equal(preflightCalls, 0, `${route}: zero preflight calls`);
    assert.deepEqual(world.reads, { timeline: 0, row: 0, passive: 0 }, `${route}: zero reads`);
    world.quiet();
    assert.equal(suspendRow().length, 0, `${route}: oversized writes no suspension row`);

    for (const [label, body] of [
      ['wrong token', { token: 'x'.repeat(43) }],
      ['no token', {}],
    ]) {
      const bad = await world.send(`intent/${route}`, body);
      assert.deepEqual([bad.status, bad.body], [res.status, res.body], `${route} ${label} matches`);
      assert.equal(suspendRow().length, 0, `${route} ${label} writes no suspension row`);
    }
    world.unlink();
    const unlinked = await world.send(`intent/${route}`, { token: world.token });
    assert.deepEqual([unlinked.status, unlinked.body], [res.status, res.body], `${route} unlinked matches`);
    assert.equal(suspendRow().length, 0, `${route} unlinked writes no suspension row`);
    world.relink();

    const owned = await world.send(`intent/${route}`, { token: world.token });
    assert.deepEqual([owned.status, owned.body], [res.status, res.body], `${route} owned matches`);
    assert.equal(preflightCalls, 0, `${route}: owned zero preflight calls`);
    world.quiet();
    assert.equal(suspendRow().length, 1, `${route}: owned saves one suspension row`);
  }
});

test('T8: after KILL removal, suspended begin, context, retained stages and automatic start refuse writes_suspended while unsuspended twins succeed', async (t) => {
  // Begin variants: fresh proof, saved body without proof, saved claim without draft.
  for (const [label, save, withProof, expectedActions] of [
    ['fresh proof', null, true, ['agreementBeginAccept', 'agreementIdentity']],
    ['saved body without proof', 'body', false, ['agreementBeginAccept', 'agreementIdentity']],
    ['saved claim without draft', 'claim', false, ['agreementIdentity']],
  ]) {
    const s = await stopStagedWorld(t);
    await s.world.start();
    if (save) { s.world.saveThrough(save); await s.world.start(); }
    const rec = s.world.record();
    await s.suspendPurchase('begin');
    const body = withProof ? s.world.signed.begin() : {};
    const res = await s.world.stage('begin', body);
    assert.deepEqual(refused(res), SUSPENDED, `begin suspended (${label})`);
    assert.equal(s.world.record(), rec);
    assert.equal(s.suspendRow().length, 1);
    s.world.quiet();

    // Unsuspended twin succeeds with the exact expected client actions.
    const u = await stopStagedWorld(t);
    await u.world.start();
    if (save) { u.world.saveThrough(save); await u.world.start(); }
    u.world.forget();
    const ok = await u.world.stage('begin', withProof ? u.world.signed.begin() : {});
    assert.equal(ok.status, 200, `begin unsuspended twin (${label}): ${ok.text}`);
    assert.deepEqual(u.world.actions(), expectedActions, `begin twin actions (${label})`);
  }

  // Context variants: saved challenge+bundle, resolved, verified unknown, and saved plan (retained live context record).
  for (const [label, setup, expectedActions] of [
    ['challenge+bundle', () => {}, ['agreementContextAccept', 'agreementPlan']],
    ['resolved', (w) => w.saveThrough('resolved'), ['agreementPlan']],
    ['verified unknown', (w) => w.write({ protocol: { contextAcceptance: { requestId: 'TEST-ctx' }, delegatedCommandHandoffs: { 'TEST-ctx': { route: DACS_SELLER_HTTP_PATHS.context, stage: 'answered', answerClass: 'unknown', refusal: { status: 503, error: 'seller_unavailable', message: 'x' } } } } }), ['agreementPlan']],
    ['saved plan', (w) => w.saveThrough('planned'), []],
  ]) {
    const s = await stopStagedWorld(t);
    const rec = await s.world.openStage('context');
    setup(s.world);
    await s.suspendPurchase('context');
    const res = await s.world.stage('context');
    assert.deepEqual(refused(res), SUSPENDED, `context suspended (${label})`);
    assert.equal(s.world.record(), rec);
    assert.equal(s.suspendRow().length, 1);
    s.world.quiet();

    const u = await stopStagedWorld(t);
    await u.world.openStage('context');
    setup(u.world);
    u.world.forget();
    const ok = await u.world.stage('context');
    assert.equal(ok.status, 200, `context unsuspended twin (${label}): ${ok.text}`);
    assert.deepEqual(u.world.actions(), expectedActions, `context twin actions (${label})`);
  }

  // Retained non-signature delegation, presentation (expiry report & saved bundle), and sign refuse writes_suspended.
  {
    const s = await stopStagedWorld(t);
    await s.world.start(); s.world.saveThrough('signed'); await s.world.start();
    await s.suspendPurchase('delegation');
    assert.deepEqual(refused(await s.world.stage('delegation')), SUSPENDED, 'delegation reuse suspended');
    s.world.quiet();
  }
  {
    const s = await stopStagedWorld(t);
    await s.world.openStage('presentation');
    await s.suspendPurchase('presentation');
    assert.deepEqual(refused(await s.world.stage('presentation')), SUSPENDED, 'presentation expiry report suspended');
    s.world.quiet();
  }
  {
    const s = await stopStagedWorld(t);
    await s.world.start(); s.world.saveThrough('bundle'); await s.world.start();
    await s.suspendPurchase('presentation');
    assert.deepEqual(refused(await s.world.stage('presentation')), SUSPENDED, 'presentation retained bundle suspended');
    s.world.quiet();
  }
  {
    const s = await stopStagedWorld(t);
    await s.world.start(); s.world.saveThrough('signatures'); await s.world.start();
    await s.suspendPurchase('sign');
    assert.deepEqual(refused(await s.world.stage('sign')), SUSPENDED, 'sign retained submit suspended');
    s.world.quiet();
  }

  // Automatic intent/start (without buyerClick: true) refuses writes_suspended across all retained dispositions, including payload-only (draft -> startPlan === null), failed, and create-recovery; literal buyerClick: true clears once and proceeds.
  const dispositions = [
    ['begin', (w) => w.saveThrough('begin'), 'begin'],
    ['payload-only draft (startPlan === null)', (w) => w.saveThrough('draft'), 'delegation'],
    ['reuse-delegation', (w) => w.saveThrough('signed'), 'delegation'],
    ['pending', (w) => w.saveThrough('bundle'), 'presentation'],
    ['accepted', (w) => w.saveThrough('planned'), 'sign'],
    ['signed', (w) => w.saveThrough('signatures'), 'sign'],
    ['failed', (w) => { w.saveThrough('begin'); w.write({ status: 'agreement_rejected', protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code: 'seller_rate_limited' } } }); }, 'failed'],
    ['create-recovery', (w) => { w.saveThrough('signatures'); w.delivery = CLAIMED_DELIVERY; }, 'recovery'],
  ];
  for (const [label, setup, expectedStage] of dispositions) {
    const s = await stopStagedWorld(t);
    await s.world.start();
    setup(s.world);
    await s.suspendPurchase('start');
    assert.deepEqual(refused(await s.world.start()), SUSPENDED, `auto start refused (${label})`);
    assert.equal(s.suspendRow().length, 1, `row retained (${label})`);
    s.world.quiet();

    const clicked = await s.world.start({ buyerClick: true });
    assert.equal(clicked.status, 200, `buyerClick start clears (${label}): ${clicked.text}`);
    assert.equal(s.world.record().stage, expectedStage, `stage opened (${label})`);
    assert.equal(s.suspendRow().length, 0, `row cleared (${label})`);
  }
});

test('T8 & C2: G10 runStart sends buyerClick: true only on stage 1, clears once on valid buyer click, and cannot clear on wrong token or changed wallet', async (t) => {
  const { world, suspendPurchase, suspendRow } = await stopStagedWorld(t);
  // Populate complete TP-1 terms so buildIntent validates listing anchor, price, rail, domain and termsHash.
  const baseTerms = world.row().terms;
  const fullTerms = {
    ...baseTerms,
    rail: 'demos-native:DEM',
    domain: { rail: 'demos-native:DEM', network: baseTerms.network },
    listing: {
      listingId: world.listing.listingId,
      version: 1,
      contentHash: contentHash(world.listing),
      anchor: { kind: 'storage-program', locator: `stor-${'ab'.repeat(20)}` },
    },
    price: { amount: world.listing.pricing.price.amount, amountOs: String(BigInt(Math.round(Number(world.listing.pricing.price.amount) * 1e9))) },
  };
  world.write({ terms: JSON.stringify(fullTerms), terms_hash: sha256Hex(canonicalize(fullTerms)) });
  const { createAccountService } = await import('../src/accounts.mjs');
  const { createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
  const store = { db: world.db, now: () => world.clock.at };
  world.accounts.walletLinkGeneration = createAccountService(store).walletLinkGeneration;
  createRecoveryRows(store).create({ operationId: world.id, accountId: world.accountId, wallet: world.wallet.address,
    accounts: world.accounts, currentBindingDigest: () => sha256Hex(canonicalize(world.binding)) });
  await suspendPurchase('start');

  // Direct HTTP retry without buyerClick stays suspended.
  assert.deepEqual(refused(await world.start()), SUSPENDED);
  assert.equal(suspendRow().length, 1);

  const recordedPosts = [];
  const makeBoundedJson = (override = {}) => async (url, init) => {
    const route = url.split('/portal/api/purchase/')[1].split('/').slice(1).join('/');
    const parsed = JSON.parse(init.body);
    recordedPosts.push({ route, body: parsed });
    const res = await world.send(route, { ...parsed, ...(route === 'intent/start' ? override : {}) });
    return { status: res.status, json: res.body };
  };
  const makeGate = () => {
    const fence = { id: 'f1' };
    return {
      sameWireProfile,
      tp1IdentityRecord: TP1_IDENTITY_RECORD,
      beginStart: () => fence,
      owned: () => {},
      finish: () => {},
      captureLive: () => () => {},
      noteDelegation: () => {},
      noteChallengeGeneratedAt: () => {},
      noteIdentity: async () => {},
      noteAgreement: async () => {},
      checkChallenge: async () => {},
      checkVetRefs: async () => {},
      async beginProof(_view, { start, submit }) {
        return submit(world.signature(start.resume.message));
      },
      async open(intent) {
        world.points['saved:planned'] = () => {
          const { planned } = world.protocol();
          planned.draft.terms.deadline = planned.draft.generatedAt + intent.agreement.deadlineAfterMs;
          planned.plan.agreementHash = sha256Hex(canonicalize(planned.draft));
          world.write({ protocol: { planned } });
        };
        return intent;
      },
      async signDelegation(_payload, { message, submit }) {
        return { submitted: await submit(world.signature(message)) };
      },
      async signIdentity(_bundle, { message, submit }) {
        return { submitted: await submit(world.signature(message)) };
      },
      async signAgreement(_draft, { submit }) {
        return { submitted: await submit('TEST-agreement') };
      },
    };
  };

  // C2: G10 runStart with wrong token cannot clear suspension row or issue a record.
  await assert.rejects(
    runStart({
      id: world.id, token: 'x'.repeat(43), address: world.wallet.address, gate: makeGate(),
      origin: 'https://plugin.test', sdk: true, boundedJson: makeBoundedJson(), sellerTextLine, now: () => world.clock.at,
    }),
    (err) => err.code === 'not_found',
  );
  assert.equal(suspendRow().length, 1, 'wrong token leaves suspension row');
  assert.equal(world.record(), null, 'wrong token issues no record');

  // C2: G10 runStart with changed wallet cannot clear suspension row or issue a record.
  await assert.rejects(
    runStart({
      id: world.id, token: world.token, address: createEphemeralWallet().address, gate: makeGate(),
      origin: 'https://plugin.test', sdk: true, boundedJson: makeBoundedJson(), sellerTextLine, now: () => world.clock.at,
    }),
    (err) => err.code === 'wrong_wallet',
  );
  assert.equal(suspendRow().length, 1, 'changed wallet leaves suspension row');
  assert.equal(world.record(), null, 'changed wallet issues no record');

  // T8: Valid G10 runStart sends buyerClick: true ONLY on intent/start, clears row, and completes all 6 stages.
  recordedPosts.length = 0;
  const completed = await runStart({
    id: world.id, token: world.token, address: world.wallet.address, gate: makeGate(),
    origin: 'https://plugin.test', sdk: true, boundedJson: makeBoundedJson(), sellerTextLine, now: () => world.clock.at,
  });
  assert.equal(completed.id, world.id);
  assert.equal(completed.delivery?.state, 'issued');
  assert.equal(suspendRow().length, 0, 'valid buyerClick cleared suspension row');
  assert.deepEqual(recordedPosts.map((p) => p.route), ['intent/start', 'intent/begin', 'intent/delegation', 'intent/presentation', 'intent/context', 'wallet-check', 'intent/sign']);
  assert.equal(recordedPosts[0].body.buyerClick, true, 'stage 1 carries literal buyerClick: true');
  for (const post of recordedPosts.slice(1)) {
    assert.equal(Object.hasOwn(post.body, 'buyerClick'), false, `${post.route} must not carry buyerClick`);
    assert.equal(Object.hasOwn(post.body, 'resume'), false, `${post.route} must not carry resume`);
  }
});

test('C2: failed admission on staged Start routes preserves suspension row and never attempts clear', async (t) => {
  const s = await stopStagedWorld(t, { stored: true });
  await s.world.openStage('begin');
  await s.suspendPurchase('start');

  // Static shape faults: malformed buyerClick values, resume: true on start, extra fields/signatures on begin/context -> 0 timeline reads!
  for (const bad of [false, null, 'true', 1, {}]) {
    s.world.forget();
    assert.deepEqual(refused(await s.world.start({ buyerClick: bad })), REFUSED, `malformed buyerClick=${String(bad)}`);
    assert.equal(s.world.reads.timeline, 0, 'no timeline read on static shape fault');
    assert.equal(s.suspendRow().length, 1);
  }
  s.world.forget();
  assert.deepEqual(refused(await s.world.start({ resume: true })), REFUSED, 'legacy resume: true rejected on start');
  assert.equal(s.world.reads.timeline, 0);
  assert.equal(s.suspendRow().length, 1);

  for (const extra of [{ buyerClick: true }, { resume: true }]) {
    s.world.forget();
    assert.deepEqual(refused(await s.world.stage('begin', extra)), REFUSED, `begin rejects ${Object.keys(extra)[0]}`);
    assert.equal(s.world.reads.timeline, 0);
    s.world.forget();
    assert.deepEqual(refused(await s.world.stage('context', extra)), REFUSED, `context rejects ${Object.keys(extra)[0]}`);
    assert.equal(s.world.reads.timeline, 0);
  }
  s.world.forget();
  assert.deepEqual(refused(await s.world.stage('context', { signature: 'A'.repeat(86) })), REFUSED, 'context rejects injected signature');
  assert.equal(s.world.reads.timeline, 0);
  assert.equal(s.suspendRow().length, 1);

  // Row-dependent admission faults while suspended: wrong token, expired handoff, unlink, stale record, missing proof, repeated proof, begin after complete draft, context without prerequisites.
  assert.deepEqual(refused(await s.world.start({ token: 'x'.repeat(43), buyerClick: true })), [404, 'not_found'], 'wrong token');
  const openHandoff = s.world.row().handoffExpiresAt;
  s.world.write({ handoff_expires_at: new Date(s.world.clock.at - 1000).toISOString() });
  assert.deepEqual(refused(await s.world.start({ buyerClick: true })), [404, 'not_found'], 'expired handoff');
  s.world.write({ handoff_expires_at: openHandoff });
  s.world.unlink();
  assert.deepEqual(refused(await s.world.start({ buyerClick: true })), [409, 'wrong_wallet'], 'unlinked wallet');
  s.world.relink();
  assert.deepEqual(refused(await s.world.stage('begin', s.world.signed.begin(), 'stale-id')), REFUSED, 'stale record id');
  assert.deepEqual(refused(await s.world.stage('begin')), REFUSED, 'missing required proof');
  s.world.quiet();
  assert.equal(s.suspendRow().length, 1);

  // Begin after saved body (repeated proof) and after complete draft refuse intent_refused before guard.
  const bDraft = await stopStagedWorld(t);
  await bDraft.world.openStage('begin');
  const bodyProof = bDraft.world.signed.begin();
  bDraft.world.saveThrough('body');
  await bDraft.suspendPurchase('begin');
  assert.deepEqual(refused(await bDraft.world.stage('begin', bodyProof)), REFUSED, 'repeated proof after saved body');
  bDraft.world.saveThrough('draft');
  assert.deepEqual(refused(await bDraft.world.stage('begin')), REFUSED, 'begin after complete draft');
  assert.equal(bDraft.suspendRow().length, 1);
  bDraft.world.quiet();

  // Context without saved prerequisites refuses intent_refused before guard.
  const noCtx = await stopStagedWorld(t);
  await noCtx.world.openStage('context');
  noCtx.world.write({ protocol: { contextChallenge: undefined } });
  await noCtx.suspendPurchase('context');
  assert.deepEqual(refused(await noCtx.world.stage('context')), REFUSED, 'context without challenge answer');
  assert.equal(noCtx.suspendRow().length, 1);
  noCtx.world.quiet();

  // Open unsuspended control: invalid proof still gets SDK bad_signature.
  const open = await stopStagedWorld(t);
  await open.world.openStage('begin');
  assert.deepEqual(refused(await open.world.stage('begin', { buyerProofSignature: 'A'.repeat(86) })), [409, 'bad_signature']);
  assert.equal(open.suspendRow().length, 0);

  // Restart with stored DB: stale record refuses intent_refused, unfinished purchase refuses new Start, suspension row survives.
  const oldId = s.world.intent;
  await s.world.restart();
  assert.equal(s.suspendRow().length, 1, 'suspension row survives restart');
  assert.deepEqual(refused(await s.world.stage('begin', {}, oldId)), REFUSED, 'stale id refused after restart');
  assert.deepEqual(refused(await s.world.start({ buyerClick: true })), REFUSED, 'unfinished purchase refused after restart');
  s.world.quiet();
});

test('C6: late KILL during held Start awaits stops next step and publication, commits one row, and rejects concurrent flight', async (t) => {
  // 1. intent/start with KILL created while admittedBindingFor selector Promise is pending.
  {
    const { world, installKill, removeKill, suspendRow } = await stopStagedWorld(t);
    const gate = world.hold('selector');
    const pending = world.start({ buyerClick: true });
    await gate.reached;
    installKill();
    gate.release();
    assert.deepEqual(refused(await pending), STOPPED, 'start stops after held selector');
    assert.equal(world.selected.length, 1, 'exactly one selector call');
    assert.deepEqual(world.actions(), [], 'zero client calls after stopped selector');
    assert.deepEqual(world.nonces, [], 'zero nonce reads after stopped selector');
    assert.equal(world.record(), null, 'R1 dropped on late stop');
    assert.equal(suspendRow().length, 1, 'one durable suspension row');
    removeKill();
    assert.deepEqual(refused(await world.start()), SUSPENDED, 'automatic start refused after removal');
    assert.equal((await world.start({ buyerClick: true })).status, 200, 'explicit buyerClick clears and runs');
  }

  // 1b. intent/start with KILL created while the wallet nonce is read, after the begin message was saved.
  {
    const { world, installKill, removeKill, suspendRow } = await stopStagedWorld(t);
    const gate = world.hold('nonce');
    const pending = world.start({ buyerClick: true });
    await gate.reached;
    installKill();
    gate.release();
    const answer = await pending;
    assert.deepEqual(refused(answer), STOPPED, 'start stops after the held nonce read');
    assert.equal(answer.body.start, undefined, 'no Start answer is given out');
    assert.deepEqual([world.actions(), world.nonces.length], [['agreementBeginRequest'], 1]);
    assert.equal(world.record(), null, 'the Start record is dropped');
    assert.equal(suspendRow().length, 1, 'one durable suspension row');
    removeKill();
    assert.deepEqual(refused(await world.start()), SUSPENDED, 'automatic start refused after removal');
  }

  // 2. intent/begin with KILL during held agreementBeginAccept, plus concurrent pending-owner refusal.
  {
    const { world, installKill, removeKill, suspendRow } = await stopStagedWorld(t);
    const rec = await world.openStage('begin');
    const proof = world.signed.begin();
    const gate = world.hold('agreementBeginAccept:end');
    const pending = world.stage('begin', proof);
    await gate.reached;
    // Concurrent identical and conflicting POSTs while flight is active get 409 intent_refused with no second dispatch.
    assert.deepEqual(refused(await world.stage('begin', proof)), REFUSED, 'concurrent identical begin refused');
    assert.deepEqual(refused(await world.stage('begin')), REFUSED, 'concurrent conflicting begin refused');
    installKill();
    gate.release();
    assert.deepEqual(refused(await pending), STOPPED, 'begin stops after held agreementBeginAccept');
    assert.deepEqual(world.actions(), ['agreementBeginAccept'], 'zero agreementIdentity after stopped accept');
    assert.equal(world.record(), rec, 'stage did not advance');
    assert.equal(suspendRow().length, 1);
    removeKill();
    assert.deepEqual(refused(await world.stage('begin')), SUSPENDED, 'automatic begin refused after removal');
  }

  // 3. intent/begin with KILL during held agreementIdentity (both after accept and with claim already saved).
  for (const [label, skipAccept] of [['after accept', false], ['with saved claim', true]]) {
    const { world, installKill, suspendRow } = await stopStagedWorld(t);
    await world.start();
    if (skipAccept) { world.saveThrough('claim'); await world.start(); }
    const rec = world.record();
    world.forget();
    const gate = world.hold('agreementIdentity:end');
    const pending = world.stage('begin', skipAccept ? {} : world.signed.begin());
    await gate.reached;
    installKill();
    gate.release();
    const res = await pending;
    assert.deepEqual(refused(res), STOPPED, `begin stops after held identity (${label})`);
    assert.equal(res.body.delegation, undefined, `draft not published (${label})`);
    assert.equal(world.record(), rec, `stage did not advance (${label})`);
    assert.equal(suspendRow().length, 1);
  }

  // 4. intent/context with KILL during held agreementContextAccept, plus concurrent pending-owner refusal.
  {
    const { world, installKill, removeKill, suspendRow } = await stopStagedWorld(t);
    const rec = await world.openStage('context');
    const gate = world.hold('agreementContextAccept:end');
    const pending = world.stage('context');
    await gate.reached;
    assert.deepEqual(refused(await world.stage('context')), REFUSED, 'concurrent context refused');
    installKill();
    gate.release();
    assert.deepEqual(refused(await pending), STOPPED, 'context stops after held accept');
    assert.deepEqual(world.actions(), ['agreementContextAccept'], 'zero agreementPlan after stopped context');
    assert.equal(world.record(), rec, 'stage did not advance');
    assert.equal(suspendRow().length, 1);
    removeKill();
    assert.deepEqual(refused(await world.stage('context')), SUSPENDED, 'automatic context refused after removal');
  }

  // 5. intent/context with KILL during held agreementPlan (both after accept and with resolved already saved).
  for (const [label, skipAccept] of [['after accept', false], ['with saved resolution', true]]) {
    const { world, installKill, suspendRow } = await stopStagedWorld(t);
    const rec = await world.openStage('context');
    if (skipAccept) world.saveThrough('resolved');
    world.forget();
    const gate = world.hold('agreementPlan:end');
    const pending = world.stage('context');
    await gate.reached;
    installKill();
    gate.release();
    const res = await pending;
    assert.deepEqual(refused(res), STOPPED, `context stops after held plan (${label})`);
    assert.equal(res.body.agreement, undefined, `plan not published (${label})`);
    assert.equal(world.record(), rec, `stage did not advance (${label})`);
    assert.equal(suspendRow().length, 1);
  }
});

test('C6: a stop file that appears at any later check of a staged Start route and stays, or a pause another request saves while the route waits, refuses the request, which asks nothing further and leaves one pause', async (t) => {
  // One request of `stage` with its stop checks counted. The stop file appears at check number `at`; 0 leaves it out. With `wait`,
  // another request meets a stop that is gone again and saves the pause while this one waits at that point.
  const request = async (stage, { at = 0, wait = null } = {}) => {
    let armed = false, checks = 0, atStop = null;
    const asked = () => [s.world.actions(), s.world.selected.length, s.world.nonces.length];
    const s = await stopStagedWorld(t, {
      stopWrap: (raw, dir) => () => { if (armed && (checks += 1) === at) { writeFileSync(join(dir, 'KILL'), ''); atStop = asked(); } return raw(); },
    });
    const record = stage === 'start' ? null : await s.world.openStage(stage);
    if (wait) s.world.points[wait] = () => { s.guard().commitObservation({ operationId: s.world.id, route: 'intent/start' }); atStop = asked(); };
    armed = true;
    const answer = await (stage === 'start' ? s.world.start({ buyerClick: true }) : s.world.stage(stage, s.world.signed[stage]()));
    armed = false;
    return { world: s.world, suspendRow: s.suspendRow, answer, checks, atStop, asked: asked(), record };
  };
  for (const stage of ROUTES) {
    const dry = await request(stage), steps = dry.world.actions().map((action) => `${action}:end`);
    assert.equal(dry.answer.status, 200, `${stage}: ${dry.answer.text}`);
    assert.ok(dry.checks >= 4 && steps.length > 0, `${stage}: ${dry.checks} checks, waits for ${steps}`);
    const cases = (stage === 'start' ? ['selector', ...steps, 'nonce'] : steps).map((wait) => [`pause during ${wait}`, { wait }, SUSPENDED]);
    for (let at = 2; at <= dry.checks; at += 1) cases.push([`stop at check ${at} of ${dry.checks}`, { at }, STOPPED]);
    for (const [name, change, refusal] of cases) {
      const { world, suspendRow, answer, atStop, asked, record } = await request(stage, change), label = `${stage}, ${name}`;
      assert.deepEqual(refused(answer), refusal, label);
      assert.deepEqual(asked, atStop, `${label}: no client step, session or nonce read after it`);
      assert.deepEqual(Object.keys(answer.body).filter((member) => !['error', 'message', 'details'].includes(member)), [], `${label}: nothing to sign is given out`);
      assert.deepEqual([suspendRow().length, world.record()], [1, record], `${label}: one pause, and no step opens`);
    }
  }
});

test('C2: an ended purchase and changed terms refuse each staged Start route while the purchase is paused, and the pause stays', async (t) => {
  for (const [name, change] of [['an ended purchase', { status: 'cancelled' }], ['changed terms', { terms_hash: 'ab'.repeat(32) }]]) {
    for (const [stage] of LATER_ROUTES) {
      const s = await stopStagedWorld(t), record = await s.world.openStage(stage), body = s.world.signed[stage]();
      await s.suspendPurchase(stage);
      s.world.write(change);
      assert.deepEqual(refused(await s.world.stage(stage, body)), REFUSED, `${stage}: ${name}`);
      s.world.quiet();
      assert.deepEqual([s.suspendRow().length, s.world.record()], [1, record], `${stage}: ${name}`);
    }
    // A clicked Start meets the change when it reads the purchase again after its first wait.
    const s = await stopStagedWorld(t);
    await s.suspendPurchase('start');
    s.world.points.selector = () => s.world.write(change);
    assert.deepEqual(refused(await s.world.start({ buyerClick: true })), REFUSED, `start: ${name}`);
    assert.deepEqual([s.world.actions(), s.world.nonces, s.suspendRow().length, s.world.record()], [[], [], 1, null], `start: ${name}`);
  }
});

test('a clicked Start removes a saved pause only when accepted, and keeps it on refusal or mid-request stop', async (t) => {
  // 1. intent/start with buyerClick: true: refused by client error during prepareStart keeps pause row; accepted removes it.
  {
    const s = await stopStagedWorld(t);
    await s.suspendPurchase('start');
    s.world.points['agreementBeginRequest:entry'] = () => { throw new OperationError('purchase_path_held', 'held'); };
    assert.deepEqual(refused(await s.world.start({ buyerClick: true })), [409, 'purchase_path_held']);
    assert.equal(s.suspendRow().length, 1, 'refused intent/start keeps pause row');
    assert.deepEqual(refused(await s.world.start()), SUSPENDED, 'automatic intent/start still suspended');
    delete s.world.points['agreementBeginRequest:entry'];
    assert.equal((await s.world.start({ buyerClick: true })).status, 200);
    assert.equal(s.suspendRow().length, 0, 'accepted intent/start removes pause row');
  }

  // 2. A stop seen during the client call or the nonce read keeps the pause row, even if it is gone again before the answer.
  for (const point of ['agreementBeginRequest:end', 'nonce']) {
    const s = await stopStagedWorld(t);
    await s.suspendPurchase('start');
    s.world.points[point] = () => { s.installKill(); s.guard().stoppedNow(); s.removeKill(); };
    assert.equal((await s.world.start({ buyerClick: true })).status, 200, `mid-request stop pulse at ${point}`);
    assert.equal(s.suspendRow().length, 1, `mid-request stop pulse at ${point} keeps pause row`);
    assert.deepEqual(refused(await s.world.start()), SUSPENDED, `mid-request stop pulse at ${point} keeps automatic refused`);
  }
});

const LATER_ROUTES = [['begin', 'agreementBeginAccept'], ['delegation', 'agreementDelegation'], ['presentation', 'agreementIdentityAccept'],
  ['context', 'agreementContextAccept'], ['sign', 'agreementSubmit']];

test('only a click on Start lifts a pause: the five later routes refuse writes_suspended also with a fresh signature, and the click goes on from there', async (t) => {
  for (const [stage, action] of LATER_ROUTES) {
    const s = await stopStagedWorld(t), record = await s.world.openStage(stage);
    await s.suspendPurchase(stage);
    const fresh = s.world.signed[stage](), before = s.world.rowText();
    for (const again of ['first', 'second']) assert.deepEqual(refused(await s.world.stage(stage, fresh)), SUSPENDED, `${stage}, ${again} request`);
    s.world.quiet();
    assert.deepEqual([s.suspendRow().length, s.world.record(), s.world.rowText()], [1, record, before], `${stage}: the pause, the open step and the purchase stay`);

    assert.equal((await s.world.start({ buyerClick: true })).status, 200, `${stage}: the click`);
    assert.equal(s.suspendRow().length, 0, `${stage}: the click lifts the pause`);
    // A Start with a saved challenge first repeats the delegation step, which takes no signature then.
    if (stage === 'presentation') assert.equal((await s.world.stage('delegation')).status, 200);
    s.world.forget();
    assert.equal((await s.world.stage(stage, fresh)).status, 200, `${stage}: goes on after the click`);
    assert.equal(s.world.actions()[0], action);
  }
});

test('a pause that another request saves while a signed step runs refuses that step, keeps what the client saved and waits for a click', async (t) => {
  for (const [stage, action] of LATER_ROUTES) {
    const s = await stopStagedWorld(t), record = await s.world.openStage(stage);
    s.world.points[`${action}:end`] = () => { s.guard().commitObservation({ operationId: s.world.id, route: 'view', cause: 'stopped' }); };
    assert.deepEqual(refused(await s.world.stage(stage, s.world.signed[stage]())), SUSPENDED, stage);
    assert.deepEqual(s.world.actions(), [action], `${stage}: no further client call`);
    assert.deepEqual([s.suspendRow().length, s.world.record()], [1, record], `${stage}: the pause stays and the step does not advance`);
    delete s.world.points[`${action}:end`];

    const clicked = await s.world.start({ buyerClick: true });
    assert.equal(clicked.status, 200, `${stage}: ${clicked.text}`);
    assert.equal(s.suspendRow().length, 0);
    // The client saved the signature of the refused step, so the next Start opens a step that does not ask for it again.
    const { resume } = clicked.body.start, asks = { begin: resume?.needsProof === true, delegation: resume === null, presentation: resume?.next === 'presentation', context: false, sign: resume?.kind === 'accepted' };
    assert.equal(asks[stage], false, `${stage}: no second signature`);
  }

  // The same when the client call of the signed step fails.
  const s = await stopStagedWorld(t);
  await s.world.openStage('begin');
  s.world.points['agreementBeginAccept:entry'] = () => {
    s.guard().commitObservation({ operationId: s.world.id, route: 'view', cause: 'stopped' });
    throw new OperationError('seller_unavailable', 'TEST');
  };
  assert.deepEqual(refused(await s.world.stage('begin', s.world.signed.begin())), SUSPENDED, 'a failed client call');
  assert.equal(s.suspendRow().length, 1);
});

test('a replaced or late request that meets the stop file still saves the pause', async (t) => {
  // A Start that waits for the session selector or the nonce while a newer Start replaces it.
  for (const point of ['selector', 'nonce']) {
    const s = await stopStagedWorld(t), gate = s.world.hold(point), late = s.world.start({ buyerClick: true });
    await gate.reached;
    delete s.world.points[point];
    assert.equal((await s.world.start({ buyerClick: true })).status, 200, `the newer Start (${point})`);
    s.installKill();
    gate.release();
    assert.deepEqual(refused(await late), STOPPED, `the replaced Start (${point})`);
    assert.equal(s.suspendRow().length, 1, `the replaced Start saves the pause (${point})`);
  }

  // A signed step whose Start was replaced during its client call, whether that call answers or fails: only a Start of a purchase that is over replaces it.
  for (const fails of [false, true]) {
    const s = await stopStagedWorld(t);
    await s.world.openStage('delegation');
    const gate = s.world.hold('agreementDelegation:end'), take = s.world.points['agreementDelegation:end'];
    s.world.points['agreementDelegation:end'] = async () => { await take(); if (fails) throw new OperationError('seller_unavailable', 'TEST'); };
    const late = s.world.stage('delegation', s.world.signed.delegation());
    await gate.reached;
    assert.deepEqual(refused(await s.world.start({ buyerClick: true })), REFUSED, 'the purchase is open');
    s.world.write({ status: 'agreement_rejected', protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', code: 'seller_rate_limited' } } });
    assert.equal((await s.world.start({ buyerClick: true })).status, 200, 'the newer Start');
    s.installKill();
    gate.release();
    assert.deepEqual(refused(await late), STOPPED, `the replaced step, call fails: ${fails}`);
    assert.equal(s.suspendRow().length, 1, `the replaced step saves the pause, call fails: ${fails}`);
  }

  // The stop file appears after the first check of a request, so the route itself meets it.
  const arriving = async () => {
    let open = 0;
    const s = await stopStagedWorld(t, { stopWrap: (raw) => () => (open > 0 ? (open -= 1, false) : raw()) });
    return { ...s, async meet(send) { s.installKill(); open = 1; const answer = await send(); assert.equal(open, 0); return answer; } };
  };
  for (const [stage] of LATER_ROUTES) {
    const s = await arriving();
    await s.world.openStage(stage);
    assert.deepEqual(refused(await s.meet(() => s.world.stage(stage, { token: 'x'.repeat(43) }, 'stale-id'))), [404, 'not_found'], `${stage}: a foreign token`);
    assert.equal(s.suspendRow().length, 0, `${stage}: a foreign token saves nothing`);
    assert.deepEqual(refused(await s.meet(() => s.world.stage(stage, {}, 'stale-id'))), STOPPED, `${stage}: a replaced Start`);
    assert.equal(s.suspendRow().length, 1, `${stage}: a replaced Start saves the pause`);
    s.world.quiet();
  }
  const s = await arriving();
  s.world.write({ expires_at: new Date(s.world.clock.at - 1).toISOString() });
  assert.deepEqual(refused(await s.meet(() => s.world.start({ buyerClick: true }))), STOPPED, 'a Start after the purchase ran out');
  assert.equal(s.suspendRow().length, 1);
  s.world.quiet();
});

test('a Start refuses while the client holds a suspension of its own, names the button that lifts it, and keeps the pause', async (t) => {
  const suspension = { id: '5d1f0f5e-0000-4000-8000-000000000001', cause: 'writes_stopped', path: '/dacs/v1/sessions/begin', at: '2026-01-01T00:00:00.000Z' };
  const page = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
  for (const paused of [true, false]) {
    const s = await stopStagedWorld(t), record = await s.world.openStage('begin');
    if (paused) await s.suspendPurchase('begin');
    s.world.write({ protocol: { sellerSuspension: suspension } });
    const answer = await s.world.start({ buyerClick: true });
    assert.deepEqual(refused(answer), [409, 'seller_suspended'], `paused: ${paused}`);
    const [, button] = /“([^”]+)”/.exec(answer.body.message);
    assert.ok(page.includes(`action('${button}'`), 'the sentence names a button of the page');
    assert.deepEqual(refused(await s.world.start()), paused ? SUSPENDED : [409, 'seller_suspended'], 'a Start without a click is refused too');
    s.world.quiet();
    assert.deepEqual([s.suspendRow().length, s.world.record()], [paused ? 1 : 0, record], 'the pause and the older Start stay');

    s.world.write({ protocol: { sellerSuspension: undefined } });
    assert.equal((await s.world.start({ buyerClick: true })).status, 200);
    assert.equal(s.suspendRow().length, 0);
  }

  // One that is saved while the Start waits is seen before the answer.
  const s = await stopStagedWorld(t);
  s.world.points.nonce = () => s.world.write({ protocol: { sellerSuspension: suspension } });
  assert.deepEqual(refused(await s.world.start({ buyerClick: true })), [409, 'seller_suspended']);
  assert.equal(s.world.record(), null);

  // A purchase whose Agreement request a wallet fetched asks the seller for nothing here: its Start still reaches the recovery.
  const claimed = await stopStagedWorld(t);
  await claimed.world.start();
  claimed.world.saveThrough('signatures');
  claimed.world.delivery = CLAIMED_DELIVERY;
  claimed.world.write({ protocol: { sellerSuspension: suspension } });
  assert.equal((await claimed.world.start({ buyerClick: true })).body.start?.resume.kind, 'create-recovery');
});

// Every wait of a clicked Start before its answer, with the client steps made by then and the nonce reads.
const START_WAITS = [['selector', [], 0], ['agreementBeginRequest:end', ['agreementBeginRequest'], 0], ['nonce', ['agreementBeginRequest'], 1]];

test('a clicked Start that waits while another request of the buyer saves a pause answers writes_suspended, asks nothing further, and the next click goes on', async (t) => {
  for (const paused of [false, true]) for (const [point, actions, nonces] of START_WAITS) {
    const label = `${point}, an older pause: ${paused}`, s = await stopStagedWorld(t);
    if (paused) await s.suspendPurchase('start');
    const gate = s.world.hold(point), pending = s.world.start({ buyerClick: true });
    await gate.reached;
    s.installKill();
    assert.deepEqual(refused(await s.world.send('intent/begin', { token: s.world.token })), STOPPED, `${label}: the other request`);
    s.removeKill();
    gate.release();
    const answer = await pending;
    assert.deepEqual(refused(answer), SUSPENDED, label);
    assert.deepEqual([s.world.actions(), s.world.nonces.length], [actions, nonces], `${label}: no further client or node call`);
    assert.deepEqual([s.world.record(), s.suspendRow().length], [null, 1], `${label}: no open Start, and the pause stays`);

    delete s.world.points[point];
    const automatic = await s.world.start();
    assert.deepEqual([answer.status, answer.body], [automatic.status, automatic.body], `${label}: the answer of a paused purchase`);
    assert.equal((await s.world.start({ buyerClick: true })).status, 200, `${label}: the next click`);
    assert.equal(s.suspendRow().length, 0, `${label}: the next click lifts the pause`);
  }

  // The same when the begin step itself fails.
  const s = await stopStagedWorld(t);
  s.world.points['agreementBeginRequest:entry'] = () => {
    s.guard().commitObservation({ operationId: s.world.id, route: 'view', cause: 'stopped' });
    throw new OperationError('seller_unavailable', 'TEST');
  };
  assert.deepEqual(refused(await s.world.start({ buyerClick: true })), SUSPENDED, 'a failed begin step');
  assert.deepEqual([s.world.nonces.length, s.suspendRow().length], [0, 1]);
});

// Codes this server has a meaning of its own for, a name every object has, a code that is no plain one, and none.
const OWN_CODES = ['writes_stopped', 'plan_in_progress', 'agreement_context_held', 'session_gone_reapprove', 'writes_suspended'];
const SELLER_CODES = [...OWN_CODES, 'constructor', 'An odd code!', undefined];
const START_CALLS = [['start', 'agreementBeginRequest'], ['begin', 'agreementBeginAccept'], ['begin', 'agreementIdentity'], ['delegation', 'agreementDelegation'],
  ['presentation', 'agreementIdentityAccept'], ['context', 'agreementContextAccept'], ['context', 'agreementPlan'], ['sign', 'agreementSubmit']];
const sellerAnswer = (code, details) => ({ error: 'seller_refused', message: details ? 'the seller did not accept this request' : 'the seller refused this request', ...(/^[a-z0-9_]+$/.test(code ?? '!') ? { cause: code } : {}), ...(details ? { details } : {}) });
const askStage = (world, stage) => (stage === 'start' ? world.start({ buyerClick: true }) : world.stage(stage, world.signed[stage]()));

test("a seller's refusal at each Start step is answered as the seller's, never as unfinished, moves nothing and saves no pause, and this server's own error with the same code answers as before", async (t) => {
  for (const [stage, action] of START_CALLS) {
    const run = async (error) => {
      const { world, suspendRow } = await stopStagedWorld(t), record = stage === 'start' ? null : await world.openStage(stage);
      world.fail(`${action}:entry`, error);
      const { status, body } = await askStage(world, stage);
      assert.equal(world.record(), record, `${action} ${error.code}: no step moved`);
      const ownStop = error.code === 'writes_stopped' && !error.details;
      assert.deepEqual([world.actions().filter((name) => name === action).length, suspendRow().map(row => [row.cause, row.route, row.operation_id])],
        [1, ownStop ? [['writes_stopped', 'intent/' + stage, world.id]] : []], action);
      if (ownStop && stage !== 'start') assert.deepEqual(body.details, { operationId: world.id, route: 'intent/' + stage });
      return [status, body];
    };
    for (const code of SELLER_CODES) assert.deepEqual(await run(new OperationError(code, 'TEST seller text', { status: 403 })), [409, sellerAnswer(code, { status: 403 })], `${action} ${code}: the seller's`);
    for (const code of OWN_CODES) {
      const waits = stage !== 'start' && { plan_in_progress: 'plan_in_progress', agreement_context_held: 'context_attempt_pending' }[code];
      const answer = await run(new OperationError(code, 'TEST'));
      if (stage !== 'start' && code === 'writes_stopped') {
        assert.deepEqual(answer, [409, { error: 'writes_suspended', message: 'this purchase was paused while writes were stopped; open it and continue', details: answer[1].details }]);
        continue;
      }
      assert.deepEqual(answer, waits ? [202, { error: waits, message: 'this step has not finished; ask again without a new signature' }] : [409, { error: code, message: 'TEST' }], `${action} ${code}: this server's`);
    }
  }
});

test("a refusal the seller gave to an earlier step is answered as the seller's by that step and by a new Start, and saved steps that do not fit together answer as before", async (t) => {
  const refusals = {
    begin: ({ sessionBegin }, refusal) => ({ sessionBegin: { ...sessionBegin, refusal } }),
    delegation: ({ sessionDelegation }, refusal) => ({ sessionDelegation: { ...sessionDelegation, bootstrapRefusal: refusal } }),
    presentation: ({ sessionDelegation }, refusal) => ({ sessionDelegation: { ...sessionDelegation, identityRefusal: refusal } }),
    context: (_p, refusal) => ({ contextAcceptance: { requestId: 'TEST-context' }, delegatedCommandHandoffs: { 'TEST-context': { route: DACS_SELLER_HTTP_PATHS.context, stage: 'answered', answerClass: 'definite', refusal } } }),
  };
  for (const [stage, refuse] of Object.entries(refusals)) for (const code of [...SELLER_CODES.filter(Boolean), 'bootstrap_disposition_invalid']) {
    const { world, suspendRow } = await stopStagedWorld(t);
    await world.openStage(stage);
    world.write({ protocol: refuse(world.protocol(), { status: 403, error: code, message: 'TEST seller text' }) });
    for (const again of ['its step', 'a new Start']) {
      const { status, body } = again === 'its step' ? await world.stage(stage) : await world.start({ buyerClick: true });
      assert.deepEqual([status, body, world.actions(), suspendRow()], [409, sellerAnswer(code), [], []], `${stage} ${code}: ${again}`);
    }
  }
  const { world } = await stopStagedWorld(t);
  await world.openStage('begin');
  world.write({ protocol: { sessionBegin: { ...world.protocol().sessionBegin, requestId: 'TEST-other' } } });
  assert.deepEqual(refused(await world.stage('begin')), REFUSED);
  assert.deepEqual(refused(await world.start()), [409, 'bootstrap_disposition_invalid']);
});

test("a seller's refusal that ends the session at the plan step is answered as the seller's, and a plan that still runs or an end by the client itself answers as before", async (t) => {
  const planned = async (end, error) => {
    const { world, suspendRow } = await stopStagedWorld(t, { routerOptions: { operations: { getByHandoff: (...args) => world.ops.getByHandoff(...args) } } });
    await world.openStage('context');
    world.points['agreementPlan:entry'] = () => {
      const reason = end.local ? error.message : `${end.code}: TEST seller text`;
      const attempt = { at: new Date(world.clock.at).toISOString(), step: 'agreement-context', outcome: 'rejected', reason };
      world.write({ protocol: { stage: 'bootstrap-failed', bootstrapEnd: { kind: 'failed-bootstrap', ...end }, attempts: [attempt] }, status: 'agreement_rejected' });
      throw error;
    };
    const { status, body } = await world.stage('context');
    assert.deepEqual(suspendRow(), [], error.code);
    return [status, body];
  };
  for (const code of SELLER_CODES.filter(Boolean)) assert.deepEqual(await planned({ code, status: 429 }, new OperationError(code, `${code}: TEST seller text`)), [409, sellerAnswer(code)], code);
  assert.deepEqual(await planned({ code: 'seller_rate_limited', status: 429 }, new OperationError('plan_in_progress', 'TEST')), [202, { error: 'plan_in_progress', message: 'this step has not finished; ask again without a new signature' }]);
  assert.deepEqual(await planned({ code: 'context_challenge_expired', local: true }, new OperationError('context_challenge_expired', 'TEST')), [409, { error: 'context_challenge_expired', message: 'TEST' }]);
});

test('a stop and a pause that belong to another purchase leave a waiting Start click as it is', async (t) => {
  for (const stop of [false, true]) for (const [point] of START_WAITS) {
    const label = `${point}, with a stop: ${stop}`, s = await stopStagedWorld(t), { terms, termsHash, expiresAt } = s.world.row();
    const { operation: other } = s.world.ops.createIdempotent({ accountId: s.world.accountId, kind: 'purchase', idempotencyKey: 'TEST-other', request: {}, status: 'agreement_pending', terms, termsHash, expiresAt, state: {} });
    await s.suspendPurchase('start');
    const gate = s.world.hold(point), pending = s.world.start({ buyerClick: true });
    await gate.reached;
    if (stop) s.installKill();
    if (stop) assert.throws(() => s.guard().afterAuthorization({ operationId: other.id, route: 'view' }), { code: 'writes_stopped' });
    else s.guard().commitObservation({ operationId: other.id, route: 'view', cause: 'stopped' });
    s.removeKill();
    gate.release();
    assert.equal((await pending).status, 200, label);
    assert.equal(s.guard().isSuspended(other.id), true, `${label}: the other purchase is paused`);
    // A stop that was seen while the click ran keeps an older pause; a pause of another purchase does not.
    assert.equal(s.suspendRow().length, stop ? 1 : 0, label);
  }
});

test('a request that joins a running delegation step runs its own stop check before answering', async (t) => {
  const joinDelegation = async ({ stopAt = 0, pauseAt = 0 } = {}) => {
    let armed = false, checks = 0;
    const s = await stopStagedWorld(t, {
      stopWrap: (raw, dir) => () => {
        if (armed) {
          checks += 1;
          if (checks === stopAt) writeFileSync(join(dir, 'KILL'), '');
          if (checks === pauseAt) s.guard().commitObservation({ operationId: s.world.id, route: 'view', cause: 'stopped' });
        }
        return raw();
      },
    });
    await s.world.openStage('delegation');
    const sig = s.world.signed.delegation();
    const gate = s.world.hold('agreementDelegation:end');
    armed = true;
    const first = s.world.stage('delegation', sig);
    await gate.reached;
    const beforeJoin = checks;
    const joined = s.world.stage('delegation', sig);
    await until(() => checks >= beforeJoin + 2, 'joined delegation request reached flight wait');
    gate.release();
    const [firstAnswer, joinedAnswer] = await Promise.all([first, joined]);
    armed = false;
    return { world: s.world, suspendRow: s.suspendRow, firstAnswer, joinedAnswer, checks, beforeJoin };
  };

  // Dry run: both requests share one delegation call and receive the same answer.
  const dry = await joinDelegation();
  assert.equal(dry.firstAnswer.status, 200, dry.firstAnswer.text);
  assert.equal(dry.joinedAnswer.status, 200, dry.joinedAnswer.text);
  assert.deepEqual(dry.joinedAnswer.body, dry.firstAnswer.body);
  assert.deepEqual(dry.world.actions(), ['agreementDelegation']);

  // A pause saved after the first request settles refuses the joined request at its final stop check.
  const landedCheck = dry.beforeJoin + 5, finalCheck = dry.beforeJoin + 6;
  const paused = await joinDelegation({ pauseAt: landedCheck });
  assert.equal(paused.firstAnswer.status, 200, paused.firstAnswer.text);
  assert.deepEqual(refused(paused.joinedAnswer), SUSPENDED, 'joined request refuses writes_suspended when paused before answering');
  assert.notEqual(paused.joinedAnswer.body.message, paused.firstAnswer.body.message);
  assert.deepEqual(Object.keys(paused.joinedAnswer.body).filter((k) => !['error', 'message', 'details'].includes(k)), []);
  assert.deepEqual(paused.world.actions(), ['agreementDelegation']);
  assert.equal(paused.suspendRow().length, 1);

  // A stop file appearing at the joined request's final stop check refuses only the joined request and saves a pause.
  const stopped = await joinDelegation({ stopAt: finalCheck });
  assert.equal(stopped.firstAnswer.status, 200, stopped.firstAnswer.text);
  assert.deepEqual(refused(stopped.joinedAnswer), STOPPED, 'joined request refuses writes_stopped at final stop check');
  assert.notEqual(stopped.joinedAnswer.body.message, stopped.firstAnswer.body.message);
  assert.deepEqual(Object.keys(stopped.joinedAnswer.body).filter((k) => !['error', 'message', 'details'].includes(k)), []);
  assert.deepEqual(stopped.world.actions(), ['agreementDelegation']);
  assert.equal(stopped.suspendRow().length, 1);
});
