import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import express from 'express';
import { transaction } from '../src/store/database.mjs';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import * as seller from '../src/mcp/seller-content.mjs';
import * as saved from '../src/portal/saved-state-view.mjs';
import { renderPurchasedReport, reportFromResult } from '../public/portal/purchased-report.mjs';
import { freshFetch } from './helpers/hostile-text.mjs';
import { memoryAnchorJournal } from './helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { fakeDocument } from './helpers/portal-auto-dom.mjs';
import { modelReport, UNSAFE } from './helpers/model-report.mjs';

// The inventory lists what every route can answer, so it looks behind the purchase hold, which this fixture lifts first; purchase-hold.test.mjs covers the hold itself.
const { NONCE, refusal, refused, stagedWorld } = await import('./helpers/staged-start-world.mjs');
const { SURFACES, HOSTILE, classify, discoverSurfaces, scanInventory, unmatchedRoutes, walkRoutes, worlds, purchaseTools, purchasePath } = await import('./helpers/output-surfaces.mjs');
const { deliveryWorld, serveDelivery, signedHistory, SIGNED_HASH } = await import('./helpers/create-delivery-world.mjs');
const { spentProof } = await import('./helpers/spent-proof.mjs');
const { mountEvidence, retireSpy, seedNeverSigned } = await import('./helpers/create-evidence-world.mjs');

const server = 'src/mcp/server.mjs', routes = 'src/portal/routes.mjs', create = 'src/portal/agreement-create-routes.mjs';
const child = Boolean(process.env.OUTPUT_INVENTORY_CHILD);

let ran;
/** Runs every composition once for all the tests below: the routes it mounted, the tools it registered and the answers it gave. */
function run() {
  ran ??= (async () => {
    const observed = new Set(), reached = new Set(), tools = new Set();
    const byId = new Map(SURFACES.map(row => [row.id, new Set([...row.fields, ...row.fixed])]));
    const mounted = await worlds(async world => {
      const found = discoverSurfaces(world);
      await world.drive();
      if (!child && world.name === 'default') {
        const passive = execFileSync(process.execPath, [fileURLToPath(new URL('./helpers/held-report-view.mjs', import.meta.url))], { timeout: 60000, encoding: 'utf8' });
        const answers = passive.split('\n').filter(line => line.startsWith('HELD_REPORT '));
        assert.equal(answers.length, 1);
        for (const label of JSON.parse(answers[0].slice('HELD_REPORT '.length))) reached.add(label);
        const expiredPauses = await world.shapes();
        const pauses = () => [...world.reached].filter(id => id.includes('walletHeld'));
        assert.equal(pauses().length, 0, 'expired pauses have their own fixtures');
        const checked = await expiredPauses();
        assert.equal(pauses().length, checked, 'one request per distinct expired pause');
      }
      for (const shape of world.reached) reached.add(shape);
      for (const name of Object.keys(world.tools ?? {})) tools.add(name);
      for (const { id, field } of found) {
        assert.ok(byId.has(id) && (!field || byId.get(id).has(field)), id + (field ? '#' + field : ''));
        observed.add(id);
      }
    });
    return { observed, reached, tools, mounted };
  })();
  return ran;
}
/** What the inventory says first about the source with one edit in it. */
const edited = (file, find, replace) => scanInventory({ edits: [{ file, find, replace }] }).problems[0];

const { checkMirror } = await import('./helpers/output-mirror.mjs');

test('the inventory lists every retained surface that can carry outside text and fails when a surface is added without a row', async () => {
  const { observed } = await run();
  for (const row of SURFACES) if (row.status === 'live') assert.ok(observed.has(row.id), row.id);
  if (child) return;
  for (const find of ['missing literal', 'const ']) {
    await assert.rejects(checkMirror([{ file: server, find, replace: '' }]), { message: 'mirror_edit_not_unique' });
  }
  const mutants = [
    ['public/portal-intent/create-stage.mjs', "kind: 'recovery', answer, code,", "kind: 'recovery', echo: 'extra', answer, code,", 'unclassified: page:recovery-answer#echo'],
    [server, 'error: code, message: rendered', 'error: code, message: rendered, hint: message', 'mcp:failure#hint'],
    [server, '...(cause ? { cause } : {}),', '', 'mcp:failure#cause'],
    [routes, '\n    delivery: deliveryView(operation.id)', "\n    sellerNote: 'outside', delivery: deliveryView(operation.id)", 'portal:POST ' + purchasePath + '/view#answer.sellerNote'],
    [routes, '{poll:{pending:polled.pending,afterMs:1000},', '{echo:req.body.echo,poll:{pending:polled.pending,afterMs:1000},', 'portal:POST ' + purchasePath + '/protocol/recheck#answer.echo'],
    [routes, '...body, ...(error.details', '...body, echo: error.message, ...(error.details', 'portal:error-body#error.echo'],
    [routes, 'return purchaseView(current, { ...ended, ...notSent(current, read) }, identity, read.operation.status, shown);', 'if (req.body.echo) return res.status(202).json({ echo: req.body.echo }); return purchaseView(current, { ...ended, ...notSent(current, read) }, identity, read.operation.status, shown);', 'branch:POST ' + purchasePath + '/view#' + '202-echo'],
    [routes, '{ details: savedField(error.details) }', "{ details: { ...savedField(error.details), sellerInstruction: 'outside' } }", 'unclassified: portal:error-body#error.details.sellerInstruction'],
  ];
  await checkMirror([]);
  for (const [file, find, replace, diagnostic] of mutants) await checkMirror([{ file, find, replace }], diagnostic);
});

test('a signing revision in a purchase view must be positive and match the saved protocol revision', () => {
  const view = agreementSigningRevision => classify([], 'portal:POST ' + purchasePath + '/view',
    { agreementSigningRevision, evidence: { protocol: { revision: 7 } } }, 'answer');
  view(7);
  for (const bad of [HOSTILE.instruction, -1, 0, 0.1, null, 8]) assert.throws(() => view(bad), /agreementSigningRevision/);
});

test('purchase clocks and link flags have checked values in every view', () => {
  const view = (field, value) => classify([], 'portal:POST ' + purchasePath + '/view', { [field]: value }, 'answer');
  view('serverNow', 1000);
  for (const bad of [HOSTILE.instruction, -1, 0.1, null]) assert.throws(() => view('serverNow', bad), /serverNow/);
  for (const field of ['linkReadbackOnly', 'linkChanged', 'recoveryHeld']) {
    view(field, true);
    for (const bad of [HOSTILE.instruction, false, 1]) assert.throws(() => view(field, bad), /expected true/);
  }
  const closed = linkClosed => classify([], 'portal:POST ' + purchasePath + '/protocol/recheck', { linkClosed }, 'answer');
  closed(true);
  assert.throws(() => closed(HOSTILE.instruction), /expected true/);
});

test('purchase answers reserve the payment review for fixed text', async () => {
  const view = 'portal:POST ' + purchasePath + '/view';
  const review = 'A payment was found for purchase pur_example and needs to be checked. Do not pay again.';
  await worlds(async world => {
    world.fixture.shown = { status: world.operation.status, paymentReview: HOSTILE.instruction };
    const body = await world.post('view');
    assert.equal(body.paymentReview, HOSTILE.instruction);
    assert.throws(() => classify([], view, body, 'answer'), /unclassified: .*#answer\.paymentReview$/);
  }, ['default']);
  for (const row of SURFACES.filter(row => row.id.startsWith('portal:POST ' + purchasePath + '/') && row.fixed.includes('answer.serverNow'))) {
    classify([], row.id, { paymentReview: review }, 'answer');
    assert.throws(() => classify([], row.id, { paymentReview: HOSTILE.markup }, 'answer'), /#answer\.paymentReview$/);
  }
});

test('both closing views and paused reads list the members they return', () => {
  for (const start of ['return answerView(operation, { linkClosed: true,', 'return purchaseView(result.operation, { verification: result.verification ?? null, poll:']) {
    assert.match(edited(routes, start, start.replace('{ ', '{ echo: operation.id, ')), /#answer\.echo$/);
  }
});

test('every mounted route has a row, including routes mounted on a list of paths', async () => {
  const { mounted } = await run(), rows = new Set(SURFACES.filter(row => row.route).map(({ route }) => route.method + ' ' + route.path));
  for (const key of mounted) if (!key.startsWith('USE ')) assert.ok(rows.has(key), key);
  await worlds(async world => {
    const listed = express.Router().get(['/first', '/second'], (_req, res) => res.end()), found = new Set();
    world.app.use(['/portal/one', '/portal/two'], listed);
    walkRoutes(world.app.router, found);
    const added = [...found].filter(key => !world.here.has(key));
    assert.deepEqual(added, ['one', 'two'].flatMap(mount => ['first', 'second'].map(path => 'GET /portal/' + mount + '/' + path)));
    for (const key of added) assert.throws(() => discoverSurfaces({ ...world, here: new Set([key]), mounted: new Set() }), { message: 'route:' + key });
  }, ['default']);
});

test('every answer branch has a fixture, including the report and evidence 503 answers', async t => {
  const { reached } = await run(), result = 'portal:POST ' + purchasePath + '/agreement-create/result';
  const purchaseViews = [...reached].filter(id => id.startsWith('portal:POST ' + purchasePath + '/') && id.includes('writesSuspended'));
  t.diagnostic(`${purchaseViews.length} purchase view shapes, including ${purchaseViews.filter(id => id.includes('walletHeld')).length} expired pauses`);
  for (const { id, branches, unreachable = [] } of SURFACES) if (branches) assert.deepEqual(branches.filter(label => !reached.has(id + '#' + label)), unreachable, 'fixtures: ' + id);
  const check = 'portal:POST ' + purchasePath + '/wallet-check';
  const checks = ['200-id,ready', '200-id,ready-1', '200-id,ready-2'];
  assert.deepEqual(SURFACES.find(row => row.id === check).branches, checks);
  for (const label of checks) assert.ok(reached.has(check + '#' + label), label);
  for (const answer of ['portal:error-body#' + '503-not_configured', 'portal:delivery-error#' + '503-not_configured', result + '#' + '503-error,message', result + '#' + '409-count,error']) assert.ok(reached.has(answer), answer);
  const delegation = 'const { p, plan: reached, result } = await step.call(\'agreementDelegation\', step.given);', answer = 'return advance(step.record, { stage: \'presentation\' }, { ';
  const step = purchasePath + '/intent/delegation';
  assert.equal(edited('src/portal/start-intent.mjs', answer, answer + 'echo: p, '), 'portal:POST ' + step + '#answer.echo');
  assert.equal(edited('src/portal/start-intent.mjs', delegation, "if (step.signature === 'TEST') return res.status(202).json({ echo: step.signature }); " + delegation), 'branch:POST ' + step + '#' + '202-echo');
});

test('removing the ordinary delegation challenge nonce row fails the inventory', async () => {
  await checkMirror([{ file: 'test/helpers/output-surfaces.mjs', find: "'intent/delegation': ['challenge.sessionNonce ", replace: "'intent/delegation': ['" }],
    'unclassified: portal:POST ' + purchasePath + '/intent/delegation#answer.challenge.sessionNonce');
});

const headers = '  router.use(securityHeaders);\n';
test('an added static mount and an added pathless middleware each fail the inventory', () => {
  assert.equal(edited(routes, headers, headers + "  router.use('/portal/extra', express.static(PUBLIC_DIR));\n"), 'asset:/portal/extra');
  assert.equal(edited(routes, headers, headers + '  router.use((_req, _res, next) => next());\n'), 'middleware:(none)');
  assert.equal(edited(create, "  router.use(prefix, (error, _req, res, next) => error ? res.status(400).json({ error: 'invalid_request', message: 'invalid_request' }) : next());\n", ''),
    'stale-middleware:' + create + ' ' + purchasePath + '/agreement-create');
});

test('every App render branch and both operator formatters have rows', async () => {
  const { reached, observed } = await run(), views = SURFACES.filter(row => row.kind === 'app');
  assert.equal(views.length, 6);
  for (const { id, branches } of views) for (const label of branches) assert.ok(reached.has(id + '#' + label), id + '#' + label);
  for (const name of ['formatOpsHealth', 'formatTimeline', 'formatTimelineSource']) assert.ok(observed.has('ops:' + name), name);
  assert.equal(edited('src/ops/health.mjs', 'export function formatOpsHealth', 'export function formatOther() {}\nexport function formatOpsHealth'), 'ops:formatOther');
});

test("every route path in the source resolves and matches the mounted routes, including a helper's paths, a sub-router's paths under its mount and a router mounted without a path", async () => {
  const { mounted } = await run(), { problems, routes: found } = scanInventory(), keys = new Set(found.map(({ key }) => key));
  assert.deepEqual(problems, []);
  for (const action of ['challenge', 'claim', 'pass', 'resume', 'journal', 'result', 'retire']) assert.ok(keys.has('POST ' + purchasePath + '/agreement-create/' + action), action);
  for (const key of ['GET /portal/wallet-extension-probe/', 'GET /portal/wallet-extension-probe/nonce/:address', 'POST ' + purchasePath + '/intent/start', 'GET /portal/api/devnet-native-wallet-rpc', 'POST /portal/api/stop-state', 'GET /health']) assert.ok(keys.has(key), key);
  assert.deepEqual(unmatchedRoutes(mounted), []);
  assert.deepEqual(unmatchedRoutes(new Set([...mounted, 'GET /portal/extra'])), ['route-not-in-source:GET /portal/extra']);
  assert.deepEqual(unmatchedRoutes(new Set([...mounted].filter(key => key !== 'GET /health'))), ['route-not-mounted:GET /health']);
  for (const [path, names] of [["['/portal/extra-a', '/portal/extra-b']", ['a', 'b']], ["['a', 'b'].map((name) => `/portal/extra-${name}`)", ['a', 'b']]]) {
    const { problems: added } = scanInventory({ edits: [{ file: routes, find: headers, replace: headers + '  router.get(' + path + ', securityHeaders);\n' }] });
    assert.deepEqual(added, names.map(name => 'route:GET /portal/extra-' + name));
  }
});

test('a route path or mounted router the source scan cannot resolve fails the inventory', () => {
  const raw = '  const raw = express.raw({ type: () => true, limit: BODY_LIMIT, inflate: false });\n', line = (file, part) => file + ':' + (readFileSync(new URL('../' + file, import.meta.url), 'utf8').split(part)[0].split('\n').length);
  assert.equal(edited(create, raw, raw + '  const tail = process.env.DACS_TAIL; router.post(`${prefix}/${tail}`, raw, (_req, res) => res.end());\n'), 'unresolved-path:' + line(create, raw).replace(/\d+$/, at => Number(at) + 1));
  assert.equal(edited(create, "  route('challenge'", "  register(route);\n  route('challenge'"), 'unresolved-path:' + line(create, 'router.post(`${prefix}/${action}`'));
  assert.equal(edited(create, "  route('challenge'", "  const held = { route: route };\n  route('challenge'"), 'unresolved-path:' + line(create, 'router.post(`${prefix}/${action}`'));
  assert.equal(edited(routes, headers, headers + '  router.use(buildExtra());\n'), 'unresolved-mount:' + line(routes, headers).replace(/\d+$/, at => Number(at) + 1));
  assert.equal(edited('src/app.mjs', '    app.use(portalRouter);\n', ''), 'stale-use-child:src/app.mjs#portalRouter');
});

/** The member names of `value` at every level, in order. A list shows the members of its entries. */
const members = value => !value || typeof value !== 'object' ? '' : Array.isArray(value) ? '[' + [...new Set(value.map(members))].join() + ']'
  : '{' + Object.keys(value).sort().map(key => key + members(value[key])).join() + '}';
const vetRef = '{anchor{kind,locator},contentHash}', over = 'challenge{sessionNonce},challengeScope{generatedAt},', bundle = '{bundleVersion,claims[{ref}],presentedAt,presentedBy,sessionNonce}';
const draft = 'agreement{draft{derivedFromPattern,generatedAt,jobId,listingRef{contentHash,listingId,version},parties[{bundleHash,primaryClaim,role,vetRecordRef' + vetRef
  + '}],payeeBoundAgreementVersion,terms{deadline,deliverable{deliverableType,hash,schemaUrl},payoutBindings[{payeeAddress,phaseIndex,railId}],price{amount,currency},rail{railId,railVersion}}}},';
const vets = 'context{vetRefs{buyer' + vetRef + ',seller' + vetRef + '}},';
const pin = 'listingPin{contentHash,listingId,version},';

test('every reachable staged Start answer lists its exact members, including the unsigned identity in pending, accepted and signed resumes and the held 202 answer; the disabled old-key renewal has no success fixture', async t => {
  const world = await stagedWorld(t), answers = [];
  const kept = async (request, status = 200) => { const answer = await request; assert.equal(answer.status, status, answer.text); answers.push(answer.text); return answer.body; };
  const delegation = '{message,payload{buyer,expiresAt,jobId,kind,' + pin + 'notBefore,profile' + members((await import('../public/portal/tp1-profile.mjs')).tp1WireProfile()) + ',seller,sessionPublicKey,version}}';
  const begin = '{kind,message,needsProof,scope{agreementHash,buyer,contextScopeHash,expiresAt,jobId,' + pin + 'route,seller}}', delivery = { id: 'TEST-delivery', state: 'issued', feeCeilingOs: '1' };
  for (const [step, resume, more = {}] of [
    [null, begin], ['begin', begin], ['draft', ''], ['signed', '{kind}'], ['challenge', '{kind}'],
    ['bundle', '{' + over + 'identity{bundle' + bundle + '},kind,next}'], ['answer', '{' + over + 'identity{bundle' + bundle + '},kind,next}'],
    ['planned', '{' + draft + over + vets + 'identity{bundle' + bundle + '},kind}'],
    ['signatures', '{' + draft + over + vets + 'delivery,identity{bundle' + bundle + '},kind}'], ['signatures', '{' + draft + over + vets + 'delivery{id,state},identity{bundle' + bundle + '},kind}', { delivery }],
    ['signatures', '{delivery{id,state},kind}', { delivery: { ...delivery, state: 'claimed' } }], ['signatures', '{code,freshPurchase,kind}', { end: { kind: 'failed-bootstrap', code: 'seller_rate_limited' } }],
  ]) {
    if (step) world.saveThrough(step);
    world.delivery = more.delivery ?? null;
    if (more.end) world.write({ protocol: { bootstrapEnd: more.end } });
    const answer = await kept(world.start()), name = step + ' ' + answer.start.resume?.kind;
    assert.deepEqual(Object.keys(answer).sort(), ['delivery', 'expiresAt', 'id', 'paidWriteFeeCeilingOs', 'start', 'status', 'terms', 'termsHash'], name);
    assert.deepEqual(Object.keys(answer.start).sort(), ['delegation', 'intent', 'listing', 'resume', 'wallet'], name);
    assert.deepEqual([members(answer.start.intent), members(answer.start.wallet)], ['{expiresAt,id}', '{plannedNonce}'], name);
    assert.equal(members(answer.start.resume), resume, name);
    const drafted = !['create-recovery', 'failed'].includes(answer.start.resume?.kind) && resume !== begin;
    assert.equal(members(answer.start.delegation), drafted ? delegation : '', name);
    if (answer.start.resume?.identity) {
      assert.equal(answer.start.resume.challenge.sessionNonce, NONCE, name);
      assert.equal(answer.start.resume.identity.bundle.sessionNonce, NONCE, name);
      assert.equal(answer.start.resume.challengeScope.generatedAt, world.protocol().challengeScope.generatedAt, name);
    }
  }

  const fresh = await stagedWorld(t), signed = fresh.signed, stage = (action, status) => kept(fresh.stage(action, signed[action]()), status);
  await kept(fresh.start());
  assert.equal(members(await stage('begin')), '{delegation' + delegation + '}');
  const issued = await stage('delegation');
  assert.equal(members(issued), '{challenge{expiresAt,sessionNonce},challengeScope{generatedAt},identity{bundle' + bundle + ',message}}');
  assert.equal(issued.challenge.sessionNonce, NONCE);
  await kept(fresh.start());
  assert.deepEqual(await kept(fresh.stage('delegation')), issued);
  fresh.fail('agreementIdentityAccept:entry', refusal('agreement_context_held'));
  const held = await stage('presentation', 202);
  assert.deepEqual([members(held), held.error], ['{error,message}', 'context_attempt_pending']);
  assert.equal(members(await stage('presentation')), '{challengeScope{generatedAt},next}');
  fresh.fail('agreementPlan:entry', refusal('plan_in_progress'));
  const running = await stage('context', 202);
  assert.deepEqual([members(running), running.error], ['{error,message}', 'plan_in_progress']);
  assert.equal(members(await stage('context')), '{' + draft + 'challengeScope{generatedAt},' + vets + 'identity{bundle' + bundle + '}}');
  const taken = await stage('sign');
  assert.deepEqual(Object.keys(taken).sort(), ['delivery', 'expiresAt', 'id', 'status', 'terms', 'termsHash']);
  assert.equal(members(taken.delivery), '{feeCeilingOs,id,state}');
  await kept(fresh.start());
  assert.deepEqual(await kept(fresh.stage('sign')), taken);

  const late = await stagedWorld(t);
  await late.drive('delegation');
  late.clock.at += 6 * 60_000;
  assert.deepEqual(refused(await late.stage('presentation')), [409, 'context_challenge_expired']);
  assert.equal((await kept(late.start())).start.resume.code, 'context_challenge_expired');

  const other = await stagedWorld(t);
  assert.deepEqual(refused(await other.start({ address: world.wallet.address })), [409, 'wrong_wallet']);
  assert.deepEqual(refused(await other.start({ token: 'wrong' })), [404, 'not_found']);
  other.quiet();
  await kept(other.start());
  other.saveThrough('signed');
  const { sessionDelegation } = other.protocol();
  other.write({ protocol: { sessionDelegation: { ...sessionDelegation, payload: { ...sessionDelegation.payload, sessionPublicKey: 'ab'.repeat(32) } } } });
  other.forget();
  assert.deepEqual(refused(await other.start()), [409, 'session_gone_reapprove']);
  assert.deepEqual([other.actions(), other.sends], [[], []]);
  for (const text of answers) assert.doesNotMatch(text, /renew|resign/i);
});

test('retirement checks the saved request after authorization and uses its complete proof once', async t => {
  const proven = Symbol('proven');
  const never = { token: 'purchase', hash: null, history: [] }, planned = 7, chainIdentity = 'c1'.repeat(32), observed = nonce => ({ status: 'observed', nonce });
  async function retirement(answers) {
    const world = deliveryWorld({ jobId: '1'.repeat(26) }), spy = answers && retireSpy(answers), sign = t.mock.method(world.wallet, 'signHex');
    t.after(() => world.close());
    const seed = await seedNeverSigned(world, { planned, chainIdentity }), { delivery, accounts, purchases, clock, wallet } = world;
    const memory = memoryAnchorJournal(), journal = { ...memory, entries: () => memory.snapshot(), appendUnderLock: (_lane, key, value) => memory.put(key, value) };
    const recorder = createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal });
    const post = await serveDelivery(t, world), origin = await mountEvidence(t, { delivery, accounts, journal, recorder, now: clock.now, readRequestProof: spy && (async id => {
        const answer = await spy(id);
        return answer === proven ? spentProof(world.db, id) : answer;
      }),
      readPurchase: (id, token) => token === seed.token ? { ...purchases.portalOperation(id, token), kind: 'purchase' } : null });
    const retire = async (body = never, capability = seed.capability) => {
      const response = await freshFetch(origin + '/portal/api/purchase/purchase/agreement-create/retire', { method: 'POST',
        headers: capability === null ? {} : { 'x-dacs-create-journal': capability }, body: typeof body === 'string' ? body : canonicalize(body) });
      return { status: response.status, body: await response.json() };
    };
    const states = async () => { assert.equal(sign.mock.callCount(), 0); return [(await post('view', { token: 'purchase' })).body.delivery.retirement, delivery.events(seed.deliveryId).map(event => event.kind)]; };
    return { db: world.db, wallet, spy, retire, states };
  }
  for (const [name, answers, state] of [['a spent request', [proven], 'retired'], ['a greater nonce', [observed(planned + 1)], 'pending-retirement'], ['the planned nonce', [observed(planned)], 'pending-retirement'], ['unavailable', [{ status: 'unavailable' }], 'pending-retirement'],
    ['no reader', null, 'pending-retirement'], ['a failed read', [new Error('TEST')], 'pending-retirement'], ['a malformed nonce', [observed('9')], 'pending-retirement'], ['no answer', [undefined], 'pending-retirement']]) {
    const w = await retirement(answers);
    assert.deepEqual(await w.retire(), { status: 200, body: { retirement: { state } } }, name);
    if (w.spy) assert.deepEqual(w.spy.calls, ['purchase'], name);
    assert.deepEqual(await w.states(), [state, state === 'retired' ? ['retirement', 'retirement'] : ['retirement']], name);
  }
  const signed = await retirement([observed(planned + 1)]);
  assert.deepEqual(await signed.retire({ ...never, hash: SIGNED_HASH, history: signedHistory }), { status: 200, body: { retirement: { state: 'pending-retirement' } } });
  assert.deepEqual([signed.spy.calls, (await signed.states())[0]], [[], 'pending-retirement']);

  const w = await retirement([proven]), replace = w.db.prepare('UPDATE agreement_create_deliveries SET request_bytes = ?');
  const { request_bytes: saved } = w.db.prepare('SELECT request_bytes FROM agreement_create_deliveries').get(), content = { chainIdentity, nonce: planned };
  const check = async (request, status, error) => { const answer = await request; assert.deepEqual([answer.status, answer.body.error], [status, error]); };
  await check(w.retire({ ...never, token: 'wrong' }), 404, 'not_found');
  for (const capability of [null, 'wrong']) await check(w.retire(never, capability), 404, 'not_found');
  for (const body of ['{', { ...never, extra: true }, { ...never, history: signedHistory }]) await check(w.retire(body), 400, 'invalid_request');
  await check(w.retire({ ...never, hash: SIGNED_HASH, history: [{ ...signedHistory[0], seq: 2 }] }), 409, 'history_invalid');
  for (const request of [{ transaction: { content } }, { network: '', transaction: { content } }, { network: 'testnet', transaction: { content: { nonce: planned } } }]) {
    replace.run(Buffer.from(JSON.stringify(request)));
    await check(w.retire(), 409, 'evidence_conflict');
  }
  replace.run(saved);
  const owner = w.db.prepare('UPDATE agreement_create_deliveries SET wallet = ?');
  owner.run('0x' + 'ab'.repeat(32));
  await check(w.retire(), 404, 'not_found');
  owner.run(w.wallet.address);
  assert.deepEqual([w.spy.calls, await w.states()], [[], [null, []]]);
  for (let i = 0; i < 2; i++) assert.deepEqual((await w.retire()).body, { retirement: { state: 'retired' } });
  assert.deepEqual(w.spy.calls, ['purchase']);
});

test('removed tools and routes have no route and no tool', async () => {
  const { tools, mounted } = await run(), removed = ['register_agent', 'get_agent_status', 'verify_agent_publication'];
  const paths = [...['view', 'identity', 'listing', 'handoff', 'report', 'registration', 'register', 'verify'].map(step => 'POST /portal/api/publish/:id/' + step), 'GET /portal/publish/:id', 'POST ' + purchasePath + '/intent/plan'];
  assert.ok(tools.has('prepare_purchase'));
  for (const name of removed) assert.ok(!tools.has(name) && !SURFACES.some(row => row.id === 'mcp:' + name), name);
  for (const key of paths) assert.ok(!mounted.has(key) && !SURFACES.some(row => row.id === 'portal:' + key), key);
  await worlds(async world => {
    for (const key of paths) {
      const [method, path] = key.split(' '), response = await freshFetch(world.origin + path.replace(':id', world.operation.id), { method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}) });
      assert.deepEqual([response.status, await response.json()], [404, { error: 'not_found' }], key);
    }
  }, ['intent']);
});

const marker = '…[truncated]';
const cap = 4096;
function checkEnvelope(value, preview = false) {
  const { text, label, truncated } = value;
  assert.equal(truncated, true);
  assert.deepEqual(Object.keys(value).sort(), ['label', 'text', 'truncated']);
  assert.equal(label, seller.SELLER_DATA_LABEL + (preview ? ' Seller report preview (hash verified; text truncated).' : ''));
  const [begin, line, end, extra] = text.split('\n');
  assert.equal(begin, seller.SELLER_DATA_BEGIN);
  assert.equal(end, seller.SELLER_DATA_END);
  assert.equal(extra, undefined);
  assert.ok(line.length <= (preview ? seller.SELLER_REPORT_MAX : seller.SELLER_DATA_TEXT_MAX));
  assert.doesNotMatch(line, UNSAFE);
  const decoded = JSON.parse(line);
  assert.equal(typeof decoded, 'string');
  assert.ok(decoded.isWellFormed());
  return decoded;
}

async function reports(world, expanding = false) {
  const { delivery } = world.protocol;
  const report = delivery.report;
  const fit = seller.SELLER_REPORT_MAX - seller.escapeJson(report).length;
  for (const size of [fit, fit + 1]) {
    const fill = expanding ? '\u{E0049}'.repeat(Math.floor(size / 12)) + 'x'.repeat(size % 12) : 'x'.repeat(size);
    report.body = [HOSTILE.instruction + fill];
    const line = seller.escapeJson(report);
    assert.equal(line.length, size === fit ? 131072 : 131073);
    delivery.deliverableRef.contentHash = contentHash(report);
    for (const tool of purchaseTools) {
      const { handoffExpiresAt } = world.operation;
      delete world.operation.handoffExpiresAt;
      const { structuredContent, content, isError } = await world.call(tool).finally(() => { world.operation.handoffExpiresAt = handoffExpiresAt; });
      const wrapper = structuredContent.protocol.delivery.report;
      assert.ok(content[0].text.includes(wrapper.text));
      if (size === fit) {
        assert.deepEqual(modelReport(wrapper), report);
        assert.equal(wrapper.text.split('\n')[1], line);
      } else {
        assert.equal(isError, false);
        const preview = checkEnvelope(wrapper, true);
        assert.ok(line.startsWith(preview) && preview.length > (expanding ? 110000 : 130000));
        assert.doesNotMatch(preview, /\\u[0-9a-f]{0,3}$|\\ud[89ab][0-9a-f]{2}$/);
        assert.ok(content[0].text.endsWith(wrapper.label + '\n' + wrapper.text));
        assert.doesNotMatch(content[0].text, /contentHash:|coordinates:|full seller|DACS_SELLER_REPORT_JSON/);
        if (world.config.showcaseReportView) assert.match(content[0].text, /hash verified.*text truncated/i);
        const document = fakeDocument();
        const previous = globalThis.document;
        try {
          globalThis.document = document;
          renderPurchasedReport(document.body, ...reportFromResult(structuredContent));
        } finally {
          if (previous === undefined) delete globalThis.document;
          else globalThis.document = previous;
        }
        assert.ok(document.body.text.includes(preview));
        assert.match(document.body.text, /untrusted seller.*truncated/is);
        assert.equal(document.body.querySelector('textarea'), null);
        assert.doesNotMatch(document.body.text, /SHA-256|Canonical report artifact/);
      }
      // Older links have no expiry. For dated links the same report must be
      // followed by exactly one reminder, outside the seller data.
      if (tool !== 'prepare_purchase') {
        const { operation } = world;
        const expiry = world.ops.get(operation.accountId, operation.id).handoffExpiresAt;
        assert.ok(expiry);
        operation.handoffExpiresAt = expiry;
        try {
          const dated = await world.call(tool);
          assert.equal(dated.structuredContent.linkExpiresAt, expiry);
          assert.deepEqual(dated.structuredContent.protocol.delivery.report, wrapper);
          assert.equal(dated.content[0].text, content[0].text + ` The purchase link works until ${expiry}. Save your report before then.`);
        } finally { operation.handoffExpiresAt = handoffExpiresAt; }
      }
    }
    const view = await world.post('view');
    // The page gets the report whole or not at all while it shows reports; otherwise the report is cut like any saved string.
    const page = view.evidence.protocol.delivery;
    if (!world.config.showcaseReportView) assert.ok(page.report.body[0].endsWith(marker));
    else assert.deepEqual(page.report, size === fit ? report : undefined);
    assert.equal(seller.escapeJson(report), line);
    delivery.deliverableRef.contentHash = '0'.repeat(64);
    assert.equal(seller.sellerContentForModel({ protocol: world.protocol }).protocol.delivery.report, null);
  }
  if (world.config.showcaseReportView) {
    report.kind = 'other';
    delivery.deliverableRef.contentHash = contentHash(report);
    for (const tool of purchaseTools) {
      const result = await world.call(tool);
      assert.equal(result.structuredContent.protocol.delivery.report, null);
      assert.doesNotMatch(result.content[0].text, /preview|DACS_SELLER_DATA_JSON/i);
    }
  }
}

async function projections(world) {
  const { operation, protocol, identity } = world;
  assert.equal(world.config.showcaseLedger, true);
  const view = await world.post('view');
  assert.equal(JSON.stringify(view.sellerIdentity), JSON.stringify(identity));
  assert.equal(view.sellerIdentity.identities.github[0].signals.stars.top.length, 3);
  const large = HOSTILE.oversized;
  const cut = large.slice(0, saved.SAVED_STRING_LIMIT) + marker;
  operation.state.sellerDisplayName = large;
  assert.equal((await world.post('view')).sellerName, cut);
  identity.identities.github[0].value = large;
  assert.equal((await world.post('view')).sellerIdentity.identities.github[0].value, cut);
  protocol.profile = large;
  assert.equal((await world.post('view')).showcaseProgress.profile, cut);
  const error = await world.refusal(large);
  assert.equal(error.message, cut);
  assert.deepEqual(error.details, { reason: cut });
  assert.deepEqual(error.buyerFunding, { message: cut });
}

test("oversized seller text is truncated with a marker inside the envelope on every surface", async () => {
  for (const char of ['x', '<', '\u0001', '\u{E0049}']) {
    const input = char.repeat(5_000_000);
    assert.equal(checkEnvelope(seller.sellerData(input)), char.repeat(cap));
  }
  assert.equal(seller.SELLER_DATA_TEXT_MAX, 12 * cap + 2);
  await worlds(async world => {
    if (world.config.showcaseLedger) return projections(world);
    const input = HOSTILE.oversized;
    const { summary, verification } = world;
    Object.assign(summary, { title: input, category: input, description: input, tags: [input], pricingHint: { priceHint: input, currency: input } });
    summary.seller.displayName = input;
    verification.validity = input;
    verification.listing = { offering: { title: input, description: input }, seller: { publicEndpoint: input } };
    const [listing] = (await world.call('search_agents')).structuredContent.results;
    const detail = (await world.call('get_listing')).structuredContent;
    for (const key of ['sellerName', 'title', 'category', 'description', 'tags', 'priceHint', 'currency']) checkEnvelope(listing[key]);
    for (const key of ['title', 'description', 'publicEndpoint', 'validity']) checkEnvelope(detail[key]);
    await reports(world, true);
  }, ['default', 'ledger', 'report']);
});

function counted(target, limit = cap) {
  const reads = { lists: 0, descriptors: 0, values: 0 };
  const proxy = new Proxy(target, {
    ownKeys(value) { reads.lists++; return Reflect.ownKeys(value); },
    getOwnPropertyDescriptor(value, key) {
      assert.ok(++reads.descriptors <= limit && key !== String(limit), 'descriptor beyond budget');
      return Reflect.getOwnPropertyDescriptor(value, key);
    },
    get(value, key) {
      if (Object.hasOwn(value, key) && key !== 'length') assert.ok(++reads.values <= limit && key !== String(limit), 'value beyond budget');
      return value[key];
    },
  });
  return { proxy, reads };
}

async function history(world) {
  const { ops } = world, { id } = world.operation;
  const record = () => ops.appendEvent(id, 'verify_deal', { outcome: 'held', reason: HOSTILE.instruction });
  transaction(world.db, () => {
    for (let i = ops.history(id).length; i < cap; i++) record();
  });
  for (const cut of [false, true]) {
    if (cut) record();
    const events = ops.history(id);
    world.result.history = events;
    const { structuredContent: out } = await world.call('get_purchase_status');
    assert.equal(Object.hasOwn(out, 'historyTruncated'), cut);
    assert.equal(out.historyTruncated, cut || undefined);
    assert.equal(out.history.length, cap);
    assert.equal(out.history[0].seq, events[cut ? 1 : 0].seq);
    const expected = events.slice(-cap);
    assert.deepEqual(out.history, seller.sellerContentForModel({ history: expected }, { purchase: true }).history);
    assert.equal(out.history.at(-1).data.reason.text, seller.sellerData(HOSTILE.instruction).text);
  }
  for (const result of [(await world.call('prepare_purchase')).structuredContent, (await world.call('verify_deal')).structuredContent, await world.post('view')]) {
    assert.ok(!('history' in result || 'historyTruncated' in result));
  }
  const events = world.result.history;
  Object.defineProperty(events, 0, { get() { throw new Error('visited discarded history'); } });
  assert.equal((await world.call('get_purchase_status')).structuredContent.history.length, cap);
}

test("seller JSON data holding an array of 200,000 elements, an object of 200,000 properties and a 5,000,000-character string is capped at each surface's output limit with a truncation marker, and the traversal reads no more than the cap's worth of elements, properties and code points, counted through a counting proxy", async () => {
  const { boundedJsonText } = await import('../src/mcp/bounded-json.mjs');
  assert.equal(seller.MODEL_COPY_ENTRIES_MAX, cap);
  assert.equal(saved.SAVED_ENTRIES_LIMIT, cap);
  for (const value of [{ a: '😀', b: [null, undefined, Symbol(), () => 1], c: undefined }, JSON.parse('{"__proto__":1}'), { x: { toJSON: key => key } }]) {
    assert.deepEqual(boundedJsonText(value, 100), { text: JSON.stringify(value), truncated: false });
    assert.equal(seller.sellerData(value).text.split('\n')[1], seller.escapeJson(value));
  }
  assert.deepEqual(boundedJsonText({ hidden: undefined, x: 'v' }, 100, { readLimit: 1 }), { text: '{', truncated: true });
  assert.deepEqual(boundedJsonText('😀', 2), { text: '"', truncated: true });
  assert.equal(boundedJsonText({ x: 1 }, 20, { member: (_, key) => key }).text, '{"x":"x"}');
  const many = Array(200_000).fill(0);
  const object = Object.fromEntries(many.map((_, i) => [i, null]));
  const omitted = Object.fromEntries(many.map((_, i) => [i, undefined]));
  for (const input of [object, omitted, many]) {
    assert.equal(boundedJsonText(input, cap).truncated, true);
    for (const walk of [value => boundedJsonText(value, cap), seller.sellerData,
      value => seller.sellerContentForModel({ value }).value,
      value => seller.sellerContentForModel({ protocol: { lastAttempt: value } }).protocol.lastAttempt]) {
      const { proxy, reads } = counted(input);
      assert.equal(walk(proxy).truncated, true);
      assert.ok(reads.values > 0 && reads.values <= cap);
      if (input === omitted) assert.equal(reads.values, cap);
      if (input !== many) {
        assert.equal(reads.descriptors, reads.values);
        assert.equal(reads.lists, 1);
      }
    }
    const { proxy, reads } = counted(input);
    const projected = saved.savedStateView({ proxy }, ['proxy']).proxy;
    assert.equal(Array.isArray(input) ? projected[cap] : projected[marker], Array.isArray(input) ? marker : true);
    assert.equal(reads.values, cap);
  }
  const points = '😀'.repeat(5_000_000);
  const original = String.prototype.codePointAt, iterator = String.prototype[Symbol.iterator];
  let reads = 0;
  try {
    String.prototype.codePointAt = function (i) {
      if (this === points) assert.ok(++reads <= cap);
      return original.call(this, i);
    };
    String.prototype[Symbol.iterator] = function () {
      if (this === points) assert.fail('whole input iterator');
      return iterator.call(this);
    };
    assert.equal(seller.sellerData(points).truncated, true);
    assert.equal(reads, cap);
    reads = 0;
    assert.equal(boundedJsonText([{ nested: points }], cap).truncated, true);
    assert.ok(reads > 0 && reads <= cap - 2);
  } finally { String.prototype.codePointAt = original; String.prototype[Symbol.iterator] = iterator; }
  const large = { report: 'hidden', note: HOSTILE.instruction };
  for (let i = 0; i < cap; i++) large['field' + i] = i;
  const text = checkEnvelope(seller.sellerContentForModel({ protocol: { commitment: large } }).protocol.commitment);
  assert.match(text, /"report":null/);
  assert.ok(text.includes(seller.SELLER_DATA_LABEL));
  assert.doesNotMatch(text, /hidden/);
  const ordinary = Object.fromEntries(many.slice(0, cap).map((_, i) => [i, i]));
  const copy = seller.sellerContentForModel({ protocol: { lastAttempt: ordinary } }).protocol.lastAttempt;
  assert.equal(Object.keys(copy).length, cap);
  assert.deepEqual(copy[cap - 1], seller.sellerData(cap - 1));
  await worlds(async world => {
    if (world.config.showcaseReportView) return reports(world);
    if (world.config.showcaseLedger) return projections(world);
    const listing = world.operation.terms.listing;
    for (const cut of [false, true]) {
      for (const viaRoute of [false, true]) {
        const { proxy, reads } = counted(cut ? { ...ordinary, [cap]: 0 } : ordinary);
        world.operation.terms.listing = proxy;
        const terms = viaRoute ? (await world.post('view')).terms : saved.savedStateView(world.operation.terms, ['listing']);
        assert.deepEqual(terms.listing, cut ? { ...ordinary, [marker]: true } : ordinary);
        assert.deepEqual(reads, { lists: 1, descriptors: cap, values: cap });
      }
    }
    world.operation.terms.listing = listing;
    await history(world);
  }, ['default', 'report', 'ledger']);
  const source = readFileSync(new URL('../src/mcp/seller-content.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes('contentHash(delivery.report)'));
  assert.ok(source.indexOf('contentHash(delivery.report)') < source.indexOf('escapeJson(delivery.report)'));
});

test('the fee limit of a saved delivery is listed as the server\'s own number, and nothing else passes in its place', () => {
  const id = 'portal:POST ' + purchasePath + '/view', view = feeCeilingOs => classify([], id, { delivery: { id: 'delivery', state: 'issued', feeCeilingOs } }, 'answer');
  for (const value of ['1', '4200000001', '9'.repeat(19)]) view(value);
  for (const value of ['Seller note', '1 DEM', '0', '-1', '1.5', '', '9'.repeat(20), 4200000001, null, { note: '1' }]) {
    assert.throws(() => view(value), { message: new RegExp('^(not a checked number|unclassified): ' + id.replace(/[/:]/g, '.') + '#answer.delivery.feeCeilingOs') }, String(value));
  }
});
