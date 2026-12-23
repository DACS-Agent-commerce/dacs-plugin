// SDK purchases on: which buyer session a purchase call reaches. A session is an account and one of its linked wallets,
// proven by the wallet-link challenge. A call whose credential has expired, or whose purchase names a wallet the account
// has not proven, answers not_found before any session or node read. The node is a scripted double on an .invalid
// origin. A proven session reaches the client's own operation checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { linkedUser, tool } = await import('./helpers/flows.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { FIXTURE_CHAIN, NODE_ORIGIN, accountOf, capturedClient, openClientService, outsideRecovery, postJson, prepareArgs, recoveryRow, recoveryWorld,
  seedHandoffPurchase, signingPurchase, switchOnHarness, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { createStartIntents } = await import('../src/portal/start-intent.mjs');
const { OFFLINE_PROFILE, DEVNET_SOURCE } = await import('../public/portal-intent/intent.mjs');

const clientRefusal = code => error => error.code === code && error.cause === undefined;
const sessionRefusals = {
  issueApprovalChallenge: 'agreement_payment_held', approve: 'agreement_payment_held', prepareHandoff: 'agreement_payment_held',
  nativePaymentLane: 'native_payment_lane_held', reportWalletResult: 'agreement_payment_held', cancel: 'not_found', agreementIdentity: 'dacs_protocol_unavailable',
  agreementPlan: 'dacs_protocol_unavailable', agreementSubmit: 'dacs_protocol_unavailable', completionRequest: 'dacs_protocol_unavailable',
  completionCountersign: 'dacs_protocol_unavailable', protocolRecheck: 'dacs_protocol_unavailable',
};
const PASSIVE = ['status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning'];
// Every purchase action except prepare, each called with a purchase id and its handoff token.
const ACTIONS = ['issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane', 'reportWalletResult', 'cancel', 'agreementIdentity',
  'agreementPlan', 'agreementSubmit', 'completionRequest', 'completionCountersign', 'protocolRecheck'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** Each passive reader of `purchases` refuses not_configured naming the missing passive reader, as with purchases off. */
function assertPassiveAsOff(purchases, purchase, label, check) {
  for (const name of PASSIVE) {
    assert.throws(() => purchases[name](purchase.id, purchase.token), (error) => error.code === 'not_configured' && error.message === 'sdk_part_missing: P19' && error.cause === undefined, `${label}: ${name}`);
    check(0);
  }
}

test('a portal purchase action whose stored handoff expiry has passed, is missing or is malformed answers 404 not_found before any buyer session or node read, never a server error', async (t) => {
  const { h, node, observe } = await switchOnHarness(t);
  const user = await linkedUser(h);
  const accountId = accountOf(h, user);
  const reads = node.reads.length;
  for (const [label, handoffExpiresAt] of [['expired', new Date(Date.now() - 1000).toISOString()], ['missing', null], ['malformed', 'bad']]) {
    const purchase = seedHandoffPurchase(h, { accountId, wallet: user.wallet.address, key: label, handoffExpiresAt });
    const check = observe();
    const answer = await postJson(h, `/portal/api/purchase/${purchase.id}/approve`, { token: purchase.token, challengeId: 'c', signature: 's' });
    assert.deepEqual([answer.status, answer.body.error, answer.body.cause], [404, 'not_found', undefined], label);
    check(0);
    await assert.rejects(h.app.services.purchases.prepareHandoff({ operationId: purchase.id, token: purchase.token }), clientRefusal('not_found'), label);
    check(0);
  }
  assert.equal(node.reads.length, reads, 'no buyer session was bound');
  const open = seedHandoffPurchase(h, { accountId, wallet: user.wallet.address, key: 'open' });
  const check = observe();
  await assert.rejects(h.app.services.purchases.prepareHandoff({ operationId: open.id, token: open.token }), clientRefusal('agreement_payment_held'), 'an open handoff reaches the client');
  check(2, open.id);
  assert.equal(node.reads.length - reads, 2);
});

test('an expired MCP bearer token is refused 401 before any purchase session lookup or node read', async (t) => {
  const { h, node } = await switchOnHarness(t);
  const user = await linkedUser(h);
  const reads = node.reads.length;
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'prepare_purchase', arguments: { listingId: 'fixture-report', version: 1, seller: user.wallet.claim, idempotencyKey: 'expired', protocol: 'dacs-sr2-wallet-agreement' } } };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + DAY_MS });
  let response;
  try {
    response = await fetch(h.mcpUrl, { method: 'POST', body: JSON.stringify(call),
      headers: { authorization: `Bearer ${user.token()}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(response.status, 401);
  assert.match(response.headers.get('www-authenticate'), /expired/);
  assert.equal(node.reads.length, reads);
});

test("account A's purchase naming B's linked wallet is refused not_found on the MCP and portal paths before B's reader or any effect", async (t) => {
  const { h, node, observe } = await switchOnHarness(t);
  const [a, b] = [await linkedUser(h), await linkedUser(h)];
  const check = observe();
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, b, 'b-1')), clientRefusal('dacs_protocol_unavailable'), 'B\'s session is bound');
  check(2);
  assert.deepEqual(node.reads, Array(4).fill('getBlockByNumber'));
  const crossed = seedHandoffPurchase(h, { accountId: accountOf(h, a), wallet: b.wallet.address, key: 'crossed' });
  const reads = node.reads.length;
  const rows = databaseRows(h.app.db);
  const noEffects = observe();
  const mcp = await tool(h, a, 'cancel_wallet_handoff', { operationId: crossed.id });
  assert.deepEqual([mcp.error, JSON.parse(mcp.raw.content[0].text).cause], ['not_found', undefined], 'MCP');
  noEffects(0);
  const portal = await postJson(h, `/portal/api/purchase/${crossed.id}/handoff`, { token: crossed.token });
  assert.deepEqual([portal.status, portal.body.error, portal.body.cause], [404, 'not_found', undefined], 'portal');
  noEffects(0);
  assert.equal(node.reads.length, reads, 'neither B\'s reader nor a new one was used');
  assert.equal(databaseRows(h.app.db), rows);
});

test("the purchase facade routes every member by startup state and buyer session: the five passive readers refuse as with purchases off in every state, and each action answers the startup code, not_found without a proven session, or the client refusal with one", async (t) => {
  const { h: failed, observe: observeFailed } = await switchOnHarness(t, { node: tp1Node({ chainIdentity: FIXTURE_CHAIN }) });
  const failedUser = await linkedUser(failed);
  const failedPurchase = seedHandoffPurchase(failed, { accountId: accountOf(failed, failedUser), wallet: failedUser.wallet.address });
  const checkFailed = observeFailed();
  assertPassiveAsOff(failed.app.services.purchases, failedPurchase, 'startup failed', checkFailed);
  await assert.rejects(failed.app.services.purchases.prepare(prepareArgs(failed, failedUser)), clientRefusal('tp1_connection_unverified'), 'startup failed: prepare');
  checkFailed(0);
  for (const name of ACTIONS) {
    await assert.rejects(failed.app.services.purchases[name]({ operationId: failedPurchase.id, token: failedPurchase.token }), clientRefusal('tp1_connection_unverified'), `startup failed: ${name}`);
    checkFailed(0);
  }

  const { h, node, observe } = await switchOnHarness(t);
  const { purchases } = h.app.services;
  const user = await linkedUser(h);
  const proven = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address, key: 'proven' });
  const unproven = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: `0x${'cd'.repeat(32)}`, key: 'unproven' });
  const check = observe();
  assertPassiveAsOff(purchases, proven, 'bound', check);
  await assert.rejects(purchases.prepare({ ...prepareArgs(h, user), accountId: 'acct_without_wallets' }), clientRefusal('not_found'), 'no proven session: prepare');
  check(0);
  await assert.rejects(purchases.prepare(prepareArgs(h, user)), clientRefusal('dacs_protocol_unavailable'), 'proven session: prepare');
  check(2);
  assert.deepEqual(node.reads, Array(4).fill('getBlockByNumber'));
  for (const name of ACTIONS) {
    await assert.rejects(purchases[name]({ operationId: unproven.id, token: unproven.token }), clientRefusal('not_found'), `no proven session: ${name}`);
    check(0);
    await assert.rejects(purchases[name]({ operationId: proven.id, token: proven.token }), clientRefusal(sessionRefusals[name]), `proven session: ${name}`);
    check(1, name === ACTIONS[0] ? proven.id : undefined);
  }

  h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(user.wallet.address);
  const unlinked = observe();
  for (const name of ACTIONS) {
    await assert.rejects(purchases[name]({ operationId: proven.id, token: proven.token }), clientRefusal('not_found'), `unlinked: ${name}`);
    unlinked(0);
  }
  assertPassiveAsOff(purchases, proven, 'unlinked', unlinked);
});

test("after buyer session A ends by unlinking its wallet, A's next action refuses not_found before a bind, node read or write, and B's bound session still reaches the client", async (t) => {
  const { h, node, observe } = await switchOnHarness(t);
  const [a, b] = [await linkedUser(h), await linkedUser(h)];
  const purchaseOfA = seedHandoffPurchase(h, { accountId: accountOf(h, a), wallet: a.wallet.address, key: 'a' });
  const check = observe();
  await assert.rejects(h.app.services.purchases.prepareHandoff({ operationId: purchaseOfA.id, token: purchaseOfA.token }), clientRefusal('agreement_payment_held'), 'A\'s session is bound');
  check(2, purchaseOfA.id);
  assert.deepEqual(node.reads, Array(4).fill('getBlockByNumber'));
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, b, 'b-1')), clientRefusal('dacs_protocol_unavailable'), 'B\'s session is bound');
  check(2);
  assert.deepEqual(node.reads, Array(6).fill('getBlockByNumber'));
  h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(a.wallet.address);
  const remaining = observe();
  const reads = node.reads.length;
  const rows = databaseRows(h.app.db);
  await assert.rejects(h.app.services.purchases.prepareHandoff({ operationId: purchaseOfA.id, token: purchaseOfA.token }), clientRefusal('not_found'));
  remaining(0);
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, a, 'a-after-end')), clientRefusal('not_found'));
  remaining(0);
  assert.equal(node.reads.length, reads, 'the ended session bound nothing and read nothing');
  assert.equal(h.app.db.prepare('SELECT COUNT(*) AS n FROM agreement_create_events').get().n, 0);
  assert.equal(databaseRows(h.app.db), rows);
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, b, 'b-2')), clientRefusal('dacs_protocol_unavailable'), 'B is still served by its own session');
  remaining(1);
  assert.equal(node.reads.length - reads, 1, 'B rechecked authority without binding again');
  assert.equal(databaseRows(h.app.db), rows);
});

test('a restart after a buyer session bound and before any effect holds the purchase before another session can bind', async (t) => {
  const origins = [];
  const { h, node, observe } = await switchOnHarness(t, { origins });
  const user = await linkedUser(h);
  const purchase = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
  const check = observe();
  await assert.rejects(h.app.services.purchases.prepareHandoff({ operationId: purchase.id, token: purchase.token }), clientRefusal('agreement_payment_held'));
  check(2, purchase.id);
  assert.deepEqual(node.reads, Array(4).fill('getBlockByNumber'));
  const rows = outsideRecovery(h), saved = recoveryRow(h, purchase.id);
  await h.restart();
  const reopened = observe();
  const reads = node.reads.length;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(node.reads.length, reads, 'the restarted app bound no session on its own');
  assert.deepEqual(outsideRecovery(h), rows);
  const row = recoveryRow(h, purchase.id);
  assert.deepEqual([row.state, row.revision], ['recovered', saved.revision + 2]);
  assert.deepEqual(origins.filter((origin) => ![NODE_ORIGIN, h.chain.url, h.directory.url].includes(origin)), [], 'no seller request');
  await assert.rejects(h.app.services.purchases.prepareHandoff({ operationId: purchase.id, token: purchase.token }), { code: 'recovery_held' });
  reopened(0);
  assert.equal(node.reads.length, reads);
  assert.deepEqual(outsideRecovery(h), rows);
});

test("a restart in the middle of a purchase recovers by readback only: the saved row is joined, the purchase stays read-back-only and nothing is signed or sent", async t => {
  const { createLaneView, walletLane } = await import('../src/portal/agreement-create-lane.mjs');
  const world = await recoveryWorld(t), { h, entries, effects, node, accountId, wallet } = world;
  const { args, send } = await signingPurchase(world), { operationId } = args;
  const before = effects();
  await h.app.services.purchases.prepareHandoff(args).catch(() => {});
  assert.equal(entries.length, 1);
  const saved = entries[0].row;
  assert.ok(saved, 'the reservation must exist before Agreement delivery');
  const { accounts, switchOn, clientJournal } = h.app.services;
  assert.deepEqual([saved.operation_id, saved.account_id, saved.wallet, saved.binding_generation, saved.startup_binding_digest],
    [operationId, accountId, wallet, accounts.walletLinkGeneration(wallet), switchOn.currentBindingDigest()]);
  assert.deepEqual([saved.state, saved.revision], ['active', 1]);
  assert.ok(saved.start_id && saved.delivery_id);
  assert.equal((await send()).error.code, 'outcome_unknown');
  const [delivery] = h.app.db.prepare('SELECT * FROM agreement_create_deliveries').all();
  assert.deepEqual([delivery.delivery_id, delivery.state], [saved.delivery_id, 'issued']);
  const request = JSON.parse(Buffer.from(delivery.request_bytes).toString());
  const lane = walletLane({ network: request.network, chainIdentity: request.transaction.content.chainIdentity, address: wallet });
  const view = createLaneView({ journal: clientJournal });
  await view.put(lane, { stage: 'broadcast-started' });
  const value = await view.get(lane), records = outsideRecovery(h), reads = node.reads.length;
  assert.equal(value.stage, 'broadcast-started');
  const count = table => records.find(([name]) => name === table)[1].length;
  assert.deepEqual(effects(), before);
  await h.restart();
  const logs = h.logs.map(line => JSON.parse(line)).filter(e => e.event === 'purchase_recovery_readback' && e.operationId === operationId);
  assert.equal(logs.length, 1);
  const { outcome } = logs[0];
  assert.deepEqual([outcome.delivery, outcome.laneStage, outcome.finished, outcome.operationEvents, outcome.deliveryEvents],
    ['issued', 'broadcast-started', false, count('operation_events'), count('agreement_create_events')]);
  assert.deepEqual(h.app.services.switchOn.delivery.effectAuthority(operationId), { ok: false, reason: 'recovery_held' });
  const recovered = recoveryRow(h, operationId);
  assert.deepEqual({ ...recovered }, { ...saved, revision: 3, state: 'recovered', updated_at: recovered.updated_at });
  assert.deepEqual(node.reads.slice(reads), ['getBlockByNumber', 'getBlockByNumber']);
  const check = async () => {
    assert.deepEqual(outsideRecovery(h), records);
    assert.deepEqual(await createLaneView({ journal: h.app.services.clientJournal }).get(lane), value);
    assert.deepEqual(effects(), before);
    assert.equal(entries.length, 1);
  };
  await check();
  await assert.rejects(h.app.services.purchases.prepareHandoff(args), { code: 'recovery_held', details: { cause: 'recovery_readback_only' } });
  await check();
});

function startRegistry() {
  const address = 'buyer';
  const terms = { buyer: { wallet: address }, domain: { mode: 'public-chain-read' },
    protocol: { profile: OFFLINE_PROFILE, jobId: '0'.repeat(26), transportBinding: { source: DEVNET_SOURCE } } };
  const operation = id => ({ id, accountId: 'buyer', terms, termsHash: 'terms', expiresAt: new Date(10000).toISOString(),
    state: { protocol: { listing: {}, identity: { bundle: {} } } } });
  const purchases = { portalOperation: operation, agreementIdentity: async ({ operationId }) => ({ operation: operation(operationId) }) };
  const records = createStartIntents({ purchases, accounts: { walletOwner: () => 'buyer' }, chain: { getAddressNonce: async () => 0 },
    maxRecords: 2, reservedStartId: id => 'reserved-' + id, now: () => 1 });
  const routes = new Map();
  records.mount({ post: (path, _json, action) => routes.set(path.split('/').at(-1), action) },
    { api: x => x, json: null, purchaseView: (_op, extra) => extra, address: x => x });
  const start = async id => (await routes.get('start')({ params: { id }, body: { address, token: 'token' } })).start.intent.id;
  return { records, start };
}

test("the first Start of a purchase takes the reserved id once and a later Start gets its own id, so the replaced Start stays unknown", async () => {
  const { records, start } = startRegistry();
  assert.equal(await start('A'), 'reserved-A');
  assert.notEqual(await start('A'), 'reserved-A');
  assert.throws(() => records.admit('A', 'token', 'reserved-A'), { code: 'intent_refused' });
});

test("a purchase's later Start still gets its own id after other purchases' Starts pushed it out of the registry's size limit, so its replaced first Start stays unknown", async () => {
  const { records, start } = startRegistry();
  assert.equal(await start('A'), 'reserved-A');
  assert.equal(await start('D'), 'reserved-D');
  const second = await start('A');
  assert.notEqual(second, 'reserved-A');
  const replaced = () => records.admit('A', 'token', 'reserved-A');
  assert.throws(replaced, { code: 'intent_refused' });
  await start('B');
  await start('C');
  assert.equal(records.current('A'), null);
  const third = await start('A');
  assert.notEqual(third, second);
  assert.notEqual(third, 'reserved-A');
  assert.throws(replaced, { code: 'intent_refused' });
});

test("a failed Start consumes the reserved id before the record is built", () => {
  const address = 'buyer', operation = { id: 'purchase', state: { protocol: {} }, expiresAt: new Date(5000).toISOString() };
  let offers = 0;
  const registry = createStartIntents({ reservedStartId: () => { offers++; return 'reserved'; } });
  assert.throws(() => registry.issue({ ...operation, state: null }, address), TypeError);
  assert.notEqual(registry.issue(operation, address).id, 'reserved');
  assert.equal(offers, 1);
});

// Without a wallet context the client refuses an Agreement purchase before it counts the unpaid ones, so the limit is
// asked of the client service the server composed.
test('the composed client service refuses a second unpaid purchase for the same account and writes nothing', async (t) => {
  const { services, purchaseClientNamespace } = capturedClient();
  const { h, node, observe } = await switchOnHarness(t, { appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h), service = await openClientService(h, user, services);
  seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
  const args = prepareArgs(h, user, 'second-unpaid');
  delete args.protocol;
  const check = observe(), reads = node.reads.length, rows = databaseRows(h.app.db);
  await assert.rejects(service.prepare(args), clientRefusal('unpaid_purchase_account_limit'));
  check(1);
  assert.equal(node.reads.length - reads, 1);
  assert.equal(databaseRows(h.app.db), rows);
});
