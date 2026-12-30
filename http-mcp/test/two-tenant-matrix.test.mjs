// Two buyers side by side on one app. The route and tool tables below are compared both ways with what the app really mounts in
// each composition, so a new route or tool needs a row here. Then every purchase action, purchase tool and the native relay's
// guard is asked by one buyer for what belongs to the other.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, assertNoEffect, post, routeInventory, said, snapshot, tenant, toolInventory, twoTenants, withoutEffect } from './helpers/two-tenants.mjs';
import express from 'express';
import { startHarness } from './helpers/harness.mjs';
import { savedPurchase } from './helpers/saved-purchase.mjs';
import { LISTING, SELLER, admittedSessionWorld } from './helpers/admitted-session.mjs';
import { loadedOn, routedFetch, tp1Node } from './helpers/switch-on-world.mjs';
import { START_ROUTES } from './helpers/start-routes.mjs';
import { BINDING_PATH, RPC_PATH, nodeRead, openHeldTransport, readback, seedPurchase, startRelay, testClock } from './helpers/relay-world.mjs';
import { ConfigError, loadConfig } from '../src/config.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createWalletRpcRouter } from '../src/portal/wallet-rpc.mjs';
import { RELAY_ACCESS_HEADER, createRelayAccess } from '../src/wallet/relay-access.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const UNKNOWN = 'pur_AAAAAAAAAAAAAAAA', RATE = { DACS_RATE_LIMIT_PER_MINUTE: '100000' };
const AGREEMENT = 'dacs-sr2-wallet-agreement';

// The compositions, by purchases/approval/automatic advance.
const OFF = 'off/off/off', INTENT = 'off/on/off', AUTO = 'off/off/on', ON = 'on/on/off';
const CELLS = {
  [OFF]: () => ({ env: RATE }),
  [INTENT]: () => ({ env: { ...RATE, DACS_INTENT_APPROVAL: 'on' } }),
  [AUTO]: () => ({ env: { ...RATE, DACS_PORTAL_AUTO_ADVANCE: 'on' } }),
  [ON]: () => ({ fetchImpl: routedFetch(tp1Node()), configure: loadedOn() }),
};
const EVERY = Object.keys(CELLS), APPROVAL = [INTENT, ON];

// Each route by what an answer of it is bound to: `public` names nobody's data, `bearer` and `provider` take a sign-in, and the
// others belong to one buyer's purchase, identity action, wallet link, sign-in or relay capability. The count is per composition.
const PURCHASE = '/portal/api/purchase/:id', CREATE = `${PURCHASE}/agreement-create`;
const rows = (kind, cells, lines) => lines.map((line) => [line, kind, cells]);
const ROUTES = [
  ...rows('bearer', EVERY, ['ALL /mcp']),
  ...rows('provider', EVERY, ['USE /oauth']),
  ...rows('public', EVERY, ['GET /health', 'GET /.well-known/oauth-protected-resource', 'GET /.well-known/oauth-protected-resource/mcp', 'GET /.well-known/oauth-authorization-server/oauth',
    'GET /.well-known/openid-configuration/oauth', 'GET /oauth/.well-known/oauth-authorization-server', 'GET /portal/authorize/:uid', 'GET /portal/link', 'GET /portal/purchase/:id', 'GET /portal/identity/:id',
    'USE /portal/assets', 'POST /portal/api/embedded-wallet/profile', 'POST /portal/api/stop-state']),
  ...rows('public', APPROVAL, ['USE /portal/assets', 'USE /portal/assets/intent']),
  ...rows('public', [AUTO], ['GET /portal/assets/auto-portal.js', 'GET /portal/assets/purchase-auto-advance.mjs']),
  ...rows('public', [ON], ['GET /portal/api/devnet-native-wallet-rpc', 'POST /portal/api/devnet-native-wallet-profile']),
  ...rows('sign-in', EVERY, ['view', 'challenge', 'complete'].map((action) => `POST /portal/authorize/:uid/api/${action}`)),
  ...rows('link', EVERY, ['view', 'challenge', 'complete'].map((action) => `POST /portal/api/link/${action}`)),
  ...rows('identity', EVERY, ['view', 'connected', 'proof', 'request', 'report', 'cancel'].map((action) => `POST /portal/api/identity/:id/${action}`)),
  ...rows('relay', [ON], [`POST ${BINDING_PATH}`, `POST ${RPC_PATH}`]),
  // Reads, and what changes nothing but the buyer's own row.
  ...rows('purchase read', EVERY, ['view', 'report', 'withdraw-approval', 'native-payment/readback', 'protocol/recheck', 'wallet-check'].map((action) => `POST ${PURCHASE}/${action}`)),
  ...rows('purchase read', [AUTO], [`POST ${PURCHASE}/auto/recheck`]),
  ...rows('purchase action', EVERY, ['challenge', 'approve', 'handoff', 'native-payment/lane', 'agreement/identity', 'agreement/plan', 'agreement/sign', 'completion/request', 'completion/countersign'].map((action) => `POST ${PURCHASE}/${action}`)),
  ...rows('purchase action', [ON], [`POST ${PURCHASE}/decline`]),
  ...rows('start', APPROVAL, START_ROUTES.map((action) => `POST ${PURCHASE}/${action}`)),
  ...rows('create', APPROVAL, ['challenge', 'claim', 'pass', 'resume'].map((action) => `POST ${CREATE}/${action}`)),
  ...rows('evidence', EVERY, ['journal', 'result', 'retire'].map((action) => `POST ${CREATE}/${action}`)),
  // The rate limiter across the MCP, portal API, authorization and OAuth paths.
  ...rows('public', EVERY, ['USE /mcp', 'USE /oauth', 'USE /portal/api', 'USE /portal/authorize']),
  // The error answers of the two CREATE routers.
  ...rows('public', EVERY, [`USE ${CREATE}`]),
  ...rows('public', APPROVAL, [`USE ${CREATE}`]),
];
const routesOf = (cell) => ROUTES.filter(([, , cells]) => cells.includes(cell)).map(([line]) => line).sort();
const actionsOf = (cell, kinds) => ROUTES.filter(([line, kind, cells]) => kinds.includes(kind) && cells.includes(cell) && line.startsWith('POST ')).map(([line]) => line.slice(`POST ${PURCHASE}/`.length));
const SCOPED = ['purchase read', 'purchase action', 'start', 'create', 'evidence'];

const TOOLS = ['cancel_wallet_handoff', 'get_account_status', 'get_identities', 'get_listing', 'get_profile', 'get_purchase_status', 'prepare_purchase', 'search_agents', 'start_identity_action', 'start_wallet_link', 'verify_deal'];

test('the route inventory sees lists of paths and patterns, and fails on any route it cannot read', () => {
  const noop = (_req, _res, next) => next();
  const sample = express();
  const listed = express.Router(), patterned = express.Router(), mixed = express.Router();
  listed.get('/item', noop);
  patterned.post('/step', noop);
  mixed.get('/leaf', noop);
  sample.use(['/first', '/second'], listed);
  sample.use(['/limit-a', '/limit-b'], noop);
  sample.use(/^\/pattern/, patterned);
  sample.use(/^\/guard/, noop);
  sample.use(['/mix-a', /^\/mix-b/], mixed);
  sample.get(/^\/direct/, noop);
  sample.get(['/shared-a', /^\/shared-b/], noop);
  assert.deepEqual(routeInventory(sample), [
    'GET /^\\/direct/',
    'GET /^\\/mix-b//leaf',
    'GET /^\\/shared-b/',
    'GET /first/item',
    'GET /mix-a/leaf',
    'GET /second/item',
    'GET /shared-a',
    'POST /^\\/pattern//step',
    'USE /^\\/guard/',
    'USE /limit-a',
    'USE /limit-b',
  ]);

  // A layer with a path that was not recorded, a mounted sub-app and a route with an unreadable path all fail.
  const unrecorded = express();
  unrecorded.router.stack.push({ handle: noop, slash: false, name: 'unrecorded' });
  assert.throws(() => routeInventory(unrecorded), /unreadable/);

  const nestedApp = express(), childApp = express();
  childApp.get('/hidden', noop);
  nestedApp.use(childApp);
  assert.throws(() => routeInventory(nestedApp), /unreadable/);

  const badRoute = express();
  badRoute.router.stack.push({ route: { path: {}, methods: { get: true } } });
  assert.throws(() => routeInventory(badRoute), /unreadable/);
});

test('the tenant matrix matches each purchase and intent composition', async (t) => {
  for (const cell of EVERY) {
    await t.test(cell, async (t) => {
      const h = await startHarness(CELLS[cell]());
      t.after(() => h.close());
      const found = routeInventory(h.app.app), table = routesOf(cell);
      assert.deepEqual(found.filter((line) => !table.includes(line)), [], `${cell}: mounted routes without a row`);
      assert.deepEqual(table.filter((line) => !found.includes(line)), [], `${cell}: rows without a mounted route`);
      assert.deepEqual(found, table, `${cell}: each route is mounted as often as the table says`);
      const count = (prefix, own) => found.filter((line) => line.startsWith(`POST ${prefix}/`) && own.some((action) => line.endsWith(`/${action}`))).length;
      assert.equal(count(`${PURCHASE}/intent`, START_ROUTES.map((action) => action.slice(7))), APPROVAL.includes(cell) ? 6 : 0, `${cell}: Start routes`);
      assert.equal(count(CREATE, ['challenge', 'claim', 'pass', 'resume']), APPROVAL.includes(cell) ? 4 : 0, `${cell}: CREATE routes`);
      for (const line of [`GET ${RPC_PATH}`, `POST ${RPC_PATH}`, `POST ${BINDING_PATH}`]) assert.equal(found.filter((mounted) => mounted === line).length, cell === ON ? 1 : 0, `${cell}: ${line}`);

      const { a, b } = await twoTenants(h);
      for (const buyer of [a, b]) {
        const client = await buyer.client();
        try { assert.deepEqual(await toolInventory(client), TOOLS, `${cell}: tools`); } finally { await client.close(); }
      }
      // A public page is the same for everyone and names no purchase, whoever's id is in its path.
      const page = async (id, headers) => { const answer = await fetch(`${h.origin}/portal/purchase/${id}`, { headers }); return [answer.status, (await answer.text()).replaceAll(id, 'ID')]; };
      const { id } = savedPurchase(h, a), plain = await page(id, {});
      assert.equal(plain[0], 200);
      assert.deepEqual(await page(id, b.bearer()), plain);
      assert.deepEqual(await page(UNKNOWN, {}), plain);
    });
  }

  await t.test('a composition that is refused never starts', () => {
    const env = { DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:1', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'c'.repeat(32), DACS_DATA_DIR: '/nonexistent' };
    const refused = (message) => (error) => error instanceof ConfigError && error.message === message;
    const needsApproval = refused('DACS_SDK_PURCHASES=on requires DACS_INTENT_APPROVAL=on'), auto = { DACS_PORTAL_AUTO_ADVANCE: 'on' };
    const on = { ...env, DACS_SDK_PURCHASES: 'on' };
    assert.throws(() => loadConfig({ ...on, DACS_INTENT_APPROVAL: 'off' }), needsApproval, 'on/off/off');
    assert.throws(() => loadConfig(on), needsApproval, 'on with approval left out');
    const conflict = refused('DACS_INTENT_APPROVAL=on and DACS_PORTAL_AUTO_ADVANCE=on cannot be enabled together; turn one of them off');
    assert.throws(() => loadConfig({ ...env, DACS_INTENT_APPROVAL: 'on', ...auto }), conflict, 'off/on/on');
    assert.throws(() => loadConfig({ ...on, DACS_INTENT_APPROVAL: 'on', ...auto }), (error) => error instanceof ConfigError, 'on/on/on');
    assert.throws(() => loadConfig({ ...on, DACS_INTENT_APPROVAL: 'off', ...auto }), needsApproval, 'on/off/on');
  });
});

// A purchase of each buyer, saved while purchases are off: what an earlier run left behind.
test('while purchases are off no purchase action tells one buyer about the other', async (t) => {
  for (const cell of [OFF, INTENT, AUTO]) {
    await t.test(cell, async (t) => {
      const h = await startHarness(CELLS[cell]());
      t.after(() => h.close());
      const { a, b } = await twoTenants(h), mine = savedPurchase(h, a), yours = savedPurchase(h, b);
      const active = new Set(actionsOf(cell, ['purchase action', 'create'])), evidence = new Set(actionsOf(cell, ['evidence']));
      for (const action of actionsOf(cell, SCOPED)) {
        const asked = (id, token) => withoutEffect(h, undefined, `${cell} ${action}`, async () => said(await act(h, id, action, { token, address: b.address })));
        const foreign = await asked(mine.id, yours.token);
        const expected = evidence.has(action) ? [404, 'not_found'] : active.has(action) ? [409, 'sdk_purchases_off'] : [503, 'not_configured'];
        assert.deepEqual([foreign.status, foreign.body.error], expected, action);
        assert.deepEqual(await asked(UNKNOWN, yours.token), foreign, `${action}: an unknown purchase`);
        assert.doesNotMatch(JSON.stringify(foreign.body), new RegExp(`${mine.id}|${a.accountId}|${a.address}`), action);
      }
      for (const tool of ['get_purchase_status', 'verify_deal', 'cancel_wallet_handoff']) {
        const asked = (operationId) => withoutEffect(h, undefined, `${cell} ${tool}`, () => b.call(tool, { operationId }));
        const foreign = await asked(mine.id);
        assert.deepEqual([foreign.ok, foreign.value.error], [false, tool === 'cancel_wallet_handoff' ? 'sdk_purchases_off' : 'not_configured'], tool);
        assert.deepEqual(await asked(UNKNOWN), foreign, `${tool}: an unknown purchase`);
      }
      const identities = (buyer, walletAddress) => withoutEffect(h, undefined, 'get_identities', () => buyer.call('get_identities', { walletAddress })), foreign = await identities(b, a.address);
      assert.deepEqual([foreign.ok, foreign.value.error], [false, 'wallet_not_linked']);
      assert.deepEqual(await identities(b, createEphemeralWallet().address), foreign, 'a wallet of nobody');
      assert.deepEqual((await identities(a, a.address)).value.wallets.map(({ address }) => address), [a.address]);
      // The account's own list stays its own.
      assert.deepEqual((await b.call('get_account_status')).value.purchases.map(({ operationId }) => operationId), [yours.id]);
    });
  }
});

const ORDER = { listingId: LISTING.listingId, version: LISTING.listingVersion, seller: SELLER.claim, protocol: AGREEMENT };
const tokenOf = (url) => new URLSearchParams(new URL(url).hash.slice(1)).get('t');
/** The enabled app with two buyers and what their requests may reach, counted. */
async function enabled(t) {
  const world = await admittedSessionWorld(t, { settings: { intentApproval: 'on', rateLimitPerMinute: 100_000 } }), { h, node } = world;
  const counters = () => ({ seller: world.counters.sellerRequests, signer: world.counters.walletRequests, relay: node.reads.length + node.writes.length });
  // A purchase that is prepared again opens its buyer's session, which reads the node; it may send nothing.
  const sent = () => ({ ...counters(), relay: node.writes.length });
  return { world, h, counters, sent, ...await twoTenants(h) };
}
async function prepared(buyer, idempotencyKey = 'same-key', more = {}) {
  const { ok, value } = await buyer.call('prepare_purchase', { ...ORDER, idempotencyKey, ...more });
  assert.ok(ok, JSON.stringify(value));
  return { id: value.operationId, token: tokenOf(value.approvalUrl), value };
}

test('with purchases on each buyer reads its own purchase and no other', async (t) => {
  const { world, h, counters, a, b } = await enabled(t);
  const mine = await prepared(a), yours = await prepared(b);
  assert.notEqual(mine.id, yours.id);
  assert.notEqual(mine.token, yours.token);
  const sessions = () => world.captured.protocols.length + world.captured.passive.length;

  await t.test('the tool answer, the page view and the status agree on the buyer\'s own purchase', async () => {
    for (const [buyer, own, other] of [[a, mine, yours], [b, yours, mine]]) {
      const saved = h.app.services.ops.get(buyer.accountId, own.id), view = await act(h, own.id, 'view', { token: own.token }), status = await buyer.call('get_purchase_status', { operationId: own.id });
      assert.equal(view.status, 200);
      assert.deepEqual([view.body.id, view.body.status, view.body.termsHash, view.body.terms.buyer.wallet], [saved.id, saved.status, saved.termsHash, buyer.address]);
      assert.deepEqual([own.value.operationId, status.value.operationId, status.value.status, status.value.terms.termsHash ?? saved.termsHash], [saved.id, saved.id, saved.status, saved.termsHash]);
      assert.equal(tokenOf(status.value.approvalUrl), own.token);
      for (const text of [own.value, view.body, status.value].map((value) => JSON.stringify(value))) {
        for (const foreign of [other.id, other.token]) assert.ok(!text.includes(foreign), 'an answer names the other purchase');
      }
    }
  });

  await t.test('every action refuses the other buyer\'s token as it refuses an unknown purchase', async () => {
    const before = sessions();
    for (const action of actionsOf(ON, SCOPED)) {
      const asked = (id, given) => withoutEffect(h, counters, action, async () => said(await act(h, id, action, { address: b.address, ...given })));
      const foreign = await asked(mine.id, { token: yours.token });
      assert.deepEqual([foreign.status, foreign.body.error], [404, 'not_found'], action);
      assert.deepEqual(await asked(UNKNOWN, { token: yours.token }), foreign, `${action}: an unknown purchase`);
      const bare = await asked(mine.id, {});
      if (action.startsWith('agreement-create/')) {
        assert.deepEqual([bare.status, bare.body.error], [400, 'invalid_request'], `${action}: no token`);
        assert.deepEqual(await asked(UNKNOWN, {}), bare, `${action}: unknown purchase with no token`);
      } else if (action.startsWith('intent/')) {
        assert.deepEqual([bare.status, bare.body.error], [409, 'intent_refused'], `${action}: no token`);
        assert.deepEqual(await asked(UNKNOWN, {}), bare, `${action}: unknown purchase with no token`);
      } else assert.deepEqual(bare, foreign, `${action}: no token`);
    }
    assert.equal(sessions(), before, 'a refused request opens no buyer session');
  });

  await t.test('the buyer\'s own token passes the same check, also from the other buyer\'s browser', async () => {
    const owned = actionsOf(ON, ['purchase read', 'purchase action']), answers = { view: [200, undefined], 'withdraw-approval': [200, undefined], 'native-payment/readback': [409, 'native_payment_lane_held'] };
    for (const action of owned) {
      const own = await act(h, mine.id, action, { token: mine.token, address: a.address });
      if (answers[action]) assert.deepEqual([own.status, own.body.error], answers[action], action);
      else assert.notEqual(own.body.error, 'not_found', `${action}: the account check lets the buyer through`);
      const elsewhere = await act(h, mine.id, action, { token: mine.token, address: a.address, headers: { ...b.bearer(), cookie: b.jar.header(h.origin + '/portal/api') } });
      // An approval can be withdrawn once; the second request is told so, as the same browser would be.
      if (action === 'withdraw-approval') assert.deepEqual([elsewhere.status, elsewhere.body.error], [409, 'approval_withdrawn']);
      // The first recheck after that ends the purchase, so the second finds it ended.
      else if (action === 'protocol/recheck') assert.deepEqual([own.status, own.body.status, elsewhere.status, elsewhere.body.error], [200, 'cancelled', 409, 'invalid_state']);
      else {
        // A page view, which the buyer's No answers too, also tells the server's time, which the second request reads later.
        const [later, first] = [elsewhere, own].map((answer) => { const { serverNow, ...body } = answer.body; return { serverNow, answer: said({ ...answer, body }) }; });
        assert.deepEqual(later.answer, first.answer, `${action} from the other browser`);
        assert.ok(['view', 'decline'].includes(action) ? later.serverNow >= first.serverNow : later.serverNow === undefined && first.serverNow === undefined, `${action}: the server's time`);
      }
    }
    const { body } = await act(h, mine.id, 'view', { token: mine.token, headers: b.bearer() });
    assert.equal(body.terms.buyer.wallet, a.address);
  });

  await t.test('a purchase whose wallet left its account is unknown to everyone', async () => {
    const wallet = createEphemeralWallet(), { db, services: { accounts } } = h.app;
    accounts.linkWallet({ accountId: a.accountId, address: wallet.address, challengeId: 'TEST-second-wallet' });
    const moved = savedPurchase(h, { wallet }, { key: 'moved' });
    assert.equal((await act(h, moved.id, 'view', moved)).status, 200);
    db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?').run(b.accountId, wallet.address);
    for (const action of actionsOf(ON, ['purchase read', 'purchase action'])) {
      const asked = (id) => withoutEffect(h, counters, action, async () => said(await act(h, id, action, { token: moved.token, address: wallet.address })));
      const foreign = await asked(moved.id);
      assert.deepEqual([foreign.status, foreign.body.error], [404, 'not_found'], action);
      assert.deepEqual(await asked(UNKNOWN), foreign, action);
    }
  });

  await t.test('the purchase tools refuse the other buyer\'s purchase as an unknown one', async () => {
    const before = sessions();
    for (const tool of ['get_purchase_status', 'verify_deal', 'cancel_wallet_handoff']) {
      const asked = (operationId) => withoutEffect(h, counters, tool, () => b.call(tool, { operationId }));
      const foreign = await asked(mine.id);
      assert.deepEqual([foreign.ok, foreign.value.error], [false, 'not_found'], tool);
      assert.match(foreign.value.message, /^"operation not found"$/m, tool);
      assert.deepEqual(await asked(UNKNOWN), foreign, `${tool}: an unknown purchase`);
    }
    assert.equal(sessions(), before);
    for (const tool of ['get_purchase_status', 'verify_deal']) assert.equal((await a.call(tool, { operationId: mine.id })).value.operationId, mine.id, tool);
  });

  await t.test('a tool takes no wallet of the other buyer', async () => {
    const stranger = createEphemeralWallet().address;
    for (const [tool, args, code] of [['get_identities', {}, 'wallet_not_linked'], ['prepare_purchase', { ...ORDER, idempotencyKey: 'foreign-wallet' }, 'not_found']]) {
      const asked = (walletAddress) => withoutEffect(h, counters, tool, () => b.call(tool, { ...args, walletAddress }));
      const foreign = await asked(a.address);
      assert.deepEqual([foreign.ok, foreign.value.error], [false, code], tool);
      assert.deepEqual(await asked(stranger), foreign, `${tool}: a wallet of nobody`);
    }
    assert.equal((await a.call('prepare_purchase', { ...ORDER, idempotencyKey: 'same-key', walletAddress: a.address })).value.operationId, mine.id);
  });
});

// The stop file is written after the start: a start that finds it keeps a row of its own.
test('refused purchase actions keep both buyers’ saved pauses and all other rows', async t => {
  const { h, counters, sent, a, b } = await enabled(t), mine = await prepared(a), yours = await prepared(b);
  for (const { id } of [mine, yours]) {
    h.app.services.stopGuard.commitObservation({ operationId: id, route: 'challenge' });
    assert.equal(h.app.services.stopGuard.isSuspended(id), true);
  }
  const actions = actionsOf(ON, ['purchase action']);
  assert.equal(actions.length, 10);
  // A signature answers an earlier click, so the pause refuses it. A click of the buyer passes the pause and meets the client's own
  // refusal at this step; its session reads the node, and nothing is sent. Two clicks are taken at this step and are asked below.
  const clicks = { challenge: 'invalid_state', handoff: 'invalid_state', 'native-payment/lane': 'native_payment_lane_held', 'completion/request': 'invalid_state' };
  const taken = ['agreement/identity', 'decline'], named = ['challenge', 'agreement/identity'];
  async function refused(action, { token, address }, status, code) {
    const answer = await withoutEffect(h, Object.hasOwn(clicks, action) ? sent : counters, action, () => act(h, mine.id, action, { token, address }));
    assert.deepEqual([answer.status, answer.body.error], [status, code], action);
    assert.equal(Object.hasOwn(answer.body, 'payload'), false, action);
  }
  for (const action of actions) {
    await refused(action, { token: yours.token, address: b.address }, 404, 'not_found');
    if (named.includes(action)) await refused(action, { token: mine.token, address: b.address }, 409, 'wrong_wallet');
    if (!taken.includes(action)) await refused(action, { token: mine.token, address: a.address }, 409, clicks[action] ?? 'writes_suspended');
  }
  // The buyer's own click can end the buyer's own pause, never the other buyer's.
  const others = () => ['operations WHERE id', 'stop_suspensions WHERE operation_id', 'purchase_session_recovery WHERE operation_id'].map((where) => h.app.db.prepare(`SELECT * FROM ${where} = ?`).all(yours.id)), before = others();
  assert.deepEqual(before.map((rows) => rows.length), [1, 1, 1]);
  for (const action of taken) {
    const own = await act(h, mine.id, action, { token: mine.token, address: a.address });
    assert.ok(!['not_found', 'writes_suspended'].includes(own.body.error), `${action}: ${own.body.error}`);
    assert.deepEqual(others(), before, `${action}: the other buyer's rows`);
  }
});

test('while writes are stopped only the owner token saves a pause and every answer is identical', async (t) => {
  const { h, counters, a, b } = await enabled(t), mine = await prepared(a), yours = await prepared(b);
  writeFileSync(join(h.dataDir, 'KILL'), '');
  const suspensions = () => h.app.db.prepare('SELECT operation_id FROM stop_suspensions').all().map((row) => row.operation_id);
  const recheck = async (id, body) => said(await act(h, id, 'protocol/recheck', body));
  assert.deepEqual(suspensions(), []);
  const others = () => JSON.parse(snapshot(h).rows).filter(([name]) => name !== 'stop_suspensions'), before = others(), counted = counters();

  const foreign = await withoutEffect(h, counters, 'other buyer token', () => recheck(mine.id, { token: yours.token }));
  assert.deepEqual([foreign.status, foreign.body.error], [409, 'writes_stopped']);
  assert.deepEqual(suspensions(), []);
  await withoutEffect(h, counters, 'wrong token', async () => assert.deepEqual(await recheck(mine.id, { token: 'x'.repeat(43) }), foreign));
  await withoutEffect(h, counters, 'no token', async () => assert.deepEqual(await recheck(mine.id, {}), foreign));
  await withoutEffect(h, counters, 'an unknown purchase', async () => assert.deepEqual(await recheck(UNKNOWN, { token: yours.token }), foreign));
  assert.deepEqual(suspensions(), []);

  const own = await recheck(mine.id, { token: mine.token });
  assert.deepEqual(own, foreign, 'owner answer matches foreign and unknown');
  assert.deepEqual(suspensions(), [mine.id]);
  // A repeat meets the stop again: it renews the time of the one saved pause and changes nothing else.
  const EARLIER = '2026-01-01T00:00:00.000Z';
  const pauses = () => h.app.db.prepare('SELECT * FROM stop_suspensions').all().map(({ observed_at: at, ...row }) => ({ at, row })), [first] = pauses();
  h.app.db.prepare('UPDATE stop_suspensions SET observed_at = ?').run(EARLIER);
  for (const [who, body] of [['other buyer token', { token: yours.token }], ['wrong token', { token: 'x'.repeat(43) }], ['no token', {}]]) {
    await withoutEffect(h, counters, `${who} beside a saved pause`, async () => assert.deepEqual(await recheck(mine.id, body), foreign));
  }
  assert.deepEqual(await recheck(mine.id, { token: mine.token }), foreign, 'a repeat');
  const again = pauses();
  assert.deepEqual(again.map(({ row }) => row), [first.row]);
  assert.ok(again[0].at >= first.at, 'the time of this stop, not the earlier one');
  assert.deepEqual(others(), before, 'no other table changed');
  assert.deepEqual(counters(), counted);
});

test('the same idempotency key makes one purchase for each buyer, and each tenant reuses its own prepared purchase and handoff after reopen', async (t) => {
  const { world, h, counters, sent, a, b } = await enabled(t);
  const count = () => h.app.db.prepare('SELECT count(*) AS n FROM operations').get().n;
  let mine, yours;
  await t.test('both at once', async () => {
    [mine, yours] = await Promise.all([prepared(a), prepared(b)]);
    assert.notEqual(mine.id, yours.id);
    assert.equal(count(), 2);
    assert.deepEqual([mine, yours].map(({ id }, at) => h.app.services.ops.get([a, b][at].accountId, id).terms.buyer.wallet), [a.address, b.address]);
    // A repeat while the app runs gives each buyer the same purchase again.
    assert.deepEqual([(await prepared(a)).id, (await prepared(b)).id, count()], [mine.id, yours.id, 2]);
  });

  await t.test('each tenant reuses its own prepared purchase and handoff after reopen', async () => {
    await world.restart();
    for (const [buyer, own] of [[a, mine], [b, yours]]) {
      const again = await withoutEffect(h, sent, 'a repeated prepare', () => prepared(buyer));
      assert.deepEqual([again.id, again.token], [own.id, own.token]);
      assert.equal(count(), 2);
    }
  });

  await t.test('a kept purchase is still its own buyer\'s to read', async () => {
    for (const [buyer, own, other] of [[a, mine, yours], [b, yours, mine]]) {
      const view = await act(h, own.id, 'view', { token: own.token });
      assert.deepEqual([view.status, view.body.id, view.body.terms.buyer.wallet], [200, own.id, buyer.address]);
      assert.equal((await buyer.call('get_purchase_status', { operationId: own.id })).value.operationId, own.id);
      for (const action of actionsOf(ON, ['purchase read', 'purchase action'])) {
        const asked = (id) => withoutEffect(h, counters, action, async () => said(await act(h, id, action, { token: own.token, address: buyer.address })));
        const foreign = await asked(other.id);
        assert.deepEqual([foreign.status, foreign.body.error], [404, 'not_found'], action);
        assert.deepEqual(await asked(UNKNOWN), foreign, action);
      }
      for (const tool of ['get_purchase_status', 'verify_deal']) {
        const asked = (operationId) => withoutEffect(h, counters, tool, () => buyer.call(tool, { operationId }));
        const foreign = await asked(other.id);
        assert.equal(foreign.value.error, 'not_found', tool);
        assert.deepEqual(await asked(UNKNOWN), foreign, tool);
      }
    }
  });
});

/**
 * The native relay's router alone, over the client's registered transport and the stores, sign-ins and account lookup of a running
 * app: buyers A and B each have a purchase in its payment handoff and a relay capability for it. `proof.lookup` can replace the lookup.
 */
async function directRelay(t) {
  let requestAccount;
  const clock = testClock(Date.now());
  const h = await startHarness({ env: RATE, appOptions: { routerFactories: { agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter, portal(options) {
    ({ requestAccount } = options);
    // One more route, which sets a cookie of its own and then asks for the account.
    const router = createPortalRouter(options);
    router.post('/portal/api/test-cookie', async (req, res) => {
      res.append('set-cookie', 'own=1; Path=/');
      await requestAccount(req, res).catch(() => {});
      res.end();
    });
    router.post('/portal/api/test-account', async (req, res) => {
      try { res.json({ account: await requestAccount(req, res) }); }
      catch (error) { res.status(404).json({ error: error.code }); }
    });
    return router;
  } } } });
  t.after(() => h.close());
  const buyers = await twoTenants(h), { db } = h.app, held = await openHeldTransport();
  t.after(() => held.close());
  const relayAccess = createRelayAccess({ db, now: clock.now });
  for (const [operationId, buyer] of [['pur_of_a', buyers.a], ['pur_of_b', buyers.b]]) {
    seedPurchase(db, { operationId, accountId: buyer.accountId, wallet: buyer.address, handoffExpiresAt: Date.now() + 3_600_000 });
    buyer.capability = relayAccess.mint({ operationId, phases: ['rpc', 'readback'] }).capability;
    buyer.cookies = () => ({ cookie: buyer.jar.header(h.origin + '/portal/api') });
  }
  const proof = { lookup: requestAccount };
  const relay = await startRelay({ db, transport: held.transport, clock, relayAccess, requestAccount: (req, res) => proof.lookup(req, res) });
  t.after(() => relay.close());
  return { h, held, relay, relayAccess, clock, proof, requestAccount, ...buyers };
}
const DENIED = { status: 403, error: 'relay_access_denied' };
const refusedByRelay = ({ status, body }) => assert.deepEqual({ status, error: body.error }, DENIED);

test('the native relay takes a capability only with a sign-in of its own buyer', async (t) => {
  const { h, held, relay, relayAccess, a, b, proof, requestAccount } = await directRelay(t);
  const read = (buyer) => [BINDING_PATH, readback(buyer.address)];
  const forwards = () => held.nodeRequests.length;
  const refused = async (path, body, capability, headers) => {
    const before = snapshot(h), sent = forwards();
    refusedByRelay(await relay.post(path, body, capability, headers));
    assertNoEffect(before, snapshot(h), path);
    assert.equal(forwards(), sent, 'nothing was forwarded');
  };
  // A's own read reaches the transport, which has no such payment; its own RPC call reaches the node.
  const admitted = async (headers) => {
    const sent = forwards();
    assert.deepEqual((await relay.post(RPC_PATH, nodeRead, a.capability, headers)).body.response, { chainId: 1 });
    assert.equal(forwards(), sent + 1);
    const answer = await relay.post(...read(a), a.capability, headers);
    assert.deepEqual([answer.status, answer.body.error], [500, 'not_issued']);
  };

  await t.test('its own bearer or its own signed-in browser', async () => {
    await admitted(a.bearer());
    await admitted(a.cookies());
    await admitted({ ...a.bearer(), ...a.cookies() });
  });

  await t.test('no other sign-in, whatever the capability and the body say', async () => {
    const expired = `Bearer ${a.token().slice(0, -4)}AAAA`;
    for (const headers of [{}, b.bearer(), b.cookies(), { ...a.bearer(), ...b.cookies() }, { ...b.bearer(), ...a.cookies() }, { authorization: expired }, { authorization: 'Bearer ' }, { ...a.cookies(), authorization: expired }]) {
      await refused(RPC_PATH, nodeRead, a.capability, headers);
      await refused(...read(a), a.capability, headers);
    }
    // B's own capability opens only B's own wallet.
    await refused(...read(a), b.capability, b.bearer());
    await refused(RPC_PATH, { method: 'nodeCall', params: [{ message: 'getAddressNonce', data: { address: a.address } }] }, b.capability, b.bearer());
    assert.deepEqual((await relay.post(RPC_PATH, nodeRead, b.capability, b.bearer())).status, 200);
  });

  await t.test('no sending call from either buyer', async () => {
    for (const buyer of [a, b]) await refused(RPC_PATH, { method: 'execute', params: [{ extra: 'broadcastTx', data: {} }] }, buyer.capability, buyer.bearer());
  });

  await t.test('an account lookup that names nobody, fails or names another account', async () => {
    for (const lookup of [async () => null, async () => undefined, async () => '', async () => { throw new Error('TEST-lookup'); }, async () => b.accountId]) {
      proof.lookup = lookup;
      await refused(RPC_PATH, nodeRead, a.capability, a.bearer());
      await refused(...read(a), a.capability, a.bearer());
    }
    proof.lookup = requestAccount;
    await admitted(a.bearer());
  });

  await t.test('no purchase or wallet that left the account', async () => {
    const { db } = h.app, wallet = db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?');
    wallet.run(b.accountId, a.address);
    for (const buyer of [a, b]) await refused(RPC_PATH, nodeRead, a.capability, buyer.bearer());
    wallet.run(a.accountId, a.address);
    const terms = db.prepare('SELECT terms FROM operations WHERE id = ?').get('pur_of_a').terms, save = db.prepare("UPDATE operations SET terms = ? WHERE id = 'pur_of_a'");
    save.run(JSON.stringify({ buyer: { accountId: a.accountId, wallet: b.address } }));
    await refused(RPC_PATH, nodeRead, a.capability, a.bearer());
    save.run(terms);
    await admitted(a.bearer());
  });

  await t.test('no operation that is not a purchase', async () => {
    const { db } = h.app, setKind = db.prepare("UPDATE operations SET kind = ? WHERE id = 'pur_of_a'");
    setKind.run('identity');
    try {
      await refused(...read(a), a.capability, a.bearer());
      await refused(RPC_PATH, nodeRead, a.capability, a.bearer());
    } finally {
      setKind.run('purchase');
    }
    await admitted(a.bearer());
  });

  await t.test('no router without the lookup, the purchases or the accounts', () => {
    const options = { config: h.config, nativeTransport: held.transport, relayAccess, requestAccount, operations: h.app.services.ops, accounts: h.app.services.accounts };
    createWalletRpcRouter(options);
    for (const name of ['requestAccount', 'operations', 'accounts']) {
      for (const incomplete of [{ ...options, [name]: undefined }, { ...options, [name]: null }, { ...options, [name]: {} }]) {
        assert.throws(() => createWalletRpcRouter(incomplete), { name: 'TypeError', message: 'the native wallet relay requires requestAccount, operations and accounts' }, name);
      }
    }
  });
});

test('the native relay asks for the sign-in again at the request\'s turn and before its answer', async (t) => {
  const { h, relay, a, b, proof, requestAccount } = await directRelay(t);
  const { db } = h.app, sessions = db.prepare("DELETE FROM oidc_models WHERE model = 'Session'");
  const rpc = (headers) => relay.post(RPC_PATH, nodeRead, a.capability, headers);

  await t.test('a sign-in that ends while the request waits behind an earlier one', async (t) => {
    // The first request stops inside its own account check at its turn; the second one is admitted and waits for that turn.
    const reached = Promise.withResolvers(), release = Promise.withResolvers(), queued = Promise.withResolvers();
    t.after(() => release.resolve());
    let first = 0, second = 0;
    proof.lookup = async (req, res) => {
      const account = await requestAccount(req, res);
      if (req.headers['x-test'] === 'first' && (first += 1) === 2) { reached.resolve(); await release.promise; }
      if (req.headers['x-test'] === 'second' && (second += 1) === 1) queueMicrotask(queued.resolve);
      return account;
    };
    const holding = rpc({ ...a.bearer(), 'x-test': 'first' });
    await reached.promise;
    const early = await Promise.race([relay.post(RPC_PATH, nodeRead, a.capability, b.bearer()), new Promise((resolve) => setTimeout(resolve, 5000, 'waits').unref())]);
    assert.notEqual(early, 'waits', 'a foreign request is refused before the queue');
    refusedByRelay(early);
    const waits = rpc({ ...a.cookies(), 'x-test': 'second' });
    await queued.promise;
    const kept = db.prepare("SELECT * FROM oidc_models WHERE model = 'Session'").all();
    assert.ok(kept.length >= 2);
    sessions.run();
    release.resolve();
    assert.equal((await holding).status, 200, 'the bearer of the first request is still good');
    refusedByRelay(await waits);
    assert.equal(second, 2, 'the second request was refused at its turn');
    for (const row of kept) db.prepare(`INSERT INTO oidc_models (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
    assert.equal((await rpc(a.cookies())).status, 200, 'the same browser again');
  });

  await t.test('a sign-in that ends while the transport answers', async () => {
    let calls = 0;
    proof.lookup = async (req, res) => ((calls += 1) === 3 ? null : requestAccount(req, res));
    refusedByRelay(await rpc(a.bearer()));
    assert.equal(calls, 3, 'before the queue, at the turn and after the call');
  });
});

test('the account lookup of a relay request leaves no cookie and writes no row', async (t) => {
  const { h, relay, a } = await directRelay(t);
  const twice = async (cookie) => {
    const answers = [];
    for (let time = 0; time < 2; time += 1) {
      const before = snapshot(h), answer = await fetch(relay.origin + RPC_PATH, { method: 'POST', headers: { 'content-type': 'application/json', [RELAY_ACCESS_HEADER]: a.capability, cookie }, body: JSON.stringify(nodeRead) });
      await answer.arrayBuffer();
      assertNoEffect(before, snapshot(h), 'the lookup');
      answers.push([answer.status, answer.headers.get('set-cookie')]);
    }
    return answers;
  };
  const live = a.jar.header(h.origin + '/portal/api'), [name] = live.split('=');
  const stale = live.replace(/=[^;]+/, '=no-such-session');
  assert.deepEqual(await twice(stale), [[403, null], [403, null]], `a stale ${name}`);
  assert.deepEqual(await twice(`${live}; _interaction=no-such-interaction; _interaction_resume=no-such-interaction`), [[200, null], [200, null]]);

  // A route that set a cookie of its own before the lookup still sends exactly that one.
  for (const cookie of [stale, live]) {
    const answer = await fetch(`${h.origin}/portal/api/test-cookie`, { method: 'POST', headers: { cookie } });
    assert.deepEqual(answer.headers.getSetCookie(), ['own=1; Path=/']);
  }
});

test('the account lookup refuses an account that no longer exists', async (t) => {
  const { h, a } = await directRelay(t), gone = await tenant(h);
  const cookies = (buyer) => ({ cookie: buyer.jar.header(h.origin + '/portal/api') });
  const ask = (headers) => withoutEffect(h, undefined, 'account lookup', async () => {
    const answer = await post(h, '/portal/api/test-account', {}, headers);
    assert.deepEqual(answer.headers.getSetCookie(), []);
    return said(answer);
  });
  assert.deepEqual(await ask({}), { status: 200, body: { account: null } });
  for (const headers of [gone.bearer(), cookies(gone), { ...gone.bearer(), ...cookies(gone) }]) {
    assert.deepEqual(await ask(headers), { status: 200, body: { account: gone.accountId } });
  }
  h.app.db.prepare('DELETE FROM wallets WHERE account_id = ?').run(gone.accountId);
  h.app.db.prepare('DELETE FROM accounts WHERE id = ?').run(gone.accountId);
  for (const headers of [gone.bearer(), cookies(gone), { ...gone.bearer(), ...cookies(gone) }, { ...a.bearer(), ...cookies(gone) }, { ...gone.bearer(), ...cookies(a) }]) {
    assert.deepEqual(await ask(headers), { status: 404, body: { error: 'not_found' } });
  }
  for (const headers of [a.bearer(), cookies(a)]) {
    assert.deepEqual(await ask(headers), { status: 200, body: { account: a.accountId } });
  }
});
