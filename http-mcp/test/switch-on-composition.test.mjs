// SDK purchases on: the process members the switch-on composition builds once and hands on. The evidence ports, the
// routers' inputs and the CREATE delivery gate all hold the same process objects; the node connection can be prepared
// before createApp and is then the app's only one. The node is a scripted double on an .invalid origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { canonicalize, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { assertTp1Binding } from '@kynesyslabs/dacs/wire';
import * as installedClient from '@kynesyslabs/dacs-client';
import { OperationError } from '@kynesyslabs/dacs-client';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { linkedUser, tool } from './helpers/flows.mjs';
import { FIXTURE_CHAIN, NODE_ORIGIN, TRANSPORT_AUTHORITY, accountOf, purchaseArgs, recordingClient, routedFetch, seedHandoffPurchase, switchOnHarness, switchedOn, tp1Node } from './helpers/switch-on-world.mjs';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { INSTRUCTIONS } from '../src/mcp/server.mjs';
import { createLogger } from '../src/util/log.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { composeSdkPurchasesOn, preflightSwitchOn, prepareSwitchOnOwner } from '../src/sdk/switch-on.mjs';
import { openDurableWalletJournal, walletLane, walletLaneKey } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { purchaseStore, transaction } from '../src/store/database.mjs';
import { RelayAccessError } from '../src/wallet/relay-access.mjs';

// The client exports no subpath for its retained payment proof, so it is loaded by file next to the package entry.
const { purchaseCommitment, sellerCommitmentWitness } = await import(new URL('./dacs/retained-native-lane-proof.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const PORT_NAMES = ['chain', 'delivery', 'journal', 'purchases', 'readPurchase', 'recorder', 'starts'];
const LOCAL = { endpoint: `${NODE_ORIGIN}/`, transportAuthority: TRANSPORT_AUTHORITY, connectionId: 'test-connection' };

/**
 * A recorder subpath namespace whose factory applies the client's admission shape check: it throws TypeError
 * admission_required unless `admission` has exactly the members binding (an object) and currentLocal (a function).
 * `built` lists the options of each recorder it built.
 */
function admissionRequiringRecorder() {
  const built = [];
  const createPurchaseEvidenceRecorder = (options) => {
    const { admission } = options;
    if (admission === null || typeof admission !== 'object' || Object.keys(admission).sort().join() !== 'binding,currentLocal'
      || typeof admission.binding !== 'object' || admission.binding === null || typeof admission.currentLocal !== 'function') {
      throw new TypeError('admission_required');
    }
    built.push(options);
    return Object.freeze({ recorder: built.length });
  };
  return { built, recorderNamespace: { createPurchaseEvidenceRecorder } };
}

/** Asserts that `admission` admits no purchase action: the wire's binding check refuses its binding, and its currentLocal throws the startup `code`. */
async function assertPassiveOnly(admission, code) {
  await assert.rejects(assertTp1Binding(admission.binding, LOCAL), (error) => error.code === 'tp1_binding_required');
  assert.throws(() => admission.currentLocal(), (error) => error.code === code);
}

function processJournal(h) {
  assert.equal(h.app.services.clientJournalOpens, 1);
  const journal = h.app.services.clientJournal;
  assert.ok(journal);
  assert.equal(h.app.services.switchOn.createSwitchOnEvidencePorts({ journal }).journal, journal);
  return journal;
}

/** A switch-on configuration over NODE_ORIGIN with its own data directory, removed after the test. */
function directConfig(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'switch-on-direct-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const env = { DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: dataDir };
  return switchedOn({ chain: { rpcUrl: NODE_ORIGIN, network: 'demos-testnet', timeoutMs: 1000 } })(loadConfig(env));
}

async function directApp(t, options) {
  const app = await createApp({ logger: createLogger({ level: 'error', sink: () => {} }), ...options });
  t.after(() => app.close());
  return app;
}

test('the switch-on evidence ports are exactly the seven process members by reference, with the injected journal untouched, no recorder while its subpath is absent, and the same ports on a repeat call', async (t) => {
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const { switchOn, purchases, chain } = h.app.services;
  const journal = processJournal(h);
  const ports = switchOn.createSwitchOnEvidencePorts({ journal });
  assert.deepEqual(Object.keys(ports).sort(), PORT_NAMES);
  assert.ok(Object.isFrozen(ports));
  assert.equal(ports.purchases, purchases);
  assert.equal(ports.chain, chain);
  assert.equal(ports.starts, switchOn.routeInputs.portal.startIntents);
  assert.equal(ports.starts, switchOn.routeInputs.agreementCreate.starts);
  assert.equal(ports.delivery, switchOn.routeInputs.portal.createDelivery);
  assert.equal(ports.delivery, switchOn.routeInputs.agreementCreate.delivery);
  assert.equal(ports.journal, journal);
  assert.equal(ports.recorder, null);
  assert.equal(switchOn.createSwitchOnEvidencePorts({ journal }), ports, 'a repeat call builds nothing new');
  assert.throws(() => switchOn.createSwitchOnEvidencePorts({ journal: {} }), TypeError, 'a second journal is refused');
  const user = await linkedUser(h);
  const purchase = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
  assert.equal(ports.readPurchase(purchase.id, purchase.token).id, purchase.id);
  assert.equal(ports.readPurchase(purchase.id, 'x'.repeat(43)), null);
  assert.deepEqual(await journal.entries(), []);
});

test('with the recorder subpath namespace given to createApp, the evidence ports build the recorder once over the injected journal and the startup admission', async (t) => {
  const { built, recorderNamespace } = admissionRequiringRecorder();
  const { h } = (await switchOnHarness(t, { appOptions: { recorderNamespace } }));
  const withJournal = h.app.services.switchOn, journal = processJournal(h);
  const ports = withJournal.createSwitchOnEvidencePorts({ journal });
  withJournal.createSwitchOnEvidencePorts({ journal });
  assert.equal(built.length, 1);
  assert.equal(built[0].journal, journal);
  assert.equal(built[0].admission.binding, withJournal.startupResult.binding);
  assert.equal(ports.recorder.recorder, 1);
});

test('after a failed startup binding, the evidence ports build the recorder over a passive-only admission that the binding check refuses, whether the node refused the binding or no node connection was made', async (t) => {
  for (const [label, options, code] of [['node refused', { node: tp1Node({ chainIdentity: FIXTURE_CHAIN }) }, 'tp1_connection_unverified'],
    ['no connection', { settings: { tp1TransportAuthority: undefined } }, 'tp1_local_binding_invalid']]) {
    const { built, recorderNamespace } = admissionRequiringRecorder();
    const { h } = (await switchOnHarness(t, { ...options, appOptions: { recorderNamespace } }));
    const { switchOn } = h.app.services;
    assert.equal(switchOn.startupResult.failureCode, code, label);
    if (label === 'no connection') assert.equal(switchOn.owner, null, 'the startup failed before any node connection');
    const journal = processJournal(h);
    assert.equal(switchOn.createSwitchOnEvidencePorts({ journal }).recorder.recorder, 1, label);
    assert.equal(built[0].journal, journal, label);
    await assertPassiveOnly(built[0].admission, code);
  }
});

test('after a startup binding that timed out, the evidence ports build the recorder over a passive-only admission that the binding check refuses', async (t) => {
  const { built, recorderNamespace } = admissionRequiringRecorder();
  const node = tp1Node({ mode: 'silent' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = switchOnHarness(t, { node, appOptions: { recorderNamespace } });
  if (await Promise.race([started.then(() => false, () => false), node.requested.then(() => true)])) t.mock.timers.tick(10_000);
  const { h } = await started, { switchOn } = h.app.services;
  t.mock.timers.reset();
  assert.equal(switchOn.startupResult.failureCode, 'tp1_authority_timeout');
  assert.equal(switchOn.createSwitchOnEvidencePorts({ journal: processJournal(h) }).recorder.recorder, 1);
  await assertPassiveOnly(built[0].admission, 'tp1_authority_timeout');
});

test('the portal and CREATE routers are built with the switch-on route inputs themselves, which share the process\'s one relay capability store', async (t) => {
  const captured = { evidence: [] };
  const routerFactories = {
    portal: (options) => { captured.portal = options; return createPortalRouter(options); },
    agreementCreate: (options) => { captured.agreementCreate = options; return createAgreementCreateRouter(options); },
    evidence: (options) => { captured.evidence.push(options); return createAgreementCreateEvidenceRouter(options); },
  };
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' }, appOptions: { routerFactories } });
  const { switchOn } = h.app.services;
  assert.ok(Object.isFrozen(switchOn.routeInputs));
  assert.equal(captured.portal, switchOn.routeInputs.portal);
  assert.equal(captured.agreementCreate, switchOn.routeInputs.agreementCreate);
  assert.ok(switchOn.relayAccess, 'the process has a relay capability store');
  assert.equal(captured.portal.relayAccess, switchOn.relayAccess);
  assert.equal(captured.agreementCreate.relayAccess, switchOn.relayAccess);
  assert.equal(captured.evidence.length, 1);
});

test('createApp refuses a router factory map that is missing a router, has one that is not a function or names an unknown one, before it opens anything', async (t) => {
  let called = 0;
  const wrapped = (factory) => (options) => { called += 1; return factory(options); };
  const portal = wrapped(createPortalRouter), agreementCreate = wrapped(createAgreementCreateRouter), evidence = wrapped(createAgreementCreateEvidenceRouter);
  const maps = [[{ agreementCreate, evidence }, 'portal'], [{ portal, evidence }, 'agreementCreate'], [{ portal, agreementCreate }, 'evidence'], [{ portal, agreementCreate, evidence: 'x' }, 'evidence'],
    [{ portal, agreementCreate, evidence, extra: () => {} }, 'extra'], [null, 'routerFactories'], [[portal, agreementCreate, evidence], 'routerFactories'], [Object.create({ portal, agreementCreate, evidence }), 'routerFactories']];
  for (const [routerFactories, name] of maps) {
    const config = directConfig(t), node = tp1Node();
    await assert.rejects(createApp({ config, fetchImpl: routedFetch(node), logger: createLogger({ level: 'error', sink: () => {} }), routerFactories }), { name: 'TypeError',
      message: `createApp routerFactories needs exactly the portal, agreementCreate and evidence functions; ${name} is missing, not a function or unknown` });
    assert.deepEqual([called, existsSync(config.databasePath), readdirSync(config.dataDir), node.reads], [0, false, [], []], name);
  }
});

test('with the switch on, the CREATE delivery gate reads KILL on every call: present answers writes_stopped, absent leaves the purchase hold, and a failed startup binding answers its own code', async (t) => {
  const { h } = await switchOnHarness(t);
  const { delivery } = h.app.services.switchOn.createSwitchOnEvidencePorts({ journal: processJournal(h) });
  assert.equal(delivery.gate(), 'purchase_path_held');
  writeFileSync(join(h.dataDir, 'KILL'), '');
  assert.equal(delivery.gate(), 'writes_stopped');
  rmSync(join(h.dataDir, 'KILL'));
  assert.equal(delivery.gate(), 'purchase_path_held');
  const failed = (await switchOnHarness(t, { node: tp1Node({ chainIdentity: FIXTURE_CHAIN }) })).h;
  assert.equal(failed.app.services.switchOn.createSwitchOnEvidencePorts({ journal: processJournal(failed) }).delivery.gate(), 'tp1_connection_unverified');
});

test('createApp binds over a node connection prepared for its own configuration and opens none of its own, and builds its own when the prepared one is for another configuration', async (t) => {
  const [prepared, own] = [tp1Node(), tp1Node()];
  const config = directConfig(t);
  const app = await directApp(t, { config, fetchImpl: routedFetch(own), preparedOwner: prepareSwitchOnOwner({ config, fetchImpl: routedFetch(prepared) }) });
  assert.equal(app.services.switchOn.startupResult.ok, true);
  assert.ok(prepared.reads.length > 0, 'the startup binding read the node over the prepared connection');
  assert.deepEqual(own.reads, [], 'no second connection');

  const [foreign, fallback] = [tp1Node(), tp1Node()];
  const other = directConfig(t);
  const second = await directApp(t, { config: other, fetchImpl: routedFetch(fallback), preparedOwner: prepareSwitchOnOwner({ config: directConfig(t), fetchImpl: routedFetch(foreign) }) });
  assert.equal(second.services.switchOn.startupResult.ok, true);
  assert.deepEqual(foreign.reads, [], 'a connection prepared for another configuration is not used');
  assert.ok(fallback.reads.length > 0);
});

test('the operation store exposes the stored handoff expiry as handoffExpiresAt, and relay access refuses a malformed stored expiry with relay_access_denied rather than a RangeError', async (t) => {
  const { h } = await switchOnHarness(t);
  const user = await linkedUser(h);
  const purchase = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address, handoffExpiresAt: 'bad' });
  assert.equal(h.app.services.ops.getByHandoff(purchase.id, purchase.token).handoffExpiresAt, 'bad');
  assert.throws(() => h.app.services.switchOn.relayAccess.mint({ operationId: purchase.id, phases: ['bind'] }), RelayAccessError);
});

test('the app database exports its one purchase store, whose transaction is the one every store write runs in', () => {
  assert.equal(purchaseStore.transaction, transaction);
});

test('with the switch on, the MCP server gives the standard instructions, and prepare_purchase without a protocol is refused as invalid input', async (t) => {
  const { h } = await switchOnHarness(t);
  const client = new Client({ name: 'switch-on-instructions', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(h.mcpUrl)));
  t.after(() => client.close());
  assert.equal(client.getInstructions(), INSTRUCTIONS);
  const user = await linkedUser(h);
  const prepared = await tool(h, user, 'prepare_purchase', { listingId: 'fixture-report', version: 1, seller: user.wallet.claim, idempotencyKey: 'no-protocol' });
  assert.equal(prepared.raw?.isError, true);
  assert.equal(prepared.raw.structuredContent, undefined);
  assert.match(prepared.message, /protocol/);
});

const JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const WEEK = 604800000;

async function buyerApp(t, appOptions = {}) {
  const recorder = recordingClient();
  const { h, node } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' },
    appOptions: { purchaseClientNamespace: recorder.purchaseClientNamespace, ...appOptions } });
  const user = await linkedUser(h);
  const { ops, purchases } = h.app.services;
  return { h, node, user, ops, purchases, ...recorder };
}

test('one facade reaches services, both routers and the evidence ports, and the process reader shares the raw stop and is built once on first use', async t => {
  const routes = [];
  const capture = factory => options => { routes.push(options.purchases); return factory(options); };
  const { h, user, factories, purchases, ops } = await buyerApp(t, {
    routerFactories: { portal: capture(createPortalRouter), agreementCreate: capture(createAgreementCreateRouter), evidence: createAgreementCreateEvidenceRouter },
  });
  const { switchOn } = h.app.services;
  assert.equal(routes.length, 2);
  assert.ok(Object.isFrozen(purchases));
  for (const facade of [...routes, switchOn.createSwitchOnEvidencePorts({ journal: processJournal(h) }).purchases]) assert.equal(facade, purchases);
  const { operation: { id, accountId }, handoffToken: token } = ops.createIdempotent(purchaseArgs(h, user));
  assert.equal(factories.length, 0);
  purchases.status(accountId, id);
  purchases.status(accountId, id);
  assert.equal(factories.length, 2);
  for (const options of factories) {
    assert.equal(options.passiveOnly, true);
    assert.equal(options.admission.binding, switchOn.startupResult.binding);
    assert.equal(options.store, purchaseStore);
    assert.equal(options.chain, h.app.services.chain);
    for (const name of ['feeCeilingOs', 'dacsProtocol', 'journal']) assert.ok(!(name in options));
  }
  await assert.rejects(purchases.nativePaymentLaneRead({ operationId: id, token }), { code: 'native_payment_lane_held' });
  assert.equal(factories.length, 4);
  for (const options of factories) assert.equal(options.stopped, factories[2].stopped);
});

test('with actions admitted a live buyer session supplies the approval link and actionable evidence', async t => {
  const at = Date.now();
  const { h, user, purchases, ops, calls } = await buyerApp(t, { now: () => at });
  const { operation: { id, accountId }, handoffToken: token } = ops.createIdempotent(purchaseArgs(h, user, { at }));
  const read = () => {
    const { approvalUrl, operation } = purchases.status(accountId, id);
    return [approvalUrl, purchases.portalEvidence(operation).actionable];
  };
  assert.deepEqual(read(), [null, false]);
  await assert.rejects(purchases.nativePaymentLaneRead({ operationId: id, token }), { code: 'native_payment_lane_held' });
  const live = read();
  assert.match(live[0], /\/portal\/purchase\//);
  assert.equal(live[1], true);
  assert.deepEqual(live, [calls.at(-2).result.approvalUrl, calls.at(-1).result.actionable]);
  assert.deepEqual(calls.map(c => [c.name, c.reader]), [['status', true], ['portalEvidence', true],
    ['nativePaymentLaneRead', false], ['status', false], ['portalEvidence', false]]);
  assert.equal(calls[0].result.approvalUrl, null);
  assert.equal(calls[1].result.actionable, false);
});

/**
 * Turns `buyer`'s prepared purchase into one whose payment was approved and handed out once, in the app's own stores and journal,
 * with its Agreement's transaction on the wallet's lane. Resolves `{ operationId, token, key, retained }`, `key` naming the lane.
 */
async function handedOutPayment(world, buyer) {
  const { prepared: { id: operationId, terms }, approvalUrl } = await world.openSession(buyer);
  const { db, services: { ops, coordinates, clientJournal } } = world.h.app;
  const { payee } = terms.seller, { amountOs } = terms.price, payload = { fixture: 'payment' }, at = new Date().toISOString();
  const retained = { stage: 'broadcast-accepted', hash: 'c'.repeat(64), nonce: 1 };
  const commitment = { signer: terms.seller.claim, contentHash: 'd'.repeat(64), committedAt: at, verifiedAt: at };
  const proof = { proofVersion: '1', chainIdentity: terms.domain.chainIdentity, writer: buyer.wallet, operation: 'create', signedTransactionHash: retained.hash, finalityProofHash: 'f'.repeat(64),
    nativeRead: { programName: logicalToStorageProgramName('agreement'), valueHash: 'e'.repeat(64), observedAt: 1 } };
  const anchorReceipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized', observationDisposition: 'established',
    logicalAddress: 'agreement', nativeAddress: 'stor-fixture', contentHash: 'e'.repeat(64), transactionRef: { kind: 'demos-storage-program', value: retained.hash }, writer: 'did:demos:agent:' + buyer.wallet.slice(2),
    nonce: String(retained.nonce), observedAt: 1, blockRef: { id: 'block', height: '1', timestamp: 1 }, evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  const state = ops.get(buyer.accountId, operationId).state;
  Object.assign(state.protocol, { stage: 'seller-committed', nativePaymentLaneIssued: true, commitment, agreement: { terms: { payee, price: { amountOs } }, anchorReceipt } });
  db.prepare("UPDATE operations SET status = 'payment_handoff', state = ? WHERE id = ?").run(JSON.stringify(state), operationId);
  const operation = ops.get(buyer.accountId, operationId);
  db.prepare("INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at) VALUES ('challenge', 'nonce', 'approval', ?, '{}', 'message', ?, ?)").run(buyer.accountId, at, at);
  db.prepare("INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES ('approval', ?, 'challenge', ?, ?, 'signature', ?)").run(operationId, buyer.wallet, operation.termsHash, at);
  const { payloadHash, nonceFence, expectedNonce } = coordinates.save({ operationId, kind: 'purchase', network: terms.network, from: buyer.wallet, target: payee, amountOs, nonceFence: 1, expectedNonce: 2, payload });
  ops.record(operationId, 'payment_handoff', { recheck: state.preparedVerification.evidence.chainMode, commitment: purchaseCommitment(operation), sellerCommitmentWitness: sellerCommitmentWitness(commitment), payloadHash, nonceFence, expectedNonce });
  ops.record(operationId, 'protocol_native_wallet_guard_issued', { createHash: retained.hash, createNonce: retained.nonce });
  const key = walletLane({ network: terms.network, chainIdentity: terms.domain.chainIdentity, address: buyer.wallet });
  // Written as the client's receipt readback leaves it: a lane view stores no accepted broadcast.
  await clientJournal.put(walletLaneKey(key), retained);
  return { operationId, token: new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t'), key, retained };
}

test('a payment that was handed out is still read back after a restart whose client admits every session part but the seller transport', async t => {
  let refused = false;
  const purchaseClientNamespace = { ...installedClient, createSourceDemoSellerTransport(options) {
    if (refused) throw new OperationError('profile_not_admitted', 'refused by this test');
    return installedClient.createSourceDemoSellerTransport(options);
  } };
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } }), buyer = await world.linkBuyer();
  const { operationId, token, key, retained } = await handedOutPayment(world, buyer);
  refused = true;
  await world.restart();
  const { db, services: { purchases, clientJournal } } = world.h.app, { captured, counters, node } = world;
  const kept = async () => [databaseRows(db), await clientJournal.entries(), counters.walletRequests, counters.sellerRequests, captured.bridges.length, node.writes.length], before = await kept();
  assert.deepEqual(await purchases.nativePaymentLaneRead({ operationId, token, key }), { record: { readback: true, retained } });
  assert.equal(captured.protocols.at(-1).dacsProtocol.sellerTransport, null);
  const { operation } = purchases.status(buyer.accountId, operationId);
  assert.equal(operation.status, 'payment_handoff');
  assert.equal(purchases.portalEvidence(operation).actionable, false);
  await assert.rejects(purchases.prepare(world.prepareArgs(buyer, 'another')), { code: 'profile_not_admitted' });
  assert.deepEqual(await kept(), before);
});

test('with KILL present an authenticated lookup and two lane reads return the retained lane, and nothing is refreshed, signed, sent or written', async t => {
  const world = await admittedSessionWorld(t), buyer = await world.linkBuyer();
  const { operationId, token, key, retained } = await handedOutPayment(world, buyer);
  const { db, services: { purchases, clientJournal, ops } } = world.h.app;
  writeFileSync(join(world.h.dataDir, 'KILL'), '');
  const { captured, counters, node } = world;
  const kept = async () => ({ rows: databaseRows(db), journal: await clientJournal.entries(), built: [captured.protocols.length, captured.sources.length, captured.native.length],
    asked: [counters.walletRequests, counters.sellerRequests, captured.bridges.length, node.writes.length] });
  const before = await kept(), read = (lane = key) => purchases.nativePaymentLaneRead({ operationId, token, key: lane });
  assert.equal(purchases.portalOperation(operationId, token).id, operationId);
  for (let time = 0; time < 2; time += 1) assert.deepEqual(await read(), { record: { readback: true, retained } });
  assert.deepEqual(await kept(), before);
  assert.deepEqual(before.built.slice(0, 2), [1, 1]);
  assert.deepEqual(before.asked, [0, 0, 0, 0]);
  // A foreign lane or link, and each part of the retained proof when it no longer holds, gives the client's own refusal.
  await assert.rejects(read('another-lane'), { code: 'wallet_lane_mismatch' });
  await assert.rejects(purchases.nativePaymentLaneRead({ operationId, token: 'x'.repeat(43), key }), { code: 'not_found' });
  const row = db.prepare('SELECT terms, state FROM operations WHERE id = ?').get(operationId);
  const changed = async (sql, value, restore, code) => {
    db.prepare(sql).run(value, operationId);
    const rows = databaseRows(db);
    await assert.rejects(read(), { code });
    assert.equal(databaseRows(db), rows);
    db.prepare(sql).run(restore, operationId);
  };
  await changed('UPDATE approvals SET signer_address = ? WHERE operation_id = ?', `0x${'9'.repeat(64)}`, buyer.wallet, 'native_payment_lane_held');
  const terms = JSON.parse(row.terms), state = JSON.parse(row.state);
  await changed('UPDATE operations SET terms = ? WHERE id = ?', JSON.stringify({ ...terms, domain: { ...terms.domain, chainIdentity: FIXTURE_CHAIN } }), row.terms, 'native_payment_lane_unverified');
  await changed('UPDATE operations SET state = ? WHERE id = ?', JSON.stringify({ ...state, protocol: { ...state.protocol, nativePaymentLaneIssued: undefined } }), row.state, 'native_payment_lane_held');
  assert.deepEqual(await read(), { record: { readback: true, retained } }, 'the restored proof reads again');
  assert.deepEqual((({ built, asked, journal }) => ({ built, asked, journal }))(await kept()), { built: before.built, asked: before.asked, journal: before.journal });
  // A second handoff makes the issued guard stale.
  ops.record(operationId, 'payment_handoff', ops.history(operationId).findLast(({ type }) => type === 'payment_handoff').data);
  await assert.rejects(read(), { code: 'native_payment_lane_unverified' });
});

test("a purchase inserted with the client's arguments is readable by link and job id until the link expires", async t => {
  let clock = Date.now();
  const { h, user, ops, purchases } = await buyerApp(t, { now: () => clock });
  const args = purchaseArgs(h, user, { jobId: JOB, at: clock });
  const { operation, handoffToken } = ops.createIdempotent(args);
  const expires = Date.parse(operation.createdAt) + WEEK;
  assert.equal(operation.handoffExpiresAt, new Date(expires).toISOString());
  assert.deepEqual(ops.findByJobId(JOB), operation);
  assert.deepEqual(purchases.portalOperation(operation.id, handoffToken), operation);
  await h.restart();
  const reopened = h.app.services;
  clock = expires - 1;
  assert.deepEqual(reopened.ops.createIdempotent(args), { operation, handoffToken, created: false });
  assert.deepEqual(reopened.purchases.portalOperation(operation.id, handoffToken), operation);
  clock++;
  assert.throws(() => reopened.purchases.portalOperation(operation.id, handoffToken), { code: 'not_found' });
  assert.deepEqual(reopened.ops.findByJobId(JOB), operation);
  assert.equal(reopened.ops.history(operation.id).length, 1);
});

test('a used job id refuses a second purchase and other operation kinds save neither column', async t => {
  const { h, user, ops } = await buyerApp(t);
  const args = purchaseArgs(h, user, { jobId: JOB });
  const first = ops.createIdempotent(args).operation;
  assert.throws(() => ops.createIdempotent({ ...args, idempotencyKey: 'second' }), { code: 'job_id_collision' });
  assert.deepEqual(ops.list(first.accountId), [first]);
  const fresh = purchaseArgs(h, user, { jobId: JOB.slice(0, -1) + 'W', key: 'second' });
  assert.equal(ops.createIdempotent(fresh).created, true);
  assert.equal(ops.findByJobId(fresh.jobId).state.protocol.anchorWrite.jobId, fresh.jobId);
  assert.equal(ops.createIdempotent(fresh).created, false);
  assert.throws(() => ops.createIdempotent({ ...args, request: {} }), { code: 'idempotency_conflict' });
  assert.deepEqual(ops.findByJobId(JOB), first);
  for (const kind of ['purchase', 'agent', 'publication', 'identity']) {
    const input = purchaseArgs(h, user, { key: 'plain' });
    const { operation } = ops.createIdempotent(kind === 'purchase' ? input : { ...input, kind, jobId: JOB });
    assert.equal(h.app.db.prepare('SELECT job_id FROM operations WHERE id = ?').get(operation.id).job_id, null);
    assert.equal(operation.handoffExpiresAt, kind === 'purchase' ? new Date(Date.parse(operation.createdAt) + WEEK).toISOString() : null);
  }
});

test('a failed creation event leaves the purchase key and job available on restart', async t => {
  const { h, user, ops } = await buyerApp(t);
  const args = purchaseArgs(h, user, { jobId: JOB });
  h.app.db.exec("CREATE TEMP TRIGGER stop_event BEFORE INSERT ON operation_events BEGIN SELECT RAISE(ABORT, 'event refused'); END");
  assert.throws(() => ops.createIdempotent(args), /event refused/);
  await h.restart();
  const reopened = h.app.services.ops;
  assert.equal(reopened.findByKey(args.accountId, 'purchase', args.idempotencyKey), null);
  assert.equal(reopened.findByJobId(JOB), null);
  assert.equal(reopened.createIdempotent(args).created, true);
  assert.equal(reopened.findByJobId(JOB).terms.protocol.jobId, JOB);
});

/**
 * A switch-on descriptor the test composes itself over a harness's stores, with `recorderNamespace`, so that its
 * evidence ports start unbound; `journal()` opens a new durable journal of its own. Both are closed after the test.
 */
async function unboundPorts(t, recorderNamespace) {
  const { h, node } = await switchOnHarness(t);
  const { db, services: { accounts, ops, coordinates, challenges, directory, chain } } = h.app;
  const composed = await composeSdkPurchasesOn({ config: h.config, db, accounts, ops, coordinates, challenges, directory, chain, fetchImpl: routedFetch(node),
    now: () => Date.now(), logger: createLogger({ level: 'error', sink: () => {} }), stopped: () => false, preflight: await preflightSwitchOn({ config: h.config }),
    recorderNamespace });
  t.after(() => composed.close());
  const dir = mkdtempSync(join(tmpdir(), 'switch-on-ports-'));
  const journals = [];
  t.after(() => { for (const journal of journals) journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const journal = () => {
    const opened = openDurableWalletJournal({ path: join(dir, `journal-${journals.length}.sqlite`), mode: 'create' });
    journals.push(opened);
    return opened;
  };
  return { composed, journal };
}

test('evidence ports asked for with no journal build no recorder and bind nothing, so a later journal still binds', async (t) => {
  const { built, recorderNamespace } = admissionRequiringRecorder();
  const { composed, journal } = await unboundPorts(t, recorderNamespace);
  const ports = composed.createSwitchOnEvidencePorts({ journal: null });
  assert.deepEqual(Object.keys(ports).sort(), PORT_NAMES);
  assert.deepEqual([ports.journal, ports.recorder, built.length], [null, null, 0]);
  assert.notEqual(composed.createSwitchOnEvidencePorts(), ports, 'nothing was kept');
  const first = journal();
  assert.equal(composed.createSwitchOnEvidencePorts({ journal: first }).journal, first);
});

test('the first evidence ports asked for with a journal bind it and build the recorder once', async (t) => {
  const { built, recorderNamespace } = admissionRequiringRecorder();
  const { composed, journal } = await unboundPorts(t, recorderNamespace);
  const first = journal();
  const ports = composed.createSwitchOnEvidencePorts({ journal: first });
  assert.equal(ports.journal, first);
  assert.equal(built.length, 1);
  assert.equal(built[0].journal, first);
  assert.equal(built[0].admission.binding, composed.startupResult.binding, 'the startup admission');
  assert.deepEqual(ports.recorder, { recorder: 1 });
});

test('evidence ports asked for again with the same journal are the same object and build nothing', async (t) => {
  const { built, recorderNamespace } = admissionRequiringRecorder();
  const { composed, journal } = await unboundPorts(t, recorderNamespace);
  const first = journal();
  const ports = composed.createSwitchOnEvidencePorts({ journal: first });
  assert.equal(composed.createSwitchOnEvidencePorts({ journal: first }), ports);
  assert.equal(built.length, 1);
});

test('evidence ports asked for with another journal, or with none, after binding are refused and the first journal stays bound', async (t) => {
  const { built, recorderNamespace } = admissionRequiringRecorder();
  const { composed, journal } = await unboundPorts(t, recorderNamespace);
  const first = journal();
  const ports = composed.createSwitchOnEvidencePorts({ journal: first });
  assert.throws(() => composed.createSwitchOnEvidencePorts({ journal: journal() }), TypeError);
  assert.throws(() => composed.createSwitchOnEvidencePorts({ journal: null }), TypeError);
  assert.throws(() => composed.createSwitchOnEvidencePorts(), TypeError);
  assert.equal(composed.createSwitchOnEvidencePorts({ journal: first }), ports);
  assert.equal(built.length, 1);
});

test('a recorder that fails to build leaves the evidence ports unbound and the same journal binds on a later call', async (t) => {
  const failure = new Error('recorder failed');
  let calls = 0;
  const recorderNamespace = { createPurchaseEvidenceRecorder: (options) => {
    calls += 1;
    if (calls === 1) throw failure;
    return Object.freeze({ journal: options.journal });
  } };
  const { composed, journal } = await unboundPorts(t, recorderNamespace);
  const first = journal();
  assert.throws(() => composed.createSwitchOnEvidencePorts({ journal: first }), (error) => error === failure);
  const ports = composed.createSwitchOnEvidencePorts({ journal: first });
  assert.equal(ports.journal, first);
  assert.equal(ports.recorder.journal, first);
  assert.equal(calls, 2);
});

test('evidence ports asked for with a journal that is not an object are refused and bind nothing', async (t) => {
  const { built, recorderNamespace } = admissionRequiringRecorder();
  const { composed, journal } = await unboundPorts(t, recorderNamespace);
  for (const value of ['journal', 1]) assert.throws(() => composed.createSwitchOnEvidencePorts({ journal: value }), TypeError);
  assert.equal(built.length, 0);
  const first = journal();
  assert.equal(composed.createSwitchOnEvidencePorts({ journal: first }).journal, first);
});
