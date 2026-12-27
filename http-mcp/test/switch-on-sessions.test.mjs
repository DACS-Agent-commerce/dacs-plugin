// SDK purchases on: which buyer session a purchase call reaches. A session is an account and one of its linked wallets,
// proven by the wallet-link challenge. A call whose credential has expired, or whose purchase names a wallet the account
// has not proven, answers not_found before any session or node read. The node is a scripted double on an .invalid
// origin. A proven session reaches the client's own operation checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
const { contentHash } = await import('@kynesyslabs/dacs');
const client = await import('@kynesyslabs/dacs-client');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');
const { linkedUser, tool, toolRaw } = await import('./helpers/flows.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { agreementModeServer } = await import('./helpers/installed-purchases.mjs');
const { FIXTURE_CHAIN, NODE_ORIGIN, accountOf, outsideRecovery, postJson, prepareArgs, purchaseArgs, recordingClient,
  recoveryRow, recoveryWorld, saveRow, seedHandoffPurchase, signingPurchase, switchOnHarness, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { createStartIntents } = await import('../src/portal/start-intent.mjs');
const { tp1WireProfile } = await import('../public/portal/tp1-profile.mjs');
const { START_ROUTES, startBody } = await import('./helpers/start-routes.mjs');

const clientRefusal = code => error => error.code === code && error.cause === undefined;
// A step of a new order on a purchase that saved no Listing stops at the seller gate, before the client.
const sessionRefusals = {
  issueApprovalChallenge: 'seller_listing_unverified', approve: 'agreement_payment_held', prepareHandoff: 'agreement_payment_held',
  nativePaymentLane: 'native_payment_lane_held', reportWalletResult: 'agreement_payment_held', cancel: 'not_found', agreementIdentity: 'seller_listing_unverified',
  agreementPlan: 'seller_listing_unverified', agreementSubmit: 'seller_listing_unverified', completionRequest: 'invalid_state',
  completionCountersign: 'invalid_state', protocolRecheck: 'seller_listing_unverified',
  agreementDelegation: 'seller_listing_unverified', agreementIdentityAccept: 'seller_listing_unverified', agreementContextAccept: 'seller_listing_unverified',
};
const PASSIVE = ['status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning', 'nativePaymentLaneRead'];
// Every purchase action except prepare, each called with a purchase id and its handoff token.
const ACTIONS = ['issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane', 'reportWalletResult', 'cancel', 'agreementIdentity',
  'agreementPlan', 'agreementSubmit', 'completionRequest', 'completionCountersign', 'protocolRecheck', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept'];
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
  // Five reads build the session and one checks authority for the action.
  check(6, open.id);
  assert.equal(node.reads.length - reads, 6);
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
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, b, 'b-1')), clientRefusal('listing_not_transactable'), 'B\'s session is bound');
  // The Listing check reads authority once more.
  check(7);
  assert.deepEqual(node.reads, Array(9).fill('getBlockByNumber'));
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

test('the purchase facade routes every member by startup state and buyer session, refusing passive reads after failed binding and answering after success while actions retain their checks', async (t) => {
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
  // A purchase saves the hash of its own terms.
  h.app.db.prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run(contentHash(h.app.services.ops.get(accountOf(h, user), proven.id).terms), proven.id);
  const unproven = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: `0x${'cd'.repeat(32)}`, key: 'unproven' });
  const check = observe();
  const { portalOperation } = purchases;
  assert.equal(portalOperation(proven.id, proven.token).id, proven.id);
  check(0);
  await assert.rejects(purchases.prepare({ ...prepareArgs(h, user), accountId: 'acct_without_wallets' }), clientRefusal('not_found'), 'no proven session: prepare');
  check(0);
  // The buyer's saved purchases are open, so the client's own limit answers, before any Listing check.
  await assert.rejects(purchases.prepare(prepareArgs(h, user)), (error) => error.code === 'unpaid_purchase_account_limit' && error.cause === undefined, 'proven session: prepare');
  check(6);
  assert.deepEqual(node.reads, Array(8).fill('getBlockByNumber'));
  for (const name of ACTIONS) {
    await assert.rejects(purchases[name]({ operationId: unproven.id, token: unproven.token }), clientRefusal('not_found'), `no proven session: ${name}`);
    check(0);
    await assert.rejects(purchases[name]({ operationId: proven.id, token: proven.token }), clientRefusal(sessionRefusals[name]), `proven session: ${name}`);
    // The client reads the node once per call; the seller gate refuses before it.
    check(sessionRefusals[name] === 'seller_listing_unverified' ? 0 : 1, name === ACTIONS[0] ? proven.id : undefined);
  }

  const { operation: { accountId, id }, handoffToken: token } = h.app.services.ops.createIdempotent(purchaseArgs(h, user));
  const read = { accountId, operationId: id };
  const linked = observe();
  const snapshot = portalOperation(id, token);
  assert.ok(purchases.status(accountId, id).approvalUrl);
  assert.equal(purchases.portalEvidence(snapshot).actionable, true);
  assert.equal(purchases.planRunning(snapshot), false);
  assert.equal((await purchases.verifyDeal(read)).verification.outcome, 'readback_only');
  await assert.rejects(purchases.nativePaymentLaneRead({ operationId: id, token }), { code: 'native_payment_lane_held' });
  linked(0);

  h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(user.wallet.address);
  const unlinked = observe();
  for (const name of ACTIONS) {
    await assert.rejects(purchases[name]({ operationId: proven.id, token: proven.token }), clientRefusal('not_found'), `unlinked: ${name}`);
    unlinked(0);
  }
  assert.throws(() => portalOperation(id, token), { code: 'not_found' });
  assert.equal(purchases.status(accountId, id).approvalUrl, null);
  assert.equal(purchases.portalEvidence(snapshot).actionable, false);
  assert.equal(purchases.planRunning(snapshot), false);
  await assert.rejects(purchases.verifyDeal(read), { code: 'not_found' });
  await assert.rejects(purchases.nativePaymentLaneRead({ operationId: id, token }), { code: 'not_found' });
  unlinked(0);
});

test("after buyer session A ends by unlinking its wallet, A's next action refuses not_found before a bind, node read or write, and B's bound session still reaches the client", async (t) => {
  const { h, node, observe } = await switchOnHarness(t);
  const [a, b] = [await linkedUser(h), await linkedUser(h)];
  const purchaseOfA = seedHandoffPurchase(h, { accountId: accountOf(h, a), wallet: a.wallet.address, key: 'a' });
  const check = observe();
  await assert.rejects(h.app.services.purchases.prepareHandoff({ operationId: purchaseOfA.id, token: purchaseOfA.token }), clientRefusal('agreement_payment_held'), 'A\'s session is bound');
  check(6, purchaseOfA.id);
  assert.deepEqual(node.reads, Array(8).fill('getBlockByNumber'));
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, b, 'b-1')), clientRefusal('listing_not_transactable'), 'B\'s session is bound');
  check(7);
  assert.deepEqual(node.reads, Array(15).fill('getBlockByNumber'));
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
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, b, 'b-2')), clientRefusal('listing_not_transactable'), 'B is still served by its own session');
  remaining(2);
  assert.equal(node.reads.length - reads, 2, 'B and its Listing check rechecked authority without binding again');
  assert.equal(databaseRows(h.app.db), rows);
});

test('a restart after a buyer session bound and before any effect holds the purchase before another session can bind', async (t) => {
  const origins = [];
  const { h, node, observe } = await switchOnHarness(t, { origins });
  const user = await linkedUser(h);
  const purchase = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
  const check = observe();
  await assert.rejects(h.app.services.purchases.prepareHandoff({ operationId: purchase.id, token: purchase.token }), clientRefusal('agreement_payment_held'));
  check(6, purchase.id);
  assert.deepEqual(node.reads, Array(8).fill('getBlockByNumber'));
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
  world.reserve(args);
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
  const terms = { buyer: { wallet: address }, protocol: { jobId: '0'.repeat(26), wireProfile: tp1WireProfile(), sellerTransport: { delegation: 'TEST' } } };
  // A purchase whose begin ended: its Start needs no session and no client step, only a record.
  const operation = id => ({ id, accountId: 'buyer', status: 'agreement_rejected', terms, termsHash: 'terms', expiresAt: new Date(10000).toISOString(), handoffExpiresAt: new Date(Date.now() + 60000).toISOString(),
    state: { protocol: { listing: {}, bootstrapEnd: { kind: 'failed-bootstrap', code: 'seller_rate_limited' } } } });
  const unused = () => assert.fail('a Start of an ended begin calls no client step'), steps = ['agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit'];
  const records = createStartIntents({ purchases: Object.fromEntries(steps.map(name => [name, unused])), accounts: { walletOwner: () => 'buyer' }, chain: { getAddressNonce: unused },
    readPurchase: operation, admittedBindingFor: unused, paidWriteFeeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, maxRecords: 2, reservedStartId: id => 'reserved-' + id, now: () => 1 });
  const routes = new Map();
  records.mount({ use() {}, post: (path, _json, action) => routes.set(path.split('/').at(-1), action) },
    { api: (handler, { beforeRead }) => req => { beforeRead(req); return handler(req); }, json: null, answerView: (_op, extra) => ({ delivery: null, ...extra }), address: x => x });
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
  assert.throws(() => registry.issue({ ...operation, get expiresAt() { throw new TypeError('TEST unreadable expiry'); } }, address), TypeError);
  assert.notEqual(registry.issue(operation, address).id, 'reserved');
  assert.equal(offers, 1);
});

test('after a successful startup binding, the recheck, Start and CREATE routes pass purchase lookup and stop at their own next check, with no Start, relay capability or CREATE event written', async (t) => {
  let rechecks = 0, admissions = 0;
  const purchaseClientNamespace = { ...client, createPurchaseService(options) {
    const service = client.createPurchaseService(options);
    return { ...service, protocolRecheck(args) { rechecks++; return service.protocolRecheck(args); } };
  } };
  const routerFactories = { portal: createPortalRouter, evidence: createAgreementCreateEvidenceRouter, agreementCreate(options) {
    const { delivery } = options;
    return createAgreementCreateRouter({ ...options, delivery: { ...delivery,
      admitJournal(args) { admissions++; return delivery.admitJournal(args); } } });
  } };
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' }, appOptions: { purchaseClientNamespace, routerFactories } });
  const user = await linkedUser(h);
  const purchase = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
  const rows = outsideRecovery(h);
  // The recheck of a purchase with no seller commitment is a new order step, and this one saved no Listing to verify.
  const expected = { 'protocol/recheck': 'seller_listing_unverified', ...Object.fromEntries(START_ROUTES.map(route => [route, route === 'intent/start' ? 'intent_unsupported' : 'intent_refused'])),
    'agreement-create/challenge': 'start_not_live', 'agreement-create/claim': 'delivery_missing', 'agreement-create/pass': 'not_found' };
  const bodies = { 'agreement-create/challenge': { start: 's' }, 'agreement-create/claim': { challengeId: 'c', signature: 's', feeCeilingOs: '1' },
    'agreement-create/pass': { hash: 'h', history: [], start: 's' } };
  for (const [route, code] of Object.entries(expected)) {
    const holder = { address: user.wallet.address, token: purchase.token };
    const answer = await postJson(h, `/portal/api/purchase/${purchase.id}/${route}`,
      START_ROUTES.includes(route) ? startBody(route, holder) : { ...bodies[route] ?? holder, token: purchase.token });
    assert.equal(answer.body.error, code, route);
  }
  assert.equal(rechecks, 0, 'the seller gate refused before the client');
  assert.equal(admissions, 1);
  assert.equal(h.app.db.prepare('SELECT COUNT(*) AS n FROM relay_capabilities').get().n, 0, 'no relay capability was minted');
  assert.deepEqual(outsideRecovery(h), rows);
  const { state, revision } = recoveryRow(h, purchase.id);
  assert.deepEqual([state, revision], ['active', 1], 'the admitted recheck reserved its ids once');
});

// The hold is lifted here: as shipped, these routes answer it before they look up a purchase.
test('a wrong link stops the three delivery routes at the purchase lookup, with no buyer session, relay capability or CREATE event', async (t) => {
  const { h, observe } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const user = await linkedUser(h), buyer = { accountId: accountOf(h, user), wallet: user.wallet.address };
  const purchase = seedHandoffPurchase(h, { ...buyer, key: 'own' }), other = seedHandoffPurchase(h, { ...buyer, key: 'other' });
  const bodies = { challenge: { start: 'unknown' }, claim: { challengeId: 'c', signature: 's', feeCeilingOs: '1' }, pass: { hash: 'h', history: [], start: 'unknown' } };
  const post = (route, token) => postJson(h, `/portal/api/purchase/${purchase.id}/agreement-create/${route}`, { ...bodies[route], token });
  const check = observe();
  for (const route of Object.keys(bodies)) {
    for (const token of ['x'.repeat(purchase.token.length), other.token]) {
      const { status, body } = await post(route, token);
      assert.deepEqual([status, body.error], [404, 'not_found'], route);
      check(0);
    }
  }
  assert.equal((await post('challenge', purchase.token)).body.error, 'start_not_live', 'the right link passes the lookup');
  check(0);
  for (const table of ['relay_capabilities', 'agreement_create_events']) assert.equal(h.app.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, table);
});

// The hold is lifted here too: as shipped, the Start routes answer it before they look up a purchase.
test('a wrong link stops the recheck and the six Start routes at the purchase lookup, with no Start, buyer session, relay capability or write', async (t) => {
  const { h, observe } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const user = await linkedUser(h), address = user.wallet.address, buyer = { accountId: accountOf(h, user), wallet: address };
  const purchase = seedHandoffPurchase(h, { ...buyer, key: 'own' }), other = seedHandoffPurchase(h, { ...buyer, key: 'other' });
  const check = observe();
  for (const route of ['protocol/recheck', ...START_ROUTES]) {
    for (const token of ['x'.repeat(purchase.token.length), other.token]) {
      const answer = await postJson(h, `/portal/api/purchase/${purchase.id}/${route}`, START_ROUTES.includes(route) ? startBody(route, { address, token }) : { address, token });
      assert.deepEqual(answer, { status: 404, body: { error: 'not_found', message: 'operation not found' } }, route);
      check(0);
    }
  }
  assert.equal(h.app.services.switchOn.starts.current(purchase.id), null, 'no Start was made');
  assert.equal(h.app.db.prepare('SELECT COUNT(*) AS n FROM relay_capabilities').get().n, 0, 'no relay capability was minted');
});

const notFound = { code: 'not_found' };
const autoEnv = { DACS_PORTAL_AUTO_ADVANCE: 'on', DACS_INTENT_APPROVAL: 'off', DACS_SDK_PURCHASES: 'off' };
const scopes = 'dacs.account.read dacs.purchases.write';

async function readerApp(t, { env, ...overrides } = {}) {
  const recorder = recordingClient(overrides);
  const clock = { value: Date.now() };
  const { h, node, origins } = await switchOnHarness(t, { env, appOptions: {
    purchaseClientNamespace: recorder.purchaseClientNamespace, now: () => clock.value,
  } });
  const user = await linkedUser(h, scopes);
  const { purchases, ops } = h.app.services;
  const accountId = accountOf(h, user), wallet = user.wallet.address;
  const unlink = () => h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet);
  // A purchase of the linked wallet gets its recovery row as `prepare` saves it, unless `row` is false.
  const save = (options = {}, change = {}, { row = true } = {}) => {
    const input = purchaseArgs(h, user, { at: clock.value, ...options });
    const { operation, handoffToken: token } = ops.createIdempotent({ ...input, ...change });
    const operationId = operation.id;
    if (row && operation.kind === 'purchase' && operation.terms.buyer.wallet === wallet) saveRow(h, { operationId, accountId, wallet });
    return { operation, operationId, token, lane: { operationId, token, key: 'lane' },
      portal: route => postJson(h, '/portal/api/purchase/' + operationId + '/' + route, { token }),
      raw: (name, args = {}) => toolRaw(h, user, name, { operationId, ...args }) };
  };
  return { h, node, origins, clock, accountId, wallet, user, purchases, ops, save, unlink, ...recorder };
}

const absentPurchase = { status: 404, body: { error: 'not_found', message: 'operation not found' } };

for (const read of ['nativePaymentLaneRead', 'view', 'nativePaymentLane']) {
  for (const change of ['unlink', 'application clock', 'wall clock', 'still linked']) {
    test(`${read} at the end of its last wait: ${change}`, async t => {
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const retained = { record: 'private-lane-result' }, identity = { label: 'private-seller-identity' };
      const wait = async () => { entered.resolve(); await release.promise; };
      const { h, purchases, calls, save, unlink, clock } = await readerApp(t, {
        env: { DACS_SELLER_IDENTITIES: 'on' },
        // A service may retain evidence. The page must refuse before asking for it.
        passive: { portalEvidence: () => ({ next: 'private-evidence' }) },
        session: { [read]: async () => { await wait(); return retained; } },
      });
      t.mock.method(h.app.services.sellerIdentities, 'read', async () => { await wait(); return identity; });
      const { operation, operationId, token, lane, portal } = save();
      const deadline = Date.parse(operation.handoffExpiresAt);
      const logStart = h.logs.length;
      const before = databaseRows(h.app.db);
      const work = read === 'view' ? portal('view') : purchases[read](lane);
      await Promise.race([entered.promise, work.then(() => assert.fail('the last read was never reached'))]);
      if (read !== 'nativePaymentLane') assert.equal(databaseRows(h.app.db), before);
      if (change === 'unlink') unlink();
      if (change === 'application clock') clock.value = deadline;
      if (change === 'wall clock') t.mock.method(Date, 'now', () => deadline);
      if (read === 'view' && change === 'still linked') {
        h.app.db.prepare("UPDATE operations SET status = 'approved' WHERE id = ?").run(operationId);
      }
      const rows = databaseRows(h.app.db);
      release.resolve();
      if (change === 'still linked') {
        if (read === 'view') {
          const { status, body } = await work;
          assert.equal(status, 200);
          assert.deepEqual([body.id, body.status, body.termsHash, body.sellerIdentity], [operationId, 'approved', operation.termsHash, identity]);
          assert.equal(body.evidence.next, 'private-evidence');
        } else assert.equal(await work, retained);
      } else {
        if (read === 'view') {
          assert.deepEqual(await work, absentPurchase);
          assert.deepEqual(calls, []);
        } else await assert.rejects(work, notFound);
        const logs = h.logs.slice(logStart).join('\n');
        for (const secret of [token, operation.termsHash, identity.label, retained.record, 'private-evidence', operation.terms.buyer.wallet, operationId]) {
          assert.equal(logs.includes(secret), false);
        }
      }
      assert.equal(databaseRows(h.app.db), rows);
    });
  }
}

test('both page polls check the link after waiting for the same recheck', async t => {
  const entered = Promise.withResolvers(), joined = Promise.withResolvers(), release = Promise.withResolvers();
  const { h, user, ops, accountId, save, unlink, calls } = await readerApp(t, { env: autoEnv, session: {
    async protocolRecheck(_, { operationId }) {
      const operation = ops.get(accountId, operationId);
      entered.resolve();
      await release.promise;
      return { operation };
    },
  } });
  // A saved commitment makes the recheck a recovery, which reaches the client without a new Listing check.
  const { portal } = save({}, { state: committedState(h, user) });
  const first = portal('protocol/recheck');
  await Promise.race([entered.promise, first.then(() => assert.fail('expected a recheck'))]);
  // The automatic poll authenticates and joins the existing task in the same turn.
  const read = ops.getByHandoff;
  t.mock.method(ops, 'getByHandoff', (...args) => { joined.resolve(); return read(...args); });
  const second = portal('auto/recheck');
  await Promise.race([joined.promise, second.then(() => assert.fail('expected the second poll'))]);
  unlink();
  const rows = databaseRows(h.app.db);
  release.resolve();
  const answers = await Promise.all([first, second]);
  assert.deepEqual(answers, [absentPurchase, absentPurchase]);
  assert.deepEqual(calls.map(c => c.name), ['protocolRecheck']);
  assert.equal(databaseRows(h.app.db), rows);
});

test('portalOperation returns the stored purchase synchronously, with its retained seller suspension, and binds no session', async t => {
  const { h, node, clock, accountId, wallet, purchases, ops, save, factories } = await readerApp(t);
  const { operationId, token } = save({ at: clock.value - DAY_MS });
  const suspension = { reason: 'seller_unavailable' };
  const suspended = save({ key: 'suspended' }, { state: { protocol: { sellerSuspension: suspension } } });
  const before = databaseRows(h.app.db), reads = node.reads.length;
  assert.deepEqual(purchases.portalOperation(suspended.operationId, suspended.token).state.protocol.sellerSuspension, suspension);
  assert.deepEqual(purchases.portalOperation(operationId, token), ops.get(accountId, operationId));
  assert.equal(purchases.portalOperation(operationId, token).status, 'awaiting_approval');
  assert.equal(factories.length, 0);
  assert.equal(node.reads.length, reads);
  assert.equal(purchases.status(accountId, operationId).operation.status, 'expired');
  assert.equal(databaseRows(h.app.db), before);
  // The challenge is a new order step: the session's fresh verification of the saved Listing refuses it before the client.
  await assert.rejects(purchases.issueApprovalChallenge({ operationId, token, address: wallet }), { code: 'listing_not_transactable' });
});

test('portalOperation and the lane read answer not_found before any session for a wrong, short or missing token, an unknown id, another kind of operation, a noncanonical, missing or passed expiry on either clock, and a wrong or unlinked wallet', async t => {
  const { h, user, clock, accountId, purchases, ops, save, unlink, calls, factories } = await readerApp(t);
  const { operationId, token } = save();
  const refused = async (id, value) => {
    assert.throws(() => purchases.portalOperation(id, value), notFound);
    await assert.rejects(purchases.nativePaymentLaneRead({ operationId: id, token: value, key: 'lane' }), notFound);
  };
  for (const value of ['x'.repeat(token.length), 'short', undefined, save({ key: 'neighbour' }).token]) await refused(operationId, value);
  await refused('unknown', ops.handoffTokenFor('unknown'));
  const other = save({ key: 'other' }, { kind: 'identity' });
  const expires = clock.value + DAY_MS;
  const setExpiry = (id, value) => h.app.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(value, id);
  const live = new Date(expires).toISOString();
  setExpiry(other.operationId, live);
  await refused(other.operationId, other.token);
  for (const value of [null, 'invalid', live.replace('Z', '+00:00')]) {
    setExpiry(operationId, value);
    await refused(operationId, token);
  }
  setExpiry(operationId, live);
  const start = clock.value;
  clock.value = expires;
  await refused(operationId, token);
  clock.value = start;
  const wall = t.mock.method(Date, 'now', () => expires);
  await refused(operationId, token);
  wall.mock.restore();
  const second = await linkedUser(h);
  for (const wallet of [second.wallet.address, null]) {
    const { terms } = purchaseArgs(h, user);
    terms.buyer = { accountId, wallet };
    const wrong = save({ key: String(wallet) }, { terms });
    await refused(wrong.operationId, wrong.token);
  }
  unlink();
  await refused(operationId, token);
  assert.deepEqual([factories.length, calls.length], [0, 0]);
});

test('two lane reads use one buyer session, send exactly the three fields and never call the active lane', async t => {
  const retained = { record: { readback: true, retained: { stage: 'issued', hash: 'fixture', nonce: 1 } } };
  const { purchases, save, calls, factories } = await readerApp(t, { session: { nativePaymentLaneRead: async () => retained } });
  const { lane } = save();
  const results = await Promise.all([1, 2].map(extra => purchases.nativePaymentLaneRead({ ...lane, extra })));
  for (const result of results) assert.equal(result, retained);
  assert.deepEqual(factories.map(f => !!f.passiveOnly), [true, true, false, false]);
  assert.deepEqual(calls.map(c => [c.name, c.reader, c.args]), Array(2).fill(['nativePaymentLaneRead', false, [lane]]));
});

test('a reader the installed client lacks answers not_configured before a session and never the active member', async t => {
  for (const missing of PASSIVE.filter(name => name !== 'portalOperation')) {
    const { purchases, save, calls, factories, accountId } = await readerApp(t, { missing });
    const { operationId, token, lane } = save();
    const operation = purchases.portalOperation(operationId, token);
    const unavailable = { code: 'not_configured' };
    if (missing === 'status') assert.throws(() => purchases.status(accountId, operationId), unavailable);
    else if (missing === 'verifyDeal') {
      await assert.rejects(purchases.verifyDeal({ accountId, operationId }), unavailable);
      await assert.rejects(purchases.verifyDeal({ accountId, operationId, attachOnly: true }), unavailable);
    } else if (missing === 'nativePaymentLaneRead') await assert.rejects(purchases.nativePaymentLaneRead(lane), unavailable);
    else assert.throws(() => purchases[missing](operation), unavailable);
    assert.deepEqual(factories.map(f => f.passiveOnly), [true, true]);
    assert.equal(calls.length, 0);
  }
});

/** The saved state of an order whose seller has committed, which the seller gate treats as recovery. */
function committedState(h, user) {
  const { state } = purchaseArgs(h, user);
  state.protocol.commitment = { contentHash: 'c'.repeat(64) };
  return state;
}

async function revokeDuringBinding(t, page, expire) {
  const { h, user, purchases, save, calls, node, unlink, clock, accountId } = await readerApp(t);
  const { lane, operationId } = save({}, page ? { state: committedState(h, user) } : {}, { row: page });
  node.reset();
  node.mode = 'gated';
  const work = page ? purchases.verifyDeal({ operationId, accountId, attachOnly: true }) : purchases.nativePaymentLaneRead(lane);
  await Promise.race([node.requested, work]);
  // The page's purchase has its row before the session opens; the lane read writes none.
  const reserved = recoveryRow(h, operationId);
  assert.deepEqual(page ? [reserved?.state, reserved?.revision] : reserved, page ? ['active', 1] : undefined);
  if (expire) clock.value += 7 * DAY_MS;
  else unlink();
  // The session's source makes its own authority read after the binding; it is answered, not held.
  node.mode = 'answer';
  node.release();
  await assert.rejects(work, notFound);
  assert.equal(calls.length, 0);
}

test('a wallet unlinked or a link expired while the session binds reads no lane', async t => {
  for (const expire of [false, true]) await revokeDuringBinding(t, false, expire);
});

test('a wallet unlinked while the page binds prevents verification', async t => {
  // The seller gate checks the wallet again but not the link of a committed order, so the expired link shows the page's own check.
  for (const expire of [false, true]) await revokeDuringBinding(t, true, expire);
});

// The page's own calls to verifyDeal, with the hold lifted: as shipped they read through the process reader and open no session.
// Each order has a saved seller commitment, because without one the seller gate first verifies its Listing.
async function pageWorld(t) {
  const session = { verifyDeal: async (_, { operationId, txHash }) => ({ operation: w.ops.get(w.accountId, operationId), verification: { outcome: txHash } }) };
  const w = await readerApp(t, { session });
  const order = key => w.save({ key }, { state: committedState(w.h, w.user) });
  const page = ({ operationId }, txHash) => w.purchases.verifyDeal({ accountId: w.accountId, operationId, txHash, attachOnly: true });
  // Makes `start()`'s calls while the session's binding waits for the node, then `change()`, then lets the node answer.
  async function whileBinding(start, change = () => {}) {
    w.node.reset();
    w.node.mode = 'gated';
    const before = w.node.reads.length, work = Promise.allSettled(start());
    await Promise.race([w.node.requested, work]);
    assert.equal(w.node.reads.length - before, 1, 'one binding waits for the node');
    change();
    w.node.mode = 'answer';
    w.node.release();
    return (await work).map(({ value, reason }) => (reason ? reason.code : [value.operation.id, value.verification.outcome]));
  }
  const sessions = () => w.factories.filter(options => !options.passiveOnly).length / 2;
  const verified = () => w.calls.filter(call => call.name === 'verifyDeal').map(({ reader, args }) => { assert.equal(reader, false); return args; });
  return { ...w, order, page, whileBinding, sessions, verified };
}

test("the first page calls of one buyer share one session, and each sends its own purchase, link and hash and gets its own result", async t => {
  const { h, accountId, purchases, ops, calls, order, page, whileBinding, sessions, verified } = await pageWorld(t);
  const [first, second] = [order('first'), order('second')], asked = [[first, 'hash-1'], [second, 'hash-2'], [first, 'hash-3']];
  const answers = await whileBinding(() => asked.map(([purchase, txHash]) => page(purchase, txHash)));
  assert.deepEqual(answers, asked.map(([{ operationId }, txHash]) => [operationId, txHash]));
  assert.deepEqual(verified(), asked.map(([{ operationId, token }, txHash]) => [{ accountId, operationId, token, txHash, attachOnly: true }]));
  assert.equal(sessions(), 1);
  for (const { operationId } of [first, second]) {
    const { state, revision } = recoveryRow(h, operationId) ?? {};
    assert.deepEqual([state, revision], ['active', 1], 'each purchase is reserved for recovery once');
  }

  calls.length = 0;
  purchases.status(accountId, second.operationId);
  purchases.planRunning(purchases.portalOperation(second.operationId, second.token));
  assert.deepEqual(calls.map(({ name, reader, args }) => [name, reader, args]),
    [['status', false, [accountId, second.operationId, second.token]], ['planRunning', false, [ops.get(accountId, second.operationId)]]]);
  assert.equal(sessions(), 1);
});

test("a purchase whose link ends while two page calls share an opening session is refused alone, with no client call for it", async t => {
  const { h, order, page, whileBinding, sessions, verified } = await pageWorld(t);
  const [live, ended] = [order('live'), order('ended')];
  const answers = await whileBinding(() => [page(live, 'hash-1'), page(ended, 'hash-2')],
    () => h.app.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), ended.operationId));
  assert.deepEqual(answers, [[live.operationId, 'hash-1'], 'not_found']);
  assert.deepEqual(verified().map(([{ operationId }]) => operationId), [live.operationId]);
  assert.equal(sessions(), 1);
});

test('a session that fails to open refuses every waiting page call with its cause, and the next call opens a new one', async t => {
  const { node, order, page, whileBinding, sessions, verified } = await pageWorld(t);
  const [first, second] = [order('first'), order('second')];
  const answers = await whileBinding(() => [page(first, 'hash-1'), page(second, 'hash-2')], () => { node.chainIdentity = FIXTURE_CHAIN; });
  assert.deepEqual(answers, ['tp1_connection_unverified', 'tp1_connection_unverified']);
  assert.deepEqual([sessions(), verified()], [0, []]);
  node.chainIdentity = tp1Node().chainIdentity;
  assert.deepEqual((await page(second, 'hash-3')).verification, { outcome: 'hash-3' });
  assert.deepEqual([sessions(), verified().length], [1, 1]);
});

test('a failed lane binding keeps its cause and a retry opens a new session', async t => {
  const { node, purchases, save, calls } = await readerApp(t);
  const { lane } = save();
  node.chainIdentity = FIXTURE_CHAIN;
  await assert.rejects(purchases.nativePaymentLaneRead(lane), { code: 'tp1_connection_unverified' });
  assert.equal(calls.length, 0);
  node.chainIdentity = tp1Node().chainIdentity;
  await assert.rejects(purchases.nativePaymentLaneRead(lane), { code: 'native_payment_lane_held' });
  assert.deepEqual(calls.map(c => c.name), ['nativePaymentLaneRead']);
});

function toolError(result, code) {
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).error, code);
  assert.equal(result.structuredContent, undefined);
}

test("another account's status, verify_deal and cancel of a purchase answer not_found before any reader, and its account status does not list it", async t => {
  const { h, user, save, calls, factories } = await readerApp(t);
  const other = await linkedUser(h, scopes);
  const { operationId, raw } = save();
  assert.equal((await raw('get_purchase_status')).structuredContent.operationId, operationId);
  assert.ok(calls.length > 0);
  calls.length = 0;
  const rows = databaseRows(h.app.db), sessions = factories.length;

  for (const name of ['get_purchase_status', 'verify_deal', 'cancel_wallet_handoff']) {
    const result = await toolRaw(h, other, name, { operationId });
    assert.equal(calls.length, 0, name);
    toolError(result, 'not_found');
  }
  assert.equal(factories.length, sessions);
  assert.equal(databaseRows(h.app.db), rows);
  const purchases = async account => (await toolRaw(h, account, 'get_account_status')).structuredContent.purchases;
  assert.deepEqual(await purchases(other), []);
  assert.deepEqual((await purchases(user)).map(p => p.operationId), [operationId]);
});

test('the portal view, get_purchase_status and verify_deal answer through the shared facade with their real arguments', async t => {
  for (const expired of [false, true]) {
    const { h, user, purchases, accountId, save, unlink, clock, calls } = await readerApp(t);
    const { operationId, token, portal, raw, lane } = save();
    assert.equal((await portal('view')).body.id, operationId);
    assert.equal((await raw('get_purchase_status')).structuredContent.operationId, operationId);
    assert.equal((await raw('verify_deal')).structuredContent.operationId, operationId);
    // The view asks for the status twice, for its answer and for the hold it names, and both tools also read the Agreement's progress for their answer.
    const evidence = ['portalEvidence', [operationId, token]], statusRead = ['status', [accountId, operationId, token]];
    assert.deepEqual(calls.map(c => [c.name, c.args]), [statusRead, statusRead, evidence, statusRead, evidence,
      ['verifyDeal', [{ accountId, operationId, token, txHash: undefined }]], evidence]);
    if (expired) {
      await assert.rejects(purchases.nativePaymentLaneRead(lane), { code: 'native_payment_lane_held' });
      clock.value += 7 * DAY_MS;
    } else unlink();
    calls.length = 0;
    assert.equal((await portal('view')).body.error, 'not_found');
    toolError(await raw('verify_deal'), 'not_found');
    const status = await raw('get_purchase_status');
    if (expired) toolError(status, 'not_found');
    else assert.equal(status.structuredContent.status, 'awaiting_approval');
    const [order] = (await toolRaw(h, user, 'get_account_status')).structuredContent.purchases;
    assert.deepEqual([order.operationId, order.status, order.amount], [operationId, 'awaiting_approval', '1 DEM']);
    assert.deepEqual(calls.map(c => c.name), expired ? [] : ['status', 'portalEvidence']);
  }
});

test('evidence and planRunning answer only for a purchase an authenticated call returned', async t => {
  const session = { prepareHandoff: async () => ({ operation: { id: operationId, accountId } }), planRunning: () => true };
  const { node, purchases, ops, accountId, save, unlink, calls, factories } = await readerApp(t, { session });
  const { operationId, token } = save({}, { state: { preparedVerification: { evidence: {} }, retained: true } });
  const portal = purchases.portalOperation(operationId, token);
  const status = purchases.status(accountId, operationId).operation;
  const verified = (await purchases.verifyDeal({ accountId, operationId })).operation;
  for (const untrusted of [{ ...portal }, ops.get(accountId, operationId)]) {
    assert.throws(() => purchases.planRunning(untrusted), notFound);
    assert.throws(() => purchases.portalEvidence(untrusted), notFound);
  }
  assert.equal(purchases.planRunning(portal), false);
  assert.equal(factories.length, 2);
  node.reset();
  node.mode = 'gated';
  const binding = purchases.prepareHandoff({ operationId, token });
  await Promise.race([node.requested, binding]);
  assert.equal(purchases.planRunning(status), false);
  assert.equal(purchases.portalEvidence(verified).actionable, false);
  // The session's source makes its own authority read after the binding; it is answered, not held.
  node.mode = 'answer';
  node.release();
  const action = (await binding).operation;
  const reads = node.reads.length;
  for (const operation of [portal, status, verified, action]) {
    assert.equal(purchases.portalEvidence(operation).actionable, true);
    assert.equal(purchases.planRunning(operation), true);
    assert.deepEqual(calls.at(-1).args, [ops.get(accountId, operationId)]);
  }
  unlink();
  calls.length = 0;
  assert.equal(purchases.status(accountId, operationId).approvalUrl, null);
  assert.equal(purchases.portalEvidence(portal).actionable, false);
  assert.equal(purchases.planRunning(action), false);
  assert.deepEqual(calls.map(c => [c.name, c.reader]), [['status', true], ['portalEvidence', true]]);
  assert.equal(node.reads.length, reads);
  assert.equal(factories.length, 4);
});

test('after restart a cold reader rejects old objects and authenticates the stored purchase again', async t => {
  const { h, node, purchases, save, accountId, factories } = await readerApp(t);
  // Without a recovery row the restart itself writes nothing, so every write would be the reader's.
  const { operationId, token, lane } = save({}, {}, { row: false });
  const old = purchases.portalOperation(operationId, token);
  await assert.rejects(purchases.nativePaymentLaneRead(lane), { code: 'native_payment_lane_held' });
  const rows = databaseRows(h.app.db);
  await h.restart();
  factories.length = 0;
  const reads = node.reads.length;
  const cold = h.app.services.purchases;
  assert.throws(() => cold.planRunning(old), notFound);
  assert.throws(() => cold.portalEvidence(old), notFound);
  const status = cold.status(accountId, operationId);
  assert.equal(status.approvalUrl, null);
  assert.equal(cold.portalEvidence(status.operation).actionable, false);
  assert.deepEqual(factories.map(f => f.passiveOnly), [true, true]);
  assert.equal(node.reads.length, reads);
  assert.equal(databaseRows(h.app.db), rows);
});

const savePayment = 'This payment matches your purchase, but it is not saved on it yet. Open your own purchase page to save it.';
const linkReminder = expiry => 'The purchase link works until ' + expiry + '. Save your report before then.';
const match = { outcome: 'readback_only', observation: { status: 'included' }, termsMatch: true };

test('verify_deal always reads from the passive service and never starts, approves, signs, sends or saves', async t => {
  const effects = [];
  let standIn;
  const session = {
    prepareHandoff: async (_, { operationId }) => ({ operation: ops.get(accountId, operationId) }),
    async verifyDeal(_, { operationId, attachOnly }) {
      const operation = ops.get(accountId, operationId);
      if (!attachOnly && operation.state.protocol?.signatures) effects.push('recheck', 'submitAgreement', 'send', 'write');
      return { operation, verification: { outcome: 'ordinary' } };
    },
  };
  const passive = { async verifyDeal(read, args) {
    const answer = await read(args);
    // Stand in for a matching transfer reader and deliberately disagree with the saved status.
    if (!standIn) return answer;
    const status = answer.operation.status === 'settled_verified' ? 'broadcast_reported' : 'settled_verified';
    return { operation: { ...answer.operation, status }, verification: standIn };
  } };
  const { h, user, accountId, save, ops, purchases, calls, factories, origins } = await readerApp(t, { session, passive });
  const mcp = new Client({ name: 'purchase-reader', version: '1' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(h.mcpUrl), { authProvider: user.provider }));
  const entry = (await mcp.listTools()).tools.find(item => item.name === 'verify_deal');
  await mcp.close();
  assert.equal(entry.title, 'Read a saved purchase');
  assert.equal(entry.annotations.readOnlyHint, true);
  assert.equal(entry.annotations.openWorldHint, false);
  const pending = save();
  const signedArgs = purchaseArgs(h, user, { key: 'signed', jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' });
  signedArgs.state.protocol.signatures = { agreement: 'signed', anchor: 'signed' };
  const signed = save({}, signedArgs);
  const paid = save({ key: 'paid' }, { status: 'broadcast_reported' });
  const settled = save({ key: 'settled' }, { status: 'settled_verified' });
  const txHash = 'd'.repeat(64);
  for (const { operationId, operation: { terms } } of [paid, settled]) {
    const { coordinates } = h.app.services;
    coordinates.save({ operationId, kind: 'purchase', network: terms.network, from: terms.buyer.wallet, target: terms.seller.payee,
      nonceFence: 0, expectedNonce: 1, payload: {} });
    coordinates.reportHash(operationId, txHash);
  }
  await session.verifyDeal(null, { operationId: signed.operationId });
  assert.deepEqual(effects.splice(0), ['recheck', 'submitAgreement', 'send', 'write']);
  let rows = databaseRows(h.app.db);
  const sent = origins.length;
  for (const warm of [false, true]) {
    if (warm) {
      // The action that opens the session finds its saved recovery ids; nothing changes and verify_deal adds no row.
      assert.equal(databaseRows(h.app.db), rows);
      const others = outsideRecovery(h);
      await purchases.prepareHandoff({ operationId: signed.operationId, token: signed.token });
      assert.deepEqual(outsideRecovery(h), others);
      assert.equal(recoveryRow(h, signed.operationId).state, 'active');
      rows = databaseRows(h.app.db);
    }
    calls.length = 0;
    for (const order of [pending, signed, paid, settled]) {
      const recorded = order === paid || order === settled;
      const result = await order.raw('verify_deal', recorded ? { txHash } : {});
      assert.ok(!result.isError, result.content[0].text);
      assert.deepEqual(calls.map(c => [c.reader, c.name]), [[true, 'verifyDeal'], [!warm, 'portalEvidence']]);
      const { verification } = await calls[0].result;
      calls.length = 0;
      assert.equal(verification.outcome, 'readback_only');
      assert.equal(verification.termsMatch, null);
      if (recorded) {
        assert.equal(verification.observation.status, 'unavailable');
        assert.equal(verification.observation.code, 'passive_reader_unavailable');
        assert.equal(result.structuredContent.verification.observation.status, 'unavailable');
      } else assert.equal(verification.observation, null);
      assert.ok(!result.content[0].text.includes(savePayment));
      assert.equal(result.structuredContent.approvalUrl, null);
      assert.equal(factories.length, warm ? 4 : 2);
    }
    toolError(await paid.raw('verify_deal', { txHash: 'e'.repeat(64) }), 'invalid_state');
    calls.length = 0;
    const refused = await paid.raw('verify_deal', { attachOnly: true });
    assert.ok(refused.isError);
    assert.equal(calls.length, 0);
  }
  for (const [order, verification] of [[paid, match], [settled, match], [paid, { ...match, termsMatch: false }],
    [paid, { ...match, termsMatch: null }], [paid, { ...match, outcome: 'other' }], [paid, { ...match, observation: { status: 'pending' } }]]) {
    standIn = verification;
    const result = await order.raw('verify_deal', { txHash });
    const text = result.content[0].text;
    const show = order === paid && verification === match;
    assert.equal(text.split(savePayment).length - 1, Number(show));
    if (show) assert.ok(text.endsWith(savePayment + ' ' + linkReminder(order.operation.handoffExpiresAt)));
    assert.ok(!text.includes(order.token));
  }
  assert.ok(calls.every(c => (c.reader && c.name === 'verifyDeal') || c.name === 'portalEvidence'));
  assert.ok(origins.slice(sent).every(origin => origin === NODE_ORIGIN));
  assert.deepEqual(effects, []);
  assert.equal(databaseRows(h.app.db), rows);
});

test('the purchase page and both status tools say when the link expires and to save the report before then', async t => {
  const passive = { async verifyDeal(read, args) { return { ...await read(args), verification: match }; } };
  const { save } = await readerApp(t, { passive });
  const { portal, raw, token, operation } = save({}, { status: 'broadcast_reported' });
  const expiry = operation.handoffExpiresAt;
  const { body } = await portal('view');
  assert.equal(body.linkExpiresAt, expiry);
  for (const name of ['get_purchase_status', 'verify_deal']) {
    const result = await raw(name);
    assert.equal(result.structuredContent.linkExpiresAt, expiry);
    const text = result.content[0].text;
    assert.equal(text.split(linkReminder(expiry)).length, 2);
    assert.ok(text.endsWith((name === 'verify_deal' ? savePayment + ' ' : '') + linkReminder(expiry)));
    assert.ok(!text.includes(token));
  }
  const delivered = { stage: 'completed', bundle: { buyerSignature: 'TEST-signature', buyerCopyReadBack: true } };
  for (const [status, linkExpiresAt, protocol] of [['awaiting_approval', expiry], ['settled_verified', expiry],
    ['settled_verified', expiry, delivered], ['awaiting_approval', null]]) {
    const page = portalHarness({ ...body, status, linkExpiresAt, evidence: { ...body.evidence, protocol } }, async () => ({ ok: false }));
    await page.start();
    const text = page.document.getElementById('flow').text;
    page.destroy();
    const reminder = 'This link works until ' + new Date(expiry).toLocaleString() + '. Save or print your report before then: after that this page no longer opens.';
    assert.equal(text.split('This link works until').length - 1, linkExpiresAt ? 1 : 0);
    if (linkExpiresAt) assert.ok(text.includes(reminder), status);
    assert.ok(!text.includes(token));
  }
});

test('automatic recheck uses the buyer session and both callers discard a result if access changes', async t => {
  for (const page of [false, true]) {
    let entered, release, reserved;
    const pause = async (read, args) => {
      // The page's session is reached only after the recovery gate reserved the purchase.
      if (page) reserved = recoveryRow(h, args.operationId);
      const result = page ? { operation: ops.get(args.accountId, args.operationId), verification: { outcome: 'page-result' } } : await read(args);
      entered.resolve();
      await release.promise;
      return result;
    };
    const { h, user, ops, accountId, clock, unlink, save, calls } = await readerApp(t, {
      env: autoEnv, session: { verifyDeal: pause }, passive: { verifyDeal: pause },
    });
    if (page) {
      // Without a saved seller commitment the seller gate verifies the saved Listing first, and it does not verify here.
      const { portal } = save({ key: 'uncommitted' }), rows = outsideRecovery(h);
      const refused = await portal('auto/recheck');
      assert.deepEqual(calls.map(c => [c.reader, c.name]), [], 'no session verifyDeal, no recheck and no reader call');
      assert.deepEqual([refused.status, refused.body.error], [409, 'listing_not_transactable']);
      assert.deepEqual(outsideRecovery(h), rows);
    }
    for (const change of ['none', 'remove', 'expire', 'expired', 'unlink']) {
      entered = Promise.withResolvers();
      release = Promise.withResolvers();
      calls.length = 0;
      reserved = undefined;
      const { operationId, token, portal, raw } = save({ key: change }, page ? { state: committedState(h, user) } : {});
      if (change === 'expired') clock.value += 7 * DAY_MS;
      const work = page ? portal('auto/recheck') : raw('verify_deal');
      await Promise.race([entered.promise, work]);
      if (change === 'unlink') unlink();
      if (change === 'remove') {
        h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(operationId);
        h.app.db.prepare('DELETE FROM operation_events WHERE operation_id = ?').run(operationId);
        h.app.db.prepare('DELETE FROM operations WHERE id = ?').run(operationId);
      }
      if (change === 'expire') clock.value += 7 * DAY_MS;
      release.resolve();
      const answer = await work;
      const expected = { accountId, operationId, token, txHash: undefined, ...(page ? { attachOnly: true } : {}) };
      const verifies = calls.filter(c => c.name === 'verifyDeal');
      assert.deepEqual(verifies.map(c => [c.reader, c.args]), change === 'expired' ? [] : [[!page, [expected]]]);
      if (page && change !== 'expired') assert.deepEqual([reserved?.state, reserved?.revision], ['active', 1], 'reserved before the session was reached');
      if (change === 'none') {
        if (page) {
          assert.equal(answer.body.poll.pending, false);
          assert.equal(answer.body.verification.outcome, 'page-result');
        } else assert.equal(answer.structuredContent.operationId, operationId);
      } else {
        if (page) assert.deepEqual([answer.status, answer.body.error], [404, 'not_found']);
        else toolError(answer, 'not_found');
        assert.doesNotMatch(JSON.stringify(answer), /page-result|readback_only|operationId|approvalUrl|evidence|linkExpiresAt/);
        assert.equal(calls.length, verifies.length);
      }
    }
  }
});

// The server hands the client no protocol Listing verifier or service yet, and without them the client refuses an Agreement purchase
// before it counts the unpaid ones. So this session's client gets those parts from the test.
test('the composed client service refuses a second unpaid purchase for the same account and writes nothing', async (t) => {
  const { h, node, observe, user, service } = await agreementModeServer(t);
  seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
  const check = observe(), reads = node.reads.length, rows = databaseRows(h.app.db);
  await assert.rejects(service.prepare(prepareArgs(h, user, 'second-unpaid')), clientRefusal('unpaid_purchase_account_limit'));
  check(1);
  assert.equal(node.reads.length - reads, 1);
  assert.equal(databaseRows(h.app.db), rows);
});

test('a session opened by the payment lane reader cannot authorize native relay calls', async t => {
  const { h, purchases, save } = await readerApp(t, { session: { nativePaymentLaneRead: async () => ({}) } });
  const { operationId, lane } = save({}, {}, { row: false });
  const { relayAccess, routeInputs } = h.app.services.switchOn;
  const { capability } = relayAccess.mint({ operationId, phases: ['rpc'] });
  const admit = () => relayAccess.admit({ presented: capability, phase: 'rpc', wallet: null });
  await purchases.nativePaymentLaneRead(lane);
  const request = { phase: 'rpc', admit };
  try {
    await assert.rejects(routeInputs.portal.nativeTransportFor(admit(), request), { code: 'relay_access_denied' });
    assert.equal(request.close, undefined);
  } finally { await request.close?.(); }
  assert.equal(recoveryRow(h, operationId), undefined);
});

test('a replacement link to the same account cannot reuse the previous reader session', async t => {
  const { h, wallet, purchases, save, calls, factories, accountId } = await readerApp(t, { session: { nativePaymentLaneRead: async () => ({}) } });
  const { operationId, lane } = save();
  await purchases.nativePaymentLaneRead(lane);
  purchases.status(accountId, operationId);
  assert.equal(calls.at(-1).reader, false);
  h.app.db.prepare('UPDATE wallets SET link_challenge_id = ? WHERE address = ?').run('replacement-link', wallet);
  purchases.status(accountId, operationId);
  assert.equal(calls.at(-1).reader, true);
  await purchases.nativePaymentLaneRead(lane);
  assert.equal(factories.filter(f => !f.passiveOnly).length, 4);
});

test('a recovered page recheck reads without opening a session or reserving an effect', async t => {
  const { h, accountId, save, calls } = await readerApp(t);
  const { operationId } = save();
  await h.restart();
  const before = databaseRows(h.app.db);
  const answer = await h.app.services.purchases.verifyDeal({ accountId, operationId, attachOnly: true });
  assert.equal(answer.verification.outcome, 'readback_only');
  assert.deepEqual(calls.map(c => [c.name, c.reader, c.args[0].attachOnly]), [['verifyDeal', true, undefined]]);
  assert.equal(databaseRows(h.app.db), before);
});

test('a lane reader waiting on an open session refuses a replacement link before calling the service', async t => {
  const { h, wallet, purchases, save, calls } = await readerApp(t, { session: { nativePaymentLaneRead: async () => ({}) } });
  const { lane } = save();
  await purchases.nativePaymentLaneRead(lane);
  calls.length = 0;
  const waiting = purchases.nativePaymentLaneRead(lane);
  h.app.db.prepare('UPDATE wallets SET link_challenge_id = ? WHERE address = ?').run('new-link', wallet);
  await assert.rejects(waiting, notFound);
  assert.deepEqual(calls, []);
});
