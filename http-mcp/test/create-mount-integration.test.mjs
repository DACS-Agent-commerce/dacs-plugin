// The mounted Agreement CREATE and Start routes of the real app over its switch positions: which routes each start serves,
// in which order, which objects the portal and the CREATE router share, and what the routes answer with SDK purchases off.
// Three positions start: purchases off with intent approval off or on, and both on. Purchases on without intent approval
// does not start. Nothing here starts a purchase with purchases on, and nothing lifts the purchase hold: this file proves
// the mounts and their refusals, not that an admitted purchase runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { canonicalize } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';
import { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH } from '@kynesyslabs/dacs-client';
import * as recorderNamespace from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { AGREEMENT_CREATE_FINISH_HEADROOM_BYTES, AGREEMENT_CREATE_JOURNAL_MAX_BYTES } from '../public/portal/agreement-create-limits.mjs';
import { createApp } from '../src/app.mjs';
import { ConfigError, loadConfig } from '../src/config.mjs';
import { createAgreementCreateDelivery } from '../src/portal/agreement-create-delivery.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createEnabledApp } from '../src/sdk/enabled-bin-startup.mjs';
import { prepareSwitchOnOwner } from '../src/sdk/switch-on.mjs';
import { createLogger } from '../src/util/log.mjs';
import { RELAY_ACCESS_HEADER } from '../src/wallet/relay-access.mjs';
import { createSignedLaneReader } from '../src/wallet/signed-relay-admission.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { enabledBinEnv, spawnBin, startEnabledHttpsNode } from './helpers/enabled-https-node.mjs';
import { TEST_FEE_LIMIT } from './helpers/fee-limits.mjs';
import { linkedUser } from './helpers/flows.mjs';
import { startHarness } from './helpers/harness.mjs';
import { saveTermsHash } from './helpers/saved-terms-hash.mjs';
import { NODE_ORIGIN, TRANSPORT_AUTHORITY, accountOf, postJson, routedFetch, seedHandoffPurchase, tp1Node } from './helpers/switch-on-world.mjs';

const BIN = fileURLToPath(new URL('../bin/dacs-chatgpt-plugin.mjs', import.meta.url));
const NEEDS_INTENT = 'DACS_SDK_PURCHASES=on requires DACS_INTENT_APPROVAL=on';
const PURCHASE = '/portal/api/purchase/:id';
const CREATE_ROUTES = ['challenge', 'claim', 'pass', 'resume'].map((name) => `${PURCHASE}/agreement-create/${name}`);
const EVIDENCE_ROUTES = ['journal', 'result', 'retire'].map((name) => `${PURCHASE}/agreement-create/${name}`);
const START_ROUTES = ['start', 'begin', 'delegation', 'presentation', 'context', 'sign'].map((name) => `${PURCHASE}/intent/${name}`);
const NATIVE_PROFILE_PATH = '/portal/api/devnet-native-wallet-profile';
const NATIVE_ROUTES = [['POST', NATIVE_PROFILE_PATH], ['GET', DEVNET_NATIVE_RPC_PATH], ['POST', DEVNET_NATIVE_RPC_PATH], ['POST', DEVNET_NATIVE_BINDING_PATH]];
const EMBEDDED_PROFILE = 'POST /portal/api/embedded-wallet/profile';
const NOT_FOUND = { status: 404, body: { error: 'not_found' } };
/** The largest string the app's journal keeps, as JSON with its two quotes. */
const LARGEST_RECORD = 'a'.repeat(AGREEMENT_CREATE_JOURNAL_MAX_BYTES + AGREEMENT_CREATE_FINISH_HEADROOM_BYTES - 2);

const OFF_OFF = {};
const OFF_ON = { DACS_INTENT_APPROVAL: 'on' };
const ON = { DACS_SDK_PURCHASES: 'on', DACS_CHAIN_RPC_URL: NODE_ORIGIN, DACS_CHAIN_NETWORK: 'demos-testnet', DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY };
const ON_ON = { ...ON, ...OFF_ON };

/** The router constructors, each recording its options and router and calling the real one once with the same options. */
function capturingRouters() {
  const captured = { portal: [], agreementCreate: [], evidence: [] };
  const capture = (name, factory) => (options) => {
    const router = factory(options);
    captured[name].push({ options, router });
    return router;
  };
  return { captured, routerFactories: { portal: capture('portal', createPortalRouter), agreementCreate: capture('agreementCreate', createAgreementCreateRouter),
    evidence: capture('evidence', createAgreementCreateEvidenceRouter) } };
}

/** Starts the real app on `env` through the real loadConfig, with the node double behind NODE_ORIGIN. Closed after the test. */
async function boot(t, env) {
  const node = tp1Node(), origins = [], { captured, routerFactories } = capturingRouters();
  const h = await startHarness({ env, fetchImpl: routedFetch(node, origins), appOptions: { recorderNamespace, routerFactories } });
  t.after(() => h.close());
  return { h, node, origins, captured, latest: (name) => captured[name].at(-1)?.options ?? null };
}

/** Every route of `app`, nested routers included, as `{ method, path, listed }`; `listed` marks one registered for a list of paths, and a route for every method is ANY. */
function inventory(app) {
  const found = [];
  const methodsOf = ({ methods }) => (Object.keys(methods).length > 20 ? ['any'] : Object.keys(methods));
  (function walk(stack) {
    for (const { route, handle } of stack) {
      if (route) for (const path of [route.path].flat()) for (const method of methodsOf(route)) found.push({ method: method.toUpperCase(), path, listed: Array.isArray(route.path) });
      else if (Array.isArray(handle?.stack)) walk(handle.stack);
    }
  })(app.router.stack);
  return found;
}

const registered = (routes, method, path) => routes.filter((route) => route.method === method && route.path === path && !route.listed).length;

/** The registered paths of the POST routes that take a request for `path`, in the order the app asks them. */
function takers(app, path) {
  const found = [];
  (function walk(stack, rest) {
    for (const layer of stack) {
      if (!layer.match(rest)) continue;
      if (layer.route?.methods.post) found.push(layer.route.path);
      else if (!layer.route && Array.isArray(layer.handle?.stack)) walk(layer.handle.stack, rest.slice(layer.path.length) || '/');
    }
  })(app.router.stack, path.replace(':id', 'some-purchase'));
  return found;
}

/** The names of the portal, evidence and CREATE routers, /mcp and the last handler in the order the app asks them. */
function mountOrder(app, { portal, agreementCreate }) {
  const nameOf = ({ route, handle }) => {
    if (handle === portal.at(-1).router) return 'portal';
    if (agreementCreate.length && handle === agreementCreate.at(-1).router) return 'CREATE';
    if (route) return route.path === '/mcp' ? '/mcp' : null;
    return handle.stack?.some((layer) => EVIDENCE_ROUTES.includes(layer.route?.path)) ? 'evidence' : null;
  };
  const { stack } = app.router;
  return [...stack.slice(0, -1).map(nameOf).filter(Boolean), nameOf(stack.at(-1)) ?? 'last handler'];
}

const relayCapabilities = (h) => h.app.db.prepare('SELECT count(*) AS n FROM relay_capabilities').get().n;
const at = (path, id) => path.replace(':id', id);
const openServers = () => process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;

function scratchDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'create-mount-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Resolves the error code of a connection to `port`, or null when something accepts it. */
const connectionError = (port) => new Promise((resolve) => {
  const socket = connect(port, '127.0.0.1');
  socket.once('connect', () => { socket.destroy(); resolve(null); });
  socket.once('error', ({ code }) => resolve(code));
});

const SHARED = [['startIntents', 'starts', 'Start'], ['createDelivery', 'delivery', 'delivery'], ['relayAccess', 'relayAccess', 'relay']];
/** Asserts that the portal and CREATE options hold the same Start, delivery and relay objects. */
function assertShared(portal, create) {
  for (const [onPortal, onCreate, name] of SHARED) {
    assert.ok(portal[onPortal], `the portal has its ${name}`);
    assert.ok(portal[onPortal] === create[onCreate], `both routers hold one ${name}`);
  }
}
/** The control of assertShared: one replaced object at a time is refused by name. */
function assertSubstitutesRefused(portal, create) {
  for (const [, onCreate, name] of SHARED) {
    assert.throws(() => assertShared(portal, { ...create, [onCreate]: { ...create[onCreate] } }), { message: `both routers hold one ${name}` });
  }
}

/**
 * An app started with purchases and intent approval on that keeps one claimed CREATE delivery and one record of the largest
 * size in its journal, then restarted over the same data with purchases off. The claim goes through a second delivery store
 * with its own open gates, because the app's own claim is held.
 */
async function retainedOffApp(t) {
  const world = await boot(t, ON_ON), { h } = world;
  const user = await linkedUser(h), accountId = accountOf(h, user), wallet = user.wallet.address, jobId = 'job-retained';
  const purchase = seedHandoffPurchase(h, { accountId, wallet, jobId, status: 'agreement_pending', terms: { network: 'testnet' }, state: { protocol: { stage: 'agreement-signing' } } });
  const { db, services: { ops, switchOn: { starts }, clientJournal } } = h.app;
  saveTermsHash(db, purchase.id);
  const gates = { purchasesOn: () => true, stopped: () => false, bindingCause: () => null, pathHeld: () => false,
    deliveryIdFor: id => db.prepare('SELECT delivery_id FROM purchase_session_recovery WHERE operation_id = ?').get(id).delivery_id };
  const delivery = createAgreementCreateDelivery({ db, starts, gates, signedLane: createSignedLaneReader({ db }) });
  const request = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, artifactKind: 'Agreement', network: 'testnet', owner: `did:demos:agent:${wallet.slice(2)}`,
    jobId, logicalAddress: 'agreement', contentHash: 'content', envelopeHash: 'envelope', transaction: { content: ['exact request'] } };
  const answer = await delivery.walletFactoryFor(purchase.id)().request({ method: 'sendTransaction', params: [request] }, TEST_FEE_LIMIT);
  assert.equal(answer.error.code, 'outcome_unknown', 'the request is saved');
  const start = starts.issue(ops.get(accountId, purchase.id), wallet);
  assert.equal(delivery.bindStart({ operationId: purchase.id, start }), true);
  assert.equal(delivery.claim({ operationId: purchase.id, start, consume() {}, mintRelay: () => null }).delivery.state, 'claimed');
  await clientJournal.put('retained', LARGEST_RECORD);
  const saved = () => JSON.stringify(h.app.db.prepare('SELECT * FROM agreement_create_deliveries').all().map((row) => ({ ...row, request_bytes: Buffer.from(row.request_bytes).toString('hex') })));
  const before = saved();
  await h.restart({ env: { DACS_SDK_PURCHASES: 'off' } });
  assert.equal(h.config.sdkPurchases, 'off');
  return { ...world, purchase, saved, before };
}

test('three purchase and intent compositions mount the specified routes once, and purchases on without intent approval refuses to start', async (t) => {
  const cells = [
    { name: 'off/off', env: OFF_OFF, starts: 0, creates: 0, guards: 0, order: ['portal', 'evidence', '/mcp', 'last handler'] },
    // The stop file's guard covers the six Start paths wherever they are mounted.
    { name: 'off/on', env: OFF_ON, starts: 6, creates: 4, guards: 1, order: ['portal', 'evidence', 'CREATE', '/mcp', 'last handler'] },
    // With purchases on, a second guard answers a failed startup binding on the same paths before their own routes.
    { name: 'on/on', env: ON_ON, starts: 6, creates: 4, guards: 2, order: ['portal', 'evidence', 'CREATE', '/mcp', 'last handler'] },
  ];
  for (const { name, env, starts, creates, guards, order } of cells) {
    const { h, captured } = await boot(t, env), { app } = h.app, routes = inventory(app);
    const mounted = (paths) => paths.filter((path) => registered(routes, 'POST', path) > 0);
    const count = (paths) => paths.reduce((sum, path) => sum + registered(routes, 'POST', path), 0);
    assert.deepEqual(mounted(START_ROUTES), starts ? START_ROUTES : [], `${name}: the Start routes`);
    assert.equal(count(START_ROUTES), starts, `${name}: each Start route is registered once`);
    assert.deepEqual(mounted(CREATE_ROUTES), creates ? CREATE_ROUTES : [], `${name}: the CREATE routes`);
    assert.equal(count(CREATE_ROUTES), creates, `${name}: each CREATE route is registered once`);
    assert.deepEqual(routes.filter(({ path }) => /\/(?:intent|agreement-create)\//.test(path)).map(({ path }) => path).sort(),
      [...(starts ? START_ROUTES : []), ...Array.from({ length: guards }, () => START_ROUTES).flat(), ...(creates ? CREATE_ROUTES : []), ...EVIDENCE_ROUTES].sort(), `${name}: no other route under these paths`);
    for (const path of [...CREATE_ROUTES, ...EVIDENCE_ROUTES]) {
      assert.deepEqual(takers(app, path), creates || EVIDENCE_ROUTES.includes(path) ? [path] : [], `${name}: ${path} reaches its own route and no other`);
    }
    for (const path of START_ROUTES) {
      const asked = takers(app, path);
      assert.deepEqual(asked.filter((taker) => typeof taker === 'string'), starts ? [path] : [], `${name}: ${path} reaches its own route and no other`);
      assert.equal(asked.length, (starts ? 1 : 0) + guards, `${name}: ${path} is asked by its route and its guards only`);
    }
    assert.deepEqual(mountOrder(app, captured), order, `${name}: the mount order`);
    assert.equal(captured.agreementCreate.length, creates ? 1 : 0, `${name}: one CREATE router`);
    assert.equal(h.config.intentApproval, env.DACS_INTENT_APPROVAL ?? 'off');
    if (env.DACS_SDK_PURCHASES === 'on') {
      assert.deepEqual([h.config.sdkPurchases, h.app.services.switchOn.startupResult.ok], ['on', true]);
      continue;
    }
    for (const path of [...CREATE_ROUTES, ...START_ROUTES]) {
      const { status, body } = await postJson(h, at(path, 'some-purchase'), {});
      if (!creates) assert.deepEqual({ status, body }, NOT_FOUND, `${name}: ${path}`);
      else assert.notEqual(status, 404, `${name}: ${path} is served`);
    }
    assert.deepEqual(await postJson(h, '/portal/api/no-such-route', {}), NOT_FOUND);
  }

  const refused = (error) => error instanceof ConfigError && error.message === NEEDS_INTENT && error.code === undefined;
  const directory = scratchDir(t), node = await startEnabledHttpsNode({ directory });
  t.after(() => node.close());
  for (const [label, intent] of [['removed', undefined], ['off', 'off']]) {
    const env = { ...ON, DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: directory,
      ...(intent ? { DACS_INTENT_APPROVAL: intent } : {}) };
    assert.throws(() => loadConfig(env, { recorderNamespace }), refused, `intent approval ${label}`);

    const servers = openServers();
    await assert.rejects(startHarness({ env: { ...ON, ...(intent ? { DACS_INTENT_APPROVAL: intent } : {}) }, appOptions: { recorderNamespace } }), refused, `intent approval ${label}`);
    // Node lists a closed server for a few more turns.
    for (const end = Date.now() + 1000; openServers() !== servers && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(openServers(), servers, `intent approval ${label}: the refused start leaves no server open`);

    const dataDir = join(directory, `data-${label}`), port = await freePort();
    mkdirSync(dataDir, { mode: 0o700 });
    const bin = spawnBin({ binPath: BIN, env: enabledBinEnv({ node, dataDir, port, settings: { DACS_INTENT_APPROVAL: intent } }) });
    const [status] = await bin.closed;
    assert.equal(status, 2, `intent approval ${label}: ${bin.lines.join('\n')}`);
    assert.deepEqual(bin.lines, [`configuration error: ${NEEDS_INTENT}`]);
    assert.equal(await bin.listening, false);
    assert.deepEqual(readdirSync(dataDir), [], 'no database file');
    assert.equal(await connectionError(port), 'ECONNREFUSED');
  }
  assert.deepEqual(node.requests, []);
});

test("the enabled CREATE mount receives the descriptor's Start, delivery and relay by reference", async (t) => {
  const { h, captured, latest } = await boot(t, ON_ON), { switchOn } = h.app.services;
  const portal = latest('portal'), create = latest('agreementCreate');
  assert.deepEqual([captured.portal.length, captured.agreementCreate.length], [1, 1]);
  assert.ok(portal === switchOn.routeInputs.portal, 'the portal gets the descriptor\'s own options');
  assert.ok(create === switchOn.routeInputs.agreementCreate, 'the CREATE router gets the descriptor\'s own options');
  assert.ok(create.starts === switchOn.starts, 'the descriptor\'s Start');
  assert.ok(create.delivery === switchOn.delivery, 'the descriptor\'s delivery');
  assert.ok(create.relayAccess === switchOn.relayAccess, 'the descriptor\'s relay');
  assert.ok(portal.journal && portal.journal === h.app.services.clientJournal, 'the portal reads the one wallet journal');
  assertShared(portal, create);
  assertSubstitutesRefused(portal, create);
});

test('the disabled CREATE mount shares its Start, delivery and relay with the portal', async (t) => {
  const { h, latest, purchase } = await retainedOffApp(t);
  const portal = latest('portal'), create = latest('agreementCreate');
  assertShared(portal, create);
  assertSubstitutesRefused(portal, create);
  assert.ok(create.purchases === portal.purchases && create.purchases === h.app.services.purchases, 'the one switched-off purchases object');
  assert.equal(create.signedAdmission, null, 'no signed relay admission');
  assert.equal(create.delivery.gate(), 'sdk_purchases_off');
  assert.equal(create.delivery.forOperation(purchase.id).state, 'claimed', 'the shared delivery reads the retained row');
  assert.equal(h.app.services.clientJournalOpens, 1);
  assert.equal(h.app.services.switchOn, null, 'no object references are returned');
});

test("the enabled evidence mount receives the descriptor's delivery, purchase reader, recorder and journal by reference", async (t) => {
  const { h, captured, latest } = await boot(t, ON_ON);
  const { switchOn, clientJournal } = h.app.services;
  const ports = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  assert.equal(captured.evidence.length, 1);
  const evidence = latest('evidence');
  for (const name of ['delivery', 'readPurchase', 'recorder', 'journal']) assert.equal(evidence[name], ports[name], name);
  assert.ok(clientJournal && evidence.journal === clientJournal, 'the process journal');
  assert.ok(evidence.stopGuard && evidence.stopGuard === latest('agreementCreate').stopGuard, 'the CREATE stop guard');
});

test('the disabled evidence mount shares its delivery and journal with the portal and the CREATE mount', async (t) => {
  const { h, captured, latest } = await retainedOffApp(t);
  const { clientJournal, clientJournalOpens } = h.app.services;
  assert.equal(captured.evidence.length, 2);
  const [first, second] = captured.evidence;
  assert.equal(first.options.journal, captured.portal[0].options.journal, 'the enabled boot');
  assert.notEqual(first.options.journal, clientJournal, 'the restart opens a new handle');
  assert.ok(second.options.delivery && second.options.delivery === latest('portal').createDelivery, 'the retained portal delivery');
  assert.equal(second.options.delivery, latest('agreementCreate').delivery, 'the retained CREATE delivery');
  assert.equal(clientJournalOpens, 1);
  assert.ok(clientJournal && second.options.journal === clientJournal, 'the reopened process journal');
});

test('a fresh disabled app opens no CREATE journal and retains no CREATE capability', async (t) => {
  for (const [name, env] of [['off/off', OFF_OFF], ['off/on', OFF_ON]]) {
    const { h, node, origins, captured, latest } = await boot(t, env), { services } = h.app;
    const answer = await postJson(h, at(CREATE_ROUTES[0], 'some-purchase'), { start: 'start', token: 'token' });
    if (env.DACS_INTENT_APPROVAL) {
      assert.deepEqual([answer.status, answer.body.error], [409, 'sdk_purchases_off'], name);
      assert.equal(latest('agreementCreate').delivery.gate(), 'sdk_purchases_off');
    } else {
      assert.deepEqual(answer, NOT_FOUND, name);
      assert.equal(captured.agreementCreate.length, 0, `${name}: no CREATE router`);
      assert.deepEqual([latest('portal').startIntents, latest('portal').createDelivery, latest('portal').relayAccess], [null, null, null], name);
    }
    assert.equal(services.clientJournalOpens, 0, `${name}: no journal is opened`);
    assert.equal(services.clientJournal, null);
    assert.equal(existsSync(join(h.dataDir, 'wallet-journal.sqlite')), false);
    assert.equal(relayCapabilities(h), 0, `${name}: no capability`);
    assert.deepEqual([node.reads, origins], [[], []], `${name}: no request leaves the app`);
  }
});

test('disabled composition: canonical CREATE actions refuse sdk_purchases_off and Start refuses not_configured, without effects', async (t) => {
  const { h, node, origins } = await boot(t, OFF_ON);
  const user = await linkedUser(h), address = user.wallet.address;
  const { id, token } = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: address });
  const signatures = t.mock.method(user.wallet, 'signHex').mock;
  origins.length = 0;
  const rows = databaseRows(h.app.db);
  const unchanged = (label) => {
    assert.equal(relayCapabilities(h), 0, `${label}: no relay capability is issued`);
    assert.equal(databaseRows(h.app.db), rows, `${label}: no row changes`);
    assert.deepEqual([node.reads, origins, signatures.callCount(), h.app.services.clientJournalOpens], [[], [], 0, 0], `${label}: no request, signature or journal`);
  };

  const bodies = { challenge: { token, start: 'start' }, claim: { token, challengeId: 'challenge', signature: 'signature', feeCeilingOs: TEST_FEE_LIMIT.feeCeilingOs },
    pass: { token, start: 'start', hash: 'ab'.repeat(32), history: [] }, resume: { token, start: 'start' } };
  const send = async (path, body) => {
    const response = await fetch(`${h.origin}${at(path, id)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return { status: response.status, body: await response.json() };
  };
  const off = { status: 409, body: { error: 'sdk_purchases_off', message: 'sdk_purchases_off' } };
  const invalid = { status: 400, body: { error: 'invalid_request', message: 'invalid_request' } };
  for (const path of CREATE_ROUTES) {
    const body = bodies[path.split('/').at(-1)], short = Object.fromEntries(Object.entries(body).filter(([name]) => name !== 'token'));
    assert.deepEqual(await send(path, canonicalize(body)), off, path);
    const malformed = { 'not JSON': '{', 'not canonical': JSON.stringify(body, null, 1), 'a missing member': canonicalize(short), 'an extra member': canonicalize({ ...body, more: 1 }),
      'an empty body': '', 'over the size limit': canonicalize({ ...body, token: 'x'.repeat(64 * 1024) }) };
    for (const [label, bytes] of Object.entries(malformed)) assert.deepEqual(await send(path, bytes), invalid, `${path}: ${label}`);
    unchanged(path);
  }

  const start = await postJson(h, at(START_ROUTES[0], id), { token, address });
  assert.equal(start.status, 503, JSON.stringify(start.body));
  assert.deepEqual([start.body.error, start.body.message], ['not_configured', 'sdk_part_missing: P19']);
  unchanged('start');

  const answers = {};
  for (const [action, more] of Object.entries({ challenge: { address }, approve: { challengeId: 'challenge', signature: 'signature' }, handoff: {}, view: {} })) {
    answers[action] = await postJson(h, `/portal/api/purchase/${id}/${action}`, { token, ...more });
  }
  unchanged('the portal actions');
  for (const action of ['challenge', 'approve', 'handoff']) {
    assert.deepEqual([answers[action].status, answers[action].body.error, Object.hasOwn(answers[action].body, 'relayAccess')], [409, 'sdk_purchases_off', false], action);
  }
  assert.deepEqual([answers.view.status, answers.view.body.error], [503, 'not_configured']);
});

test('with purchases on the passive native relay is mounted once and refuses signed calls, and with purchases off no native relay is mounted', async (t) => {
  const address = createEphemeralWallet().address, execute = (extra) => ({ method: 'execute', params: [{ extra, data: {} }] });
  const binding = (phase) => ({ phase, address, leaseId: 'lease', hash: 'ab'.repeat(32) });
  const calls = [[DEVNET_NATIVE_BINDING_PATH, binding('bind')], [DEVNET_NATIVE_BINDING_PATH, binding('signature')], [DEVNET_NATIVE_RPC_PATH, execute('confirmTx')],
    [DEVNET_NATIVE_RPC_PATH, execute('broadcastTx')], [DEVNET_NATIVE_RPC_PATH, { method: 'nodeCall', params: [{ message: 'getLastBlockNumber', data: {} }] }]];
  for (const [name, env] of [['off/off', OFF_OFF], ['off/on', OFF_ON], ['on/on', ON_ON]]) {
    const { h, node, origins, latest } = await boot(t, env), on = env.DACS_SDK_PURCHASES === 'on', routes = inventory(h.app.app);
    // A router mounted under a prefix is listed with its own relative paths, and static folders have no route.
    t.diagnostic(`${name} routes: ${routes.map(({ method, path, listed }) => `${method} ${path}${listed ? ' (one of a list)' : ''}`).join(', ')}`);
    const portal = latest('portal');
    t.diagnostic(`${name} relay options of the portal: ${Object.keys(portal).filter((key) => /native|signed|relay/i.test(key)).join(', ')}`);
    for (const [method, path] of NATIVE_ROUTES) assert.equal(registered(routes, method, path), on ? 1 : 0, `${name}: ${method} ${path}`);
    assert.ok(routes.some(({ method, path }) => `${method} ${path}` === EMBEDDED_PROFILE), `${name}: the embedded wallet profile route`);
    assert.equal(Object.hasOwn(portal, 'nativeTransport'), false, `${name}: the portal gets no fixed native transport`);

    const [reads, sent] = [node.reads.length, origins.length];
    const headers = { origin: h.origin, [RELAY_ACCESS_HEADER]: 'x'.repeat(43) };
    if (on) {
      for (const [path, body] of calls) {
        assert.deepEqual(await postJson(h, path, body, headers), { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } }, `${path} ${JSON.stringify(body)}`);
      }
    } else {
      for (const [method, path] of NATIVE_ROUTES) {
        const response = await fetch(`${h.origin}${path}`, { method, headers });
        assert.deepEqual({ status: response.status, body: await response.json() }, NOT_FOUND, `${name}: ${method} ${path}`);
      }
    }
    assert.deepEqual([node.reads.length, origins.length], [reads, sent], `${name}: no native request reaches the node`);
  }
});

test("the admitted app keeps the three booting compositions' routes without a duplicate mount", async (t) => {
  const { address } = createEphemeralWallet(), NOT_CONFIGURED = [503, 'not_configured'], RELAY_DENIED = { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } };
  const signedPhase = { phase: 'signature', address, leaseId: 'lease', hash: 'ab'.repeat(32) }, execute = { method: 'execute', params: [{ extra: 'broadcastTx', data: {} }] };
  const cells = [
    { name: 'off/off', env: OFF_OFF, starts: 0, creates: 0, natives: 0, order: ['portal', 'evidence', '/mcp', 'last handler'] },
    { name: 'off/on', env: OFF_ON, starts: 1, creates: 1, natives: 0, order: ['portal', 'evidence', 'CREATE', '/mcp', 'last handler'] },
    { name: 'on/on', env: ON_ON, starts: 1, creates: 1, natives: 1, order: ['portal', 'evidence', 'CREATE', '/mcp', 'last handler'] },
  ];
  for (const { name, env, starts, creates, natives, order } of cells) {
    const { h, node, origins, captured, latest } = await boot(t, env), { app } = h.app, routes = inventory(app);
    // A path's own route is counted, not the guards in front of it, which are registered for a list of paths.
    const perPath = (paths) => Object.fromEntries(paths.map((path) => [path, registered(routes, 'POST', path)]));
    const each = (paths, count) => Object.fromEntries(paths.map((path) => [path, count]));
    assert.deepEqual(perPath(START_ROUTES), each(START_ROUTES, starts), `${name}: the six Start routes`);
    assert.deepEqual(perPath(CREATE_ROUTES), each(CREATE_ROUTES, creates), `${name}: the four CREATE routes`);
    assert.deepEqual(NATIVE_ROUTES.map(([method, path]) => registered(routes, method, path)), NATIVE_ROUTES.map(() => natives), `${name}: the native relay routes`);
    assert.deepEqual(mountOrder(app, captured), order, `${name}: the mount order`);
    if (!starts) assert.deepEqual(routes.filter(({ path }) => /\/(?:intent|agreement-create)\//.test(path)).map(({ path }) => path), EVIDENCE_ROUTES, `${name}: the evidence routes only`);

    assert.equal(Object.hasOwn(latest('portal'), 'nativeTransport'), false, `${name}: the portal gets no fixed native transport`);
    const [reads, sent] = [node.reads.length, origins.length], headers = { origin: h.origin, [RELAY_ACCESS_HEADER]: 'x'.repeat(43) };
    if (natives) {
      assert.deepEqual(await postJson(h, DEVNET_NATIVE_BINDING_PATH, signedPhase, headers), RELAY_DENIED, `${name}: a signed phase`);
      assert.deepEqual(await postJson(h, DEVNET_NATIVE_RPC_PATH, execute, headers), RELAY_DENIED, `${name}: execute`);
    } else for (const [method, path] of NATIVE_ROUTES) {
      const response = await fetch(`${h.origin}${path}`, { method, headers });
      assert.deepEqual({ status: response.status, body: await response.json() }, NOT_FOUND, `${name}: ${method} ${path}`);
    }
    if (starts && !natives) for (const path of START_ROUTES) {
      const { status, body } = await postJson(h, at(path, 'some-purchase'), { token: 'token', ...(path === START_ROUTES[0] ? { address } : { intent: 'intent' }) });
      assert.deepEqual([status, body.error], NOT_CONFIGURED, `${name}: ${path} is served and refuses`);
    }
    assert.deepEqual([node.reads.length, origins.length], [reads, sent], `${name}: no request leaves the app`);
  }
});

test('a retained disabled CREATE keeps the same evidence journal after restart', async (t) => {
  const { h, node, origins, latest, purchase, saved, before } = await retainedOffApp(t), { services } = h.app;
  assert.equal(services.clientJournalOpens, 1, 'one opener');
  const [reads, sent] = [node.reads.length, origins.length];
  assert.equal(await services.clientJournal.get('retained'), LARGEST_RECORD, 'the record is read back byte for byte');
  assert.equal(saved(), before, 'the delivery row is the same');
  const body = { challengeId: 'challenge', feeCeilingOs: TEST_FEE_LIMIT.feeCeilingOs, signature: 'signature', token: purchase.token };
  assert.equal((await postJson(h, at(CREATE_ROUTES[1], purchase.id), body)).body.error, 'sdk_purchases_off');
  assert.equal(saved(), before, 'a refused claim leaves the row');
  assert.equal(await services.clientJournal.get('retained'), LARGEST_RECORD);
  assert.equal(latest('agreementCreate').delivery.forOperation(purchase.id).state, 'claimed');
  assert.deepEqual([node.reads.length, origins.length, relayCapabilities(h)], [reads, sent, 0], 'nothing is sent, replayed or issued');

  const fresh = await boot(t, OFF_ON);
  assert.equal(fresh.h.app.services.clientJournalOpens, 0, 'a fresh app opens no journal');
  assert.equal(existsSync(join(fresh.h.dataDir, 'wallet-journal.sqlite')), false);
});

test('the shipped enabled construction passes no client namespace and each buyer session builds its purchase service once', async (t) => {
  const config = loadConfig({ ...ON_ON, DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: scratchDir(t) }, { recorderNamespace });
  const built = [];
  const enabled = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, logger: createLogger({ level: 'error', sink: () => {} }), fetchImpl: routedFetch(tp1Node()),
    createApp: (options) => { built.push(options); return createApp(options); } });
  t.after(() => enabled.close());
  assert.equal(built.length, 1);
  assert.equal(Object.hasOwn(built[0], 'purchaseClientNamespace'), false, 'no client namespace is forwarded');
  assert.equal(enabled.services.switchOn.startupResult.ok, true);

  const made = [];
  const createPurchaseService = (options) => {
    const service = installedClient.createPurchaseService(options);
    made.push({ options, service });
    return service;
  };
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on' }, appOptions: { purchaseClientNamespace: { ...installedClient, createPurchaseService } } });
  const { services, db } = world.h.app, sessions = () => made.filter(({ options }) => options.passiveOnly !== true);
  const buyer = await world.linkBuyer(), { operationId, handoffToken } = await world.seedPurchase(buyer);
  const signatures = t.mock.method(buyer.user.wallet, 'signHex').mock;
  const operation = services.switchOn.createSwitchOnEvidencePorts({ journal: services.clientJournal }).readPurchase(operationId, handoffToken);
  assert.equal(operation.id, operationId);
  assert.equal(sessions().length, 0);
  const purchaseRows = () => JSON.stringify(JSON.parse(databaseRows(db)).filter(([name]) => /^operation/.test(name)));
  const rows = purchaseRows(), binding = await services.switchOn.admittedBindingFor(operation);
  assert.ok(binding, 'the selector answers a binding');
  assert.equal(sessions().length, 1, 'one buyer session builds one service');
  const [{ options, service }] = sessions();
  assert.ok(binding === options.admission.binding, 'the binding of that session');
  assert.ok(world.captured.services.get(options.protocol) === service, 'the client\'s service is passed on unchanged');

  const journalRows = () => {
    const file = new DatabaseSync(world.journalPath, { readOnly: true });
    try { return databaseRows(file); } finally { file.close(); }
  };
  const journal = journalRows(), again = await services.switchOn.admittedBindingFor(operation);
  assert.equal(sessions().length, 1, 'the second selection builds no other service');
  assert.ok(again === binding, 'the same object selects the same binding');
  assert.equal(made.length - sessions().length, 0, 'no status or evidence read, so no passive reader');
  assert.equal(journalRows(), journal, 'selecting again writes no journal record');
  assert.equal(purchaseRows(), rows, 'no purchase or event row changes');
  assert.deepEqual([world.counters.sellerRequests, world.counters.walletRequests, world.counters.writes, signatures.callCount(), relayCapabilities(world.h)], [0, 0, {}, 0, 0]);
});

test('with purchases off a CREATE request that meets the stop file saves a pause for the open token of the purchase only', async (t) => {
  const { h } = await boot(t, OFF_ON), user = await linkedUser(h), accountId = accountOf(h, user), { db } = h.app;
  const { id, token } = seedHandoffPurchase(h, { accountId, wallet: user.wallet.address });
  const other = seedHandoffPurchase(h, { accountId, wallet: user.wallet.address, key: 'other', jobId: 'job-other' });
  assert.notEqual(other.id, id);
  const paused = () => db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all().map((row) => row.operation_id);
  const expires = db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?'), open = db.prepare('SELECT handoff_expires_at AS at FROM operations WHERE id = ?').get(id).at;
  const stranger = accountOf(h, await linkedUser(h)), move = db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?');
  writeFileSync(join(h.config.dataDir, 'KILL'), '');
  for (const path of CREATE_ROUTES) {
    db.prepare('DELETE FROM stop_suspensions').run();
    const send = (body, to = id) => postJson(h, at(path, to), body);
    const first = await send({});
    assert.deepEqual([first.status, first.body.error], [409, 'writes_stopped'], path);
    assert.deepEqual(await send({ token: other.token }), first, `${path}: the token of another purchase`);
    assert.deepEqual(await send({ token: 'x'.repeat(43) }), first, `${path}: a wrong token`);
    assert.deepEqual(await send({ token }, 'some-purchase'), first, `${path}: an unknown purchase`);
    expires.run(new Date(Date.now() - 1).toISOString(), id);
    assert.deepEqual(await send({ token }), first, `${path}: an expired token`);
    expires.run(open, id);
    move.run(stranger, user.wallet.address);
    assert.deepEqual(await send({ token }), first, `${path}: a wallet of another account`);
    move.run(accountId, user.wallet.address);
    assert.deepEqual(paused(), [], `${path}: nothing is saved`);
    assert.deepEqual(await send({ token }), first, `${path}: the open token`);
    assert.deepEqual(paused(), [id], `${path}: one pause`);
  }
});
