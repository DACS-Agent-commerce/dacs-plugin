// The enabled app with its real durable wallet journal and its mounted Agreement CREATE routes, driven through the admitted-session
// world, and the way of each paid action through the app to the purchase client.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import * as installedClient from '@kynesyslabs/dacs-client';

const { admittedSessionWorld, measureBodies, postBrowserStage } = await import('./helpers/admitted-session.mjs');
const { recordMarkedHandout } = await import('./fixtures/payment-record.mjs');
const { claimEvidence, finishedRecord, largeAgreement } = await import('./helpers/create-evidence-world.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { tokenFrom } = await import('./helpers/flows.mjs');
const { RPC_PATH, nodeRead } = await import('./helpers/relay-world.mjs');
const { buyerRequests } = await import('./helpers/signed-relay-world.mjs');
const { chainOver, signedTransfer } = await import('./helpers/spent-request.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { FIXTURE_CHAIN, routedFetch, switchedOn } = await import('./helpers/switch-on-world.mjs');
const { createApp } = await import('../src/app.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { PURCHASE_SERVICE_ACTIVE, SESSION_RENEWALS } = await import('../src/sdk/activation-seams.mjs');
const { AGREEMENT_PROFILE } = await import('../src/sdk/purchase-hold.mjs');
const { RELAY_PHASES, RelayAccessError } = await import('../src/wallet/relay-access.mjs');
const { AGREEMENT_CREATE_FINISH_HEADROOM_BYTES: headroom, AGREEMENT_CREATE_JOURNAL_MAX_BYTES: maximum } = await import('../public/portal/agreement-create-limits.mjs');

/** A purchase in `world` whose wallet has fetched a CREATE request of the largest supported size, with the wallet's own record of it. */
async function claimedLargest(world) {
  const { switchOn, clientJournal: journal } = world.h.app.services, { request, record, address } = await largeAgreement(false);
  const claimed = await claimEvidence({ h: world.h, clock: { now: Date.now }, ports: switchOn.createSwitchOnEvidencePorts({ journal }) }, { request, record, address });
  return { claimed, record, seed: { operationId: claimed.id, handoffToken: claimed.token, delivery: { journalCapability: claimed.capability } } };
}

/**
 * A purchase of `w` whose wallet has fetched its CREATE request and signed nothing. `post(action, body)` calls its evidence routes, with
 * the purchase's own token unless `token` is given; `chain` is what the node shows of the wallet's transactions, and `histories` lists
 * the wallets whose transactions it was asked for; `kept()` is the saved delivery and its events.
 */
async function fetchedRequest(w) {
  const { db, services: { switchOn } } = w.h.app, order = await w.issued('first'), start = switchOn.starts.issue(w.purchase(order).operation, w.buyer.wallet);
  const { body: { journalCapability } } = await w.step(order, 'agreement-create/claim', await w.signedClaim(order, start)), histories = [], chain = chainOver(w);
  chain.before.getTransactionHistory = ({ address }) => { histories.push(address); };
  const post = (action, { token = order.token, ...given } = {}) => w.step({ id: order.id, token }, `agreement-create/${action}`, { journal: journalCapability, ...given });
  const kept = () => [db.prepare('SELECT * FROM agreement_create_deliveries').all(), db.prepare('SELECT * FROM agreement_create_events').all()];
  return { order, chain, histories, post, kept, request: JSON.parse(Buffer.from(kept()[0][0].request_bytes)) };
}

test('the enabled app hands the evidence router the descriptor\'s shared references and opens no other journal', async (t) => {
  const given = { portal: [], agreementCreate: [], evidence: [] }, captured = (name, factory) => (options) => { given[name].push(options); return factory(options); };
  const routerFactories = { portal: captured('portal', createPortalRouter), agreementCreate: captured('agreementCreate', createAgreementCreateRouter), evidence: captured('evidence', createAgreementCreateEvidenceRouter) };
  const w = await startToDeliveryWorld(t, { appOptions: { routerFactories } }), { services } = w.h.app, { switchOn, clientJournal: journal, accounts } = services;
  const ports = switchOn.createSwitchOnEvidencePorts({ journal });
  assert.equal(switchOn.createSwitchOnEvidencePorts({ journal }), ports);
  assert.throws(() => switchOn.createSwitchOnEvidencePorts({ journal: { ...journal } }));
  assert.ok(Object.isFrozen(ports));
  assert.deepEqual(Object.keys(ports).sort(), ['chain', 'delivery', 'journal', 'purchases', 'readPurchase', 'recorder', 'starts']);
  for (const [name, own] of Object.entries({ delivery: switchOn.delivery, starts: switchOn.starts, purchases: switchOn.purchases, journal })) assert.equal(ports[name], own, name);
  assert.deepEqual(Object.values(given).map(({ length }) => length), [1, 1, 1]);
  const [inputs] = given.evidence, [portal] = given.portal;
  assert.deepEqual(Object.keys(inputs), ['delivery', 'journal', 'readPurchase', 'accounts', 'recorder', 'stopGuard', 'logger', 'now', 'readRetirementNonce']);
  for (const name of ['delivery', 'journal', 'readPurchase', 'recorder']) assert.equal(inputs[name], ports[name], name);
  assert.equal(inputs.accounts, accounts);
  for (const name of ['stopGuard', 'logger', 'now']) assert.equal(inputs[name], portal[name], name);
  assert.ok(typeof inputs.readRetirementNonce === 'function' && inputs.readRetirementNonce !== ports.chain && !Object.values(ports.chain).includes(inputs.readRetirementNonce));
  assert.equal(services.clientJournalOpens, 1);

  // The mounted routes: a read changes nothing, and the wallet's transactions are read for the retained request only once its caller is known.
  const { order, histories, post, kept, request: { network, transaction: { content: { chainIdentity } } } } = await fetchedRequest(w), before = kept();
  const lane = walletLane({ network, chainIdentity, address: w.buyer.wallet });
  const read = await post('journal', { op: 'get', lane });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal((await post('retire', { token: 'x'.repeat(order.token.length) })).status, 404);
  assert.deepEqual([kept(), histories], [before, []]);
  const { status, body } = await post('retire');
  assert.deepEqual([status, histories], [200, [w.buyer.wallet]], JSON.stringify(body));
});

test('the enabled app closes a fetched request that was never signed only when the node of its own chain shows its account number used', async (t) => {
  const clock = { ahead: 0 }, w = await startToDeliveryWorld(t, { appOptions: { now: () => Date.now() + clock.ahead } });
  const { chain, histories, post, kept, request } = await fetchedRequest(w), { wallet } = w.buyer, { nonce: planned, to: storageAddress } = request.transaction.content;
  const retirements = () => kept()[1].filter(({ kind }) => kind === 'retirement').map(({ body }) => JSON.parse(body)), said = async () => { clock.ahead += 61_000; return (await post('retire')).body.retirement?.state; };
  assert.equal(request.network, TP1_APPROVED_IDENTITY_RECORD.network);
  assert.equal(await said(), 'pending-retirement');
  const { hash } = chain.include(signedTransfer(w.buyer.user.wallet, planned));
  const { fetch: ownChain } = w.node;
  w.node.fetch = async (input, init) => {
    const reply = await ownChain(input, init);
    return JSON.parse(init.body).params?.[0]?.message === 'getBlockByNumber' ? Response.json(JSON.parse((await reply.text()).replaceAll(TP1_APPROVED_IDENTITY_RECORD.chainIdentity, 'ab'.repeat(32)))) : reply;
  };
  assert.equal(await said(), 'pending-retirement');
  assert.deepEqual([histories, retirements().map(({ state }) => state)], [[wallet], ['pending']]);
  w.node.fetch = ownChain;
  assert.equal(await said(), 'retired');
  assert.equal(await said(), 'retired');
  assert.deepEqual([histories, retirements().map(({ state, proofs }) => [state, proofs?.nonce, proofs?.absence])], [[wallet, wallet],
    [['pending', undefined, undefined], ['retired', { planned, transaction: { hash, blockNumber: 15 } }, { storageAddress, blockNumber: 20 }]]]);
});

const PAID_MEMBERS = PURCHASE_SERVICE_ACTIVE.filter((name) => name !== 'prepare' && !SESSION_RENEWALS.includes(name));
const ENTERED = { code: 'client_entry_reached' };

/**
 * The enabled app over the installed client whose paid members, all but `prepare`, stop at their entry: each records its call in
 * `entered` and refuses with its own code, so nothing behind it runs. `orderAt(status, options)` prepares one purchase of a buyer of
 * its own and saves `status` on it, with a seller commitment when `committed` and the record of its payment handout when `handedOut`;
 * `effects()` is what no refused action may change.
 */
async function entryWorld(t) {
  const entered = [], stopAt = (member) => async (args) => { entered.push([member, args]); throw new installedClient.OperationError(ENTERED.code, 'the test client entry was reached'); };
  const purchaseClientNamespace = { ...installedClient, createPurchaseService(options) {
    const service = installedClient.createPurchaseService(options);
    return options.passiveOnly === true ? service : { ...service, ...Object.fromEntries(PAID_MEMBERS.map((member) => [member, stopAt(member)])) };
  } };
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } });
  async function orderAt(status, { committed = false, handedOut = false } = {}) {
    const buyer = await world.linkBuyer(), { prepared: { id: operationId }, approvalUrl } = await world.openSession(buyer), { db, services: { ops } } = world.h.app;
    const { state } = ops.get(buyer.accountId, operationId), at = new Date().toISOString();
    if (committed) Object.assign(state.protocol, { stage: 'seller-committed', commitment: { contentHash: 'c'.repeat(64), committedAt: at, verifiedAt: at } });
    if (handedOut) recordMarkedHandout(world.h.app, { operationId, accountId: buyer.accountId, wallet: buyer.wallet });
    db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run(status, JSON.stringify(state), operationId);
    return { buyer, operationId, token: tokenFrom(approvalUrl), stored: () => world.h.app.services.ops.get(buyer.accountId, operationId) };
  }
  const effects = () => [world.counters.walletRequests, world.counters.sellerRequests, world.node.writes.length, world.captured.bridges.length];
  return { world, entered, orderAt, effects };
}

test('no paid action of the enabled app answers the held refusal once the hold is lifted', async (t) => {
  const { world, entered, orderAt, effects } = await entryWorld(t), { purchases } = world.h.app.services;
  // The purchase each action meets, and how often the app verifies its Listing anew before the client is asked: once for a new order
  // step, and never for a step of a committed purchase or one that reaches no seller.
  const committed = true, byAccount = true, cases = [
    ['issueApprovalChallenge', 'awaiting_approval', { committed }, 1], ['agreementDelegation', 'agreement_pending', {}, 1], ['agreementIdentity', 'agreement_pending', {}, 1],
    ['agreementIdentityAccept', 'agreement_pending', {}, 1], ['agreementContextAccept', 'agreement_pending', {}, 1], ['agreementPlan', 'agreement_pending', {}, 1],
    ['agreementSubmit', 'agreement_pending', {}, 1], ['protocolRecheck', 'agreement_pending', {}, 1], ['protocolRecheck', 'payment_uncertain', { committed }, 0],
    ['protocolRecheck', 'settled_verified', { committed }, 0], ['completionRequest', 'settled_verified', { committed }, 0], ['completionCountersign', 'settled_verified', { committed }, 0],
    ['approve', 'awaiting_approval', { committed }, 0], ['prepareHandoff', 'approved', { committed }, 0], ['nativePaymentLane', 'payment_handoff', { committed }, 0],
    ['reportWalletResult', 'payment_handoff', {}, 0], ['reportWalletResult', 'payment_handoff', { committed }, 0], ['cancel', 'agreement_pending', { byAccount }, 0],
    ['cancel', 'payment_handoff', { committed, byAccount, handedOut: true }, 0], ['retireUnsentAgreementPlan', 'cancelled', { byAccount }, 0]];
  assert.deepEqual([...new Set(cases.map(([member]) => member))].sort(), [...PAID_MEMBERS].sort(), 'every paid member is asked');
  for (const [member, status, { committed: isCommitted, byAccount: owned, handedOut }, verified] of cases) {
    const name = `${member} at ${status}`, { buyer, operationId, token, stored } = await orderAt(status, { committed: isCommitted, handedOut });
    assert.equal(stored().terms.protocol.profile, AGREEMENT_PROFILE);
    const args = owned ? { accountId: buyer.accountId, operationId } : { operationId, token }, before = [effects(), stored()], checked = world.verifierCalls.length;
    entered.length = 0;
    await assert.rejects(purchases[member](args), ENTERED, name);
    assert.deepEqual([entered, world.verifierCalls.length - checked], [[[member, args]], verified], name);
    assert.deepEqual([effects(), stored()], before, `${name}: nothing else happened`);
  }
  const { operationId, token } = await orderAt('awaiting_approval', { committed });
  entered.length = 0;
  for (const member of SESSION_RENEWALS) await assert.rejects(purchases[member]({ operationId, token }), { code: 'session_gone_reapprove' }, member);
  assert.deepEqual(entered, [], 'the client has no renewal, and nothing else is asked');
});

test('lifting the hold keeps the startup binding, wallet ownership and stop refusals', async (t) => {
  const { world, entered, orderAt, effects } = await entryWorld(t), orders = [];
  for (let count = 0; count < 3; count += 1) orders.push(await orderAt('awaiting_approval', { committed: true }));
  const [first, second, third] = orders, before = effects(), rows = orders.map(({ stored }) => stored());
  const challenge = ({ buyer, operationId, token }) => world.h.app.services.purchases.issueApprovalChallenge({ operationId, token, address: buyer.wallet });
  await assert.rejects(challenge(first), ENTERED, 'the state and the policy of these purchases refuse nothing');
  const killPath = join(world.h.dataDir, 'KILL');
  writeFileSync(killPath, '');
  await assert.rejects(challenge(second), { code: 'writes_stopped' });
  rmSync(killPath);
  world.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(second.buyer.wallet);
  await assert.rejects(challenge(second), { code: 'not_found' });
  world.node.chainIdentity = FIXTURE_CHAIN;
  await world.restart();
  const { ok, failureCode } = world.h.app.services.switchOn.startupResult;
  assert.deepEqual([ok, /^tp1_/.test(failureCode)], [false, true], failureCode);
  await assert.rejects(challenge(third), { code: failureCode });
  assert.deepEqual([entered.length, effects(), orders.map(({ stored }) => stored())], [1, before, rows], 'only the first challenge reached the client, and nothing was asked, sent or changed');
});

test('a paid prepare through the enabled app returns prepared terms with the four native declarations and moves no money', async (t) => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer(), { ops, coordinates } = world.h.app.services;
  const { prepared: { id, status, terms, state } } = await world.openSession(buyer), { protocol } = terms;
  assert.deepEqual([status, protocol.profile, state.protocol.stage], ['agreement_pending', AGREEMENT_PROFILE, 'identity']);
  const { sellerCommitment, nativePayment, nativePaymentEvidence, sellerTransport, agreementContext, nativeDelivery } = protocol;
  assert.deepEqual({ sellerCommitment, nativePayment, nativePaymentEvidence, agreementContext, nativeDelivery }, {
    sellerCommitment: 'dacs-chatgpt-plugin/devnet-native-seller-commitment/v1', nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment',
    nativePaymentEvidence: 'sdk-pay-dem-intake-native-evidence/loopback-v1', agreementContext: 'dacs-chatgpt-plugin/dem-delivery-context/v1', nativeDelivery: 'dacs-chatgpt-plugin/native-dem-delivery/v1' });
  assert.deepEqual([sellerTransport.profile, sellerTransport.durability], ['dacs-seller-http/v1', 'seller-intent-journal']);
  assert.deepEqual([ops.get(buyer.accountId, id).terms, coordinates.get(id) ?? null], [terms, null], 'the terms are saved and no payment is');
  assert.deepEqual([world.counters.writes, world.counters.walletRequests, world.counters.sellerRequests], [{}, 0, 0], 'preparing writes nothing to the node and asks no wallet and no seller');
});

test('a relay capability admits only the buyer\'s own purchase and wallet in the enabled app', async (t) => {
  const a = await declinedPaymentWorld(t), b = await declinedPaymentWorld(t, { beside: a }), { relayAccess } = a.h.app.services.switchOn, minted = [];
  for (const { buyer: { accountId, wallet }, prepare } of [a, b]) {
    const { operation: { id: operationId } } = await prepare('first');
    minted.push({ operationId, accountId, wallet, presented: relayAccess.mint({ operationId, phases: RELAY_PHASES }).capability });
  }
  for (const [own, other] of [minted, minted.toReversed()]) {
    const { operationId, accountId, wallet, presented } = own, admitted = relayAccess.admit({ presented, wallet, phase: 'rpc' });
    assert.ok(Object.isFrozen(admitted));
    assert.deepEqual([admitted.live, admitted.operationId, admitted.accountId, admitted.wallet], [true, operationId, accountId, wallet]);
    for (const given of [{ wallet: other.wallet }, { presented: 'x'.repeat(presented.length) }, { phase: 'settle' }]) {
      assert.throws(() => relayAccess.admit({ presented, wallet, phase: 'rpc', ...given }), (error) => error instanceof RelayAccessError && error.code === 'relay_access_denied', Object.keys(given)[0]);
    }
  }
});

test('the enabled app refuses unauthorised native execute with no node write', async (t) => {
  const w = await startToDeliveryWorld(t), { h, node, buyer } = w, { id, content } = await w.issued('first'), { publicOrigin } = h.config;
  const page = buyerRequests({ wallet: () => buyer.user.wallet, clock: Date, origin: () => h.origin, publicOrigin });
  const { capability } = h.app.services.switchOn.relayAccess.mint({ operationId: id, phases: RELAY_PHASES }), headers = () => ({ ...page.header(), cookie: buyer.user.jar.header(new URL(publicOrigin)) });
  const { status, body } = await page.post(RPC_PATH, nodeRead, { capability, headers: headers() });
  assert.equal(status, 200, `the same capability reads the node: ${JSON.stringify(body)}`);
  const calls = node.calls.length;
  for (const extra of ['confirmTx', 'broadcastTx']) {
    const answer = await page.post(RPC_PATH, { method: 'execute', params: [{ message: '', sender: buyer.wallet, receiver: buyer.wallet, timestamp: Date.now(), data: page.signTx(content), extra }] }, { capability, headers: headers() });
    assert.deepEqual(answer, { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } }, extra);
    assert.doesNotMatch(JSON.stringify(answer), /tp1_/);
  }
  assert.deepEqual([node.calls.length - calls, node.applied.size], [0, 0], 'the node is not asked and takes nothing');
});

test('two restarts from on to off keep one journal opened at the stored-value bound and never recreate a missing journal file', async (t) => {
  const evidence = [], boot = { purchases: 'on', before() {} }, copy = mkdtempSync(join(tmpdir(), 'no-journal-'));
  t.after(() => rmSync(copy, { recursive: true }));
  const routerFactories = { portal: createPortalRouter, agreementCreate: createAgreementCreateRouter, evidence(options) { evidence.push(options.journal); return createAgreementCreateEvidenceRouter(options); } };
  const world = await admittedSessionWorld(t, { appOptions: { routerFactories }, configure(config) {
    boot.before(config);
    return switchedOn({ intentApproval: 'on', sdkPurchases: boot.purchases })(config);
  } });
  const { claimed: { key }, record, seed } = await claimedLargest(world), { lane } = record, bound = maximum + headroom;
  assert.equal((await postBrowserStage(world, seed, { lane, record })).status, 200);
  const kept = async () => JSON.stringify([await world.h.app.services.clientJournal.get(key), world.h.app.db.prepare('SELECT * FROM agreement_create_deliveries').all(), world.h.app.db.prepare('SELECT * FROM agreement_create_events').all()]);
  const before = await kept();
  async function checkBoot(number) {
    const { switchOn, clientJournal: journal, clientJournalOpens } = world.h.app.services, value = 'x'.repeat(bound - 2), put = (text) => journal.withWalletLock(`bound-${number}`, () => journal.put(`bound-${number}`, text));
    assert.deepEqual([evidence.length, clientJournalOpens, evidence.at(-1) === journal], [number, 1, true], `boot ${number}`);
    if (boot.purchases === 'on') assert.equal(switchOn.createSwitchOnEvidencePorts({ journal }).journal, journal);
    else assert.equal(switchOn, null);
    await put(value);
    await assert.rejects(put(`${value}x`), { code: 'journal-capacity' });
    assert.equal(await journal.get(`bound-${number}`), value);
    assert.equal(await kept(), before, `boot ${number} reads the retained record back`);
  }
  await checkBoot(1);
  for (const [index, purchases] of ['off', 'on', 'off'].entries()) {
    boot.purchases = purchases;
    await world.restart();
    await checkBoot(index + 2);
  }
  // The same files, copied while no app has them open, without the journal file.
  let given;
  const isJournal = (path) => basename(path).startsWith(basename(world.journalPath));
  boot.before = (config) => {
    given = { ...config, dataDir: copy, databasePath: join(copy, basename(config.databasePath)) };
    cpSync(config.dataDir, copy, { recursive: true, filter: (from) => !isJournal(from) });
  };
  await world.restart();
  await checkBoot(5);
  for (const sdkPurchases of ['off', 'on']) {
    await assert.rejects(createApp({ config: switchedOn({ intentApproval: 'on', sdkPurchases })(given), fetchImpl: routedFetch(world.node) }), { code: 'journal-absent' }, sdkPurchases);
    assert.deepEqual(readdirSync(copy).filter(isJournal), [], 'no journal file is made');
  }
});

test('both browser stages of the largest wallet record are stored once through the mounted journal route, and only with the capability of the claim', async (t) => {
  const world = await admittedSessionWorld(t), { claimed, record, seed } = await claimedLargest(world), { lane } = record, accepted = { ...record, stage: 'broadcast-accepted' };
  // The wallet journal keeps an accepted record as waiting for its readback.
  const waiting = { ...record, stage: 'sr2-readback-pending' };
  const foreign = { ...seed, delivery: { journalCapability: 'x'.repeat(43) } };
  assert.deepEqual(await postBrowserStage(world, foreign, { lane, record }), { status: 404, body: { error: 'not_found', message: 'not_found' } });
  assert.deepEqual([claimed.events(), await claimed.current()], [[], undefined], 'a refused stage is not stored');
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record }), { status: 200, body: { record, stored: true } });
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record: accepted }), { status: 200, body: { record: waiting, stored: true } });
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record: accepted }), { status: 200, body: { record: waiting, stored: false } });
  assert.deepEqual([claimed.events().map(({ stage }) => stage), await claimed.current()], [['broadcast-started', 'broadcast-accepted'], waiting]);
  assert.deepEqual([world.counters.walletRequests, world.counters.writes], [0, {}], 'storing a stage asks no wallet and writes nothing to the node');
});

test('the largest browser record fits the journal limit, and its finished value fits the stored value limit', async (t) => {
  const world = await admittedSessionWorld(t), { claimed, record, seed } = await claimedLargest(world);
  const { issued, finished } = await measureBodies(world, seed);
  assert.equal(finished, null, 'nothing is finished yet');
  assert.deepEqual(issued.map(({ shape }) => shape), ['quotes up to the request limit', 'escaped schemaUrl']);
  assert.equal(Math.max(...issued.map(({ bytes }) => bytes)), maximum, 'the limit is the body of the larger shape');
  await postBrowserStage(world, seed, { lane: record.lane, record });
  await postBrowserStage(world, seed, { lane: record.lane, record: { ...record, stage: 'broadcast-accepted' } });
  assert.equal((await measureBodies(world, seed)).finished, null, 'an accepted record has no receipt yet');
  const value = finishedRecord(record), journal = world.h.app.services.clientJournal;
  await journal.withWalletLock(claimed.key, () => journal.put(claimed.key, value));
  const measured = await measureBodies(world, seed);
  assert.deepEqual(measured, { issued, finished: Buffer.byteLength(canonicalize(value)) });
  assert.ok(measured.finished > maximum - headroom && measured.finished <= maximum + headroom);
});
