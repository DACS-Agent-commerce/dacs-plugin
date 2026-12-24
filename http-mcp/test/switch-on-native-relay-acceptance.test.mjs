// SDK purchases on, over the pinned client: what the switch-on composition gives the client's two purchase factories
// (one synchronous KILL stop, the installed paid-write fee ceiling and the fee-capable public chain reader), the
// pre-database start checks, and the per-operation wallet bridge selector. Each session's protocol and bridges get the
// process journal and the session's keyless source. Nothing here admits a purchase, signs or sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import * as installedClient from '@kynesyslabs/dacs-client';
import { OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import * as installedNodeWallet from '@kynesyslabs/dacs-client/node-wallet';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { loadConfig } = await import('../src/config.mjs');
const { createApp } = await import('../src/app.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { createStopFileCheckSync } = await import('../src/stop-file.mjs');
const { composeSdkPurchasesOn, createBridgeSelector, prepareSwitchOnOwner } = await import('../src/sdk/switch-on.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { SELLER_ENDPOINT, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { NODE_ORIGIN, prepareArgs, prepareRefused, routedFetch, seedHandoffPurchase, switchOnHarness, switchedOn, tp1Node } = await import('./helpers/switch-on-world.mjs');

const silentLogger = () => createLogger({ level: 'error', sink: () => {} });

function scratchDir(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// The eight inputs a buyer session's protocol is built with, and the composition's one payment close.
const PROTOCOL_MEMBERS = ['closePayment', 'demDeliveryContext', 'nativeAgreementPayment', 'nativeDemDelivery', 'nativePaymentEvidence', 'nativeSellerCommitment', 'sellerTransport', 'signedLane', 'walletAgreement'];
// The lane reader among them answers about a payment and throws for any other kind.
function assertLaneReader({ signedLane }, operationId) {
  assert.equal(signedLane({ operationId, kind: 'native' }), 'unsigned');
  assert.throws(() => signedLane({ operationId, kind: 'pay' }), { name: 'TypeError', message: 'signed_lane_kind_unknown' });
}

/** A switch-on configuration over NODE_ORIGIN with its own data directory. */
function directConfig(t) {
  const env = { DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: scratchDir(t, 'switch-on-pinned-') };
  return switchedOn({ chain: { rpcUrl: NODE_ORIGIN, network: 'demos-testnet', timeoutMs: 1000 } })(loadConfig(env));
}

/** The installed client namespace with its two purchase factories wrapped: `calls` lists each construction's options and result. */
function factorySpies(overrides = {}) {
  const calls = { service: [], protocol: [] };
  const spy = (name, list) => (options) => {
    const built = installedClient[name](options);
    list.push({ options, built });
    return built;
  };
  const namespace = { ...installedClient, createPurchaseService: spy('createPurchaseService', calls.service), createProtocolPurchases: spy('createProtocolPurchases', calls.protocol), ...overrides };
  return { calls, namespace };
}

/** The installed node-wallet namespace with its keyless source constructor recorded: `sources` lists each source built. */
function sourceRecorder() {
  const sources = [];
  return { sources, namespace: { ...installedNodeWallet, async createKeylessPurchaseSource(options) {
    const built = await installedNodeWallet.createKeylessPurchaseSource(options);
    sources.push(built.sourceCapability);
    return built;
  } } };
}

/** A wallet bridge subpath namespace whose factory is a spy that builds nothing; `calls` lists each call's options. */
function bridgeSpy() {
  const calls = [];
  return { calls, namespace: { createPurchaseWalletBridge: (options) => { calls.push(options); return Object.freeze({}); } } };
}

// A new session binds once, and each prepare rechecks the purchase authority. No request may reach a seller or a payment RPC.
function assertOnlyBindingReads({ h, origins, node, originsBefore, readsBefore }, expectedReads, what) {
  const directory = new URL(h.directory.url).origin;
  assert.deepEqual(origins.slice(originsBefore).filter(origin => origin !== NODE_ORIGIN && origin !== directory), [], `${what}: no seller or other origin was contacted`);
  assert.deepEqual(node.reads.slice(readsBefore), Array(expectedReads).fill('getBlockByNumber'), `${what}: only authority block reads`);
}

/** A purchase operation as the client's store returns it: the four binding fields the selector reads, all strings. */
const operation = (id, { accountId = 'acct_a', wallet = `0x${'a'.repeat(64)}`, jobId = `job-${id}` } = {}) =>
  ({ id, accountId, status: 'awaiting_approval', terms: { buyer: { accountId, wallet }, protocol: { jobId } } });

/**
 * Asserts that `createApp({ config, ...options })` rejects with `code` before the database opens (no file at the configured
 * database path) and that it released the node connection prepared for `config`: after `repair()` restores a startable
 * setup on the same configuration object, a second createApp given the same handle opens its own connection.
 */
async function assertRefusedBeforeDatabase(t, { config, options = {}, code, repair = () => ({}) }) {
  const [prepared, own] = [tp1Node(), tp1Node()];
  const handle = prepareSwitchOnOwner({ config, fetchImpl: routedFetch(prepared) });
  await assert.rejects(createApp({ config, logger: silentLogger(), fetchImpl: routedFetch(own), preparedOwner: handle, ...options }),
    (error) => error.code === code, code);
  assert.equal(existsSync(config.databasePath), false, `${code}: no database file`);
  const restored = repair();
  const app = await createApp({ config, logger: silentLogger(), fetchImpl: routedFetch(own), preparedOwner: handle, ...restored });
  t.after(() => app.close());
  assert.deepEqual(prepared.reads, [], `${code}: the refused createApp released the prepared connection, so it was never read`);
  assert.ok(own.reads.length > 0, `${code}: the next createApp opened its own connection`);
}

test('the pinned purchase factories take the same synchronous stop source and the single paid write ceiling', async (t) => {
  // Refusals of the pre-database start checks, each before the database opens and with the prepared connection released.
  {
    const config = directConfig(t);
    const chain = config.chain;
    config.chain = { ...chain, network: 'demos-devnet' };
    await assertRefusedBeforeDatabase(t, { config, code: 'invalid_configuration', repair: () => { config.chain = chain; return {}; } });
  }
  for (const PAID_WRITE_FEE_CEILING_OS of [undefined, '0', '-1', '18 DEM', 18000000000]) {
    const config = directConfig(t);
    const { namespace, calls } = factorySpies({ PAID_WRITE_FEE_CEILING_OS });
    await assertRefusedBeforeDatabase(t, { config, options: { purchaseClientNamespace: namespace }, code: 'fee_ceiling_required' });
    assert.deepEqual([calls.service.length, calls.protocol.length], [0, 0], String(PAID_WRITE_FEE_CEILING_OS));
  }
  {
    const config = directConfig(t);
    config.chain = null;
    await assert.rejects(createApp({ config, logger: silentLogger() }), (error) => error.code === 'fee_ceiling_required', 'no chain, so no fee reader');
    assert.equal(existsSync(config.databasePath), false);
  }
  // A chain reader without a fee read is refused before any purchase factory is offered.
  {
    const { namespace, calls } = factorySpies();
    const preflight = Object.freeze({ feeCeilingOs: installedClient.PAID_WRITE_FEE_CEILING_OS, createPurchaseWalletBridge: () => ({}) });
    await assert.rejects(composeSdkPurchasesOn({ config: directConfig(t), chain: { getIdentities: async () => ({}) }, preflight, purchaseClientNamespace: namespace }),
      (error) => error.code === 'fee_ceiling_required');
    assert.deepEqual([calls.service.length, calls.protocol.length], [0, 0]);
  }

  // A buyer session gets one protocol and one service, given the same stop, the installed ceiling and the public reader.
  const { namespace, calls } = factorySpies();
  const recorded = sourceRecorder();
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: namespace }, nodeWalletNamespace: recorded.namespace });
  const { h } = world;
  assert.equal(h.app.services.switchOn.startupResult.ok, true);
  assert.deepEqual([calls.service.length, calls.protocol.length], [0, 0], 'nothing is built before a purchase action');
  const buyer = await world.linkBuyer();
  // openSession checks that the terms declare every native input and that no seller and no wallet was asked.
  const { prepared } = await world.openSession(buyer);
  assert.equal(h.app.services.ops.get(buyer.accountId, prepared.id).status, 'agreement_pending', 'the purchase was created');
  assert.equal(prepared.terms.protocol.sellerAgent, SELLER_ENDPOINT, 'the seller address comes from the verified Listing');
  const pairs = (passiveOnly) => [calls.service, calls.protocol].map((list) => list.filter(({ options }) => (options.passiveOnly === true) === passiveOnly).length);
  assert.deepEqual(pairs(false), [1, 1], 'one buyer-session pair');
  assert.deepEqual(pairs(true), [1, 1], "registering the verified seller needs the process's one passive reader");
  const [{ options: service }] = calls.service;
  const [{ options: protocol, built: protocolObject }] = calls.protocol;
  assert.equal(typeof service.stopped, 'function');
  assert.equal(service.stopped, protocol.stopped, 'one stop callback reaches both factories');
  assert.equal(typeof service.stopped(), 'boolean', 'the stop answers synchronously');
  for (const options of [service, protocol]) {
    assert.equal(options.feeCeilingOs, installedClient.PAID_WRITE_FEE_CEILING_OS);
    assert.equal(options.feeCeilingOs, '18000000000');
    assert.deepEqual(Object.keys(options).filter((key) => /fee|ceiling/i.test(key)), options === protocol ? ['feeCeilingOs', 'receiptFeeCeilings'] : ['feeCeilingOs'], 'no other fee input');
    assert.equal(options.chain, service.chain, "the session's one chain reader");
    assert.notEqual(options.chain, h.app.services.chain, "not the process's shared reader");
    for (const name of ['network', 'rpcOrigin', 'pinnedIdentity']) assert.equal(options.chain[name], h.app.services.chain[name], name);
    assert.equal(typeof options.chain.getTransactionFees, 'function');
  }
  assert.deepEqual(protocol.receiptFeeCeilings, { payFeeCeilingOs: service.feeCeilingOs, anchorFeeCeilingOs: service.feeCeilingOs }, 'both receipt ceilings are the paid write ceiling');
  assert.equal(service.protocol, protocolObject, 'the service is built over the session protocol');
  assert.equal(service.admission, protocol.admission);
  const chain = h.app.services.chain;
  assert.equal(typeof chain.getTransactionFees, 'function');
  assert.equal(chain.pinnedIdentity, TP1_APPROVED_IDENTITY_RECORD.chainIdentity, 'the public reader is pinned to the approved record, not the environment');
  assert.equal(chain.network, h.config.chain.network);
  assert.equal(chain.network, TP1_APPROVED_IDENTITY_RECORD.network);
  assert.equal(chain.rpcOrigin, new URL(NODE_ORIGIN).origin);
  assert.deepEqual(Object.keys(protocol.dacsProtocol).sort(), PROTOCOL_MEMBERS);
  assertLaneReader(protocol.dacsProtocol, prepared.id);
  const { walletAgreement } = protocol.dacsProtocol;
  assert.equal(Object.hasOwn(walletAgreement, 'sellerEndpoint'), false, 'no seller address is passed');
  assert.equal(walletAgreement.journal, h.app.services.clientJournal, 'the process journal');
  assert.equal(recorded.sources.length, 1);
  assert.equal(walletAgreement.sourceCapability, recorded.sources[0], 'the session source');
});

test('the configured chain timeout reaches the public reader that the purchase factories read the network fee from', async (t) => {
  // DACS_CHAIN_TIMEOUT_MS=500 is the shortest the configuration accepts; the SDK reader's own default is 10 s.
  const { h, node } = await switchOnHarness(t, { env: { DACS_CHAIN_TIMEOUT_MS: '500' } });
  assert.equal(h.config.chain.timeoutMs, 500);
  node.mode = 'silent';
  node.reset();
  const started = Date.now();
  const outcome = await Promise.race([
    h.app.services.chain.getTransactionFees().then(() => 'answered', (error) => error),
    new Promise((resolve) => { setTimeout(resolve, 5000, 'still waiting').unref(); }),
  ]);
  const elapsed = Date.now() - started;
  assert.notEqual(outcome, 'answered');
  assert.notEqual(outcome, 'still waiting', 'a node that never answers fails the fee read at the configured timeout, not at the SDK default');
  assert.ok(outcome instanceof Error, 'the fee read rejects');
  assert.ok(elapsed < 4000, `the fee read gave up after ${elapsed} ms`);
  await node.requested;
  assert.ok(node.reads.length > 0, 'the fee read reached the node double');
});

test('the pinned factories reject an async stop seam and keep the KILL source synchronous', async (t) => {
  const { namespace, calls } = factorySpies();
  const { h } = await switchOnHarness(t, { appOptions: { purchaseClientNamespace: namespace } });
  const user = await linkedUser(h);
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, user, 'stop-1')), prepareRefused);
  const stopped = calls.service[0].options.stopped;
  assert.equal(calls.protocol[0].options.stopped, stopped);
  // The KILL file makes the same callback answer true, synchronously; removing it answers false again.
  const kill = join(h.dataDir, 'KILL');
  assert.equal(stopped(), false);
  writeFileSync(kill, '');
  assert.equal(stopped(), true);
  rmSync(kill);
  assert.equal(stopped(), false);
  const notADirectory = join(scratchDir(t, 'stop-file-'), 'file');
  writeFileSync(notADirectory, '');
  const badDirectory = createStopFileCheckSync({ dataDir: notADirectory, logger: silentLogger() });
  assert.equal(badDirectory(), true, 'a data directory that is not a directory is stopped');
  const killDir = scratchDir(t, 'stop-kill-');
  writeFileSync(join(killDir, 'KILL'), '');
  assert.equal(createStopFileCheckSync({ dataDir: killDir, logger: silentLogger() })(), true);

  // An async stop is refused at construction, before any store, chain, signer, wallet or seller is touched.
  const touched = [];
  const watched = (label) => new Proxy({}, { get: (_target, name) => { touched.push(`${label}.${String(name)}`); return () => { touched.push(`${label}()`); }; } });
  for (const factory of [installedClient.createPurchaseService, installedClient.createProtocolPurchases]) {
    assert.throws(() => factory({ admission: { binding: {}, currentLocal: () => ({}) }, db: watched('db'), ops: watched('ops'), store: watched('store'), chain: { getTransactionFees: () => touched.push('fee') },
      accounts: watched('accounts'), dacsProtocol: { walletAgreement: { bridgeFor: () => touched.push('bridge'), journal: null, sourceCapability: null } },
      stopped: async () => false, feeCeilingOs: installedClient.PAID_WRITE_FEE_CEILING_OS }), (error) => error instanceof TypeError && error.message === 'stop_seam_invalid', factory.name);
  }
  assert.deepEqual(touched, []);
});

test('preparing an Agreement purchase refuses an unverified Listing before any wallet bridge is built', async (t) => {
  const { namespace, calls } = factorySpies();
  const bridge = bridgeSpy();
  const origins = [];
  const { h, node } = await switchOnHarness(t, { origins, appOptions: { purchaseClientNamespace: namespace, walletBridgeNamespace: bridge.namespace } });
  const user = await linkedUser(h);
  const [originsBefore, readsBefore] = [origins.length, node.reads.length];
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, user, 'held-1')), prepareRefused);
  assertOnlyBindingReads({ h, origins, node, originsBefore, readsBefore }, 7, 'the refused prepare');
  const [{ options, built: protocol }] = calls.protocol;
  const { walletAgreement } = options.dacsProtocol;
  assert.equal(walletAgreement.journal, h.app.services.clientJournal);
  assert.equal(walletAgreement.sourceCapability.journal, walletAgreement.journal);
  // The session protocol supports the offline Agreement mode, so the Listing check is what refuses.
  assert.equal(protocol.supportsMode(OFFLINE_AGREEMENT_MODE), true);
  assert.deepEqual(Object.keys(options.dacsProtocol).sort(), PROTOCOL_MEMBERS);
  assert.throws(() => options.dacsProtocol.signedLane({ operationId: 'pur_none', kind: 'native' }), { code: 'not_found' });
  assert.throws(() => options.dacsProtocol.signedLane({ operationId: 'pur_none', kind: 'pay' }), { name: 'TypeError', message: 'signed_lane_kind_unknown' });
  assert.deepEqual(bridge.calls, [], 'no wallet bridge was built');
});

test('two purchases select separate bridges through one buyer-session protocol and journal', async (t) => {
  // (a) The installed protocol: one protocol and one service per proven buyer session, a separate pair for another session.
  const { namespace, calls } = factorySpies();
  const bridge = bridgeSpy();
  const origins = [];
  const { h, node } = await switchOnHarness(t, { origins, appOptions: { purchaseClientNamespace: namespace, walletBridgeNamespace: bridge.namespace } });
  const [first, second] = [await linkedUser(h), await linkedUser(h)];
  const [originsBefore, readsBefore] = [origins.length, node.reads.length];
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, first, 'a')), prepareRefused);
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, first, 'b')), prepareRefused);
  assert.deepEqual([calls.service.length, calls.protocol.length], [1, 1], 'purchases A and B share the session pair');
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, second, 'c')), prepareRefused);
  assert.deepEqual([calls.service.length, calls.protocol.length], [2, 2]);
  assert.notEqual(calls.protocol[1].built, calls.protocol[0].built);
  assert.notEqual(calls.service[1].built, calls.service[0].built);
  assert.equal(calls.service[0].options.protocol, calls.protocol[0].built);
  assert.equal(calls.service[1].options.protocol, calls.protocol[1].built);
  assert.deepEqual(bridge.calls, []);
  // Building each session takes five reads; each purchase and its Listing check read once each.
  assertOnlyBindingReads({ h, origins, node, originsBefore, readsBefore }, 16, 'the refused purchases');

  // (b) The selector over an injected test context and a spy receiver standing in for the walletAgreement configuration.
  const journal = laneJournal();
  const source = Object.freeze({ fixture: 'plain source stand-in' });
  const requestWallets = [];
  const selected = selectionWorld({ journal, source, requestWallets });
  const receiver = { bridgeFor: selected.bridgeFor, journal, sourceCapability: source };
  const [opA, opB] = [operation('op_a'), operation('op_b', { wallet: `0x${'b'.repeat(64)}` })];
  const bridgeA = receiver.bridgeFor(opA);
  const bridgeB = receiver.bridgeFor(opB);
  assert.notEqual(bridgeA, bridgeB);
  assert.equal(receiver.bridgeFor(opA), bridgeA, 'the repeat of A returns bridge A');
  assert.deepEqual(selected.factoryCalls.map(({ configuration }) => configuration.requestWallet.operationId), ['op_a', 'op_b'], 'one bridge per operation');
  assert.notEqual(selected.factoryCalls[0].configuration.requestWallet, selected.factoryCalls[1].configuration.requestWallet);
  for (const { configuration } of selected.factoryCalls) {
    assert.equal(configuration.journal, receiver.journal);
    assert.equal(configuration.sourceCapability, receiver.sourceCapability);
    assert.equal(configuration.rpcUrl, 'https://node.example/');
    assert.equal(configuration.network, 'demos-testnet');
  }
  // The lane fence: A's anchor holds the shared journal's wallet lock; B's anchor on the same lane waits for it.
  let releaseA;
  const aHolds = new Promise((resolve) => { releaseA = resolve; });
  const order = [];
  const anchoredA = bridgeA.anchor({ lane: 'buyer-lane', work: async () => { order.push('a:start'); await aHolds; order.push('a:end'); } });
  const anchoredB = bridgeB.anchor({ lane: 'buyer-lane', work: async () => { order.push('b:start'); } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['a:start'], 'B has not entered while A holds the lane');
  releaseA();
  await Promise.all([anchoredA, anchoredB]);
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start']);
  assert.equal(journal.locks, 2);
});

test('a purchase read back from the store gets the same bridge as the live one and a changed binding is refused', () => {
  const journal = laneJournal();
  const selected = selectionWorld({ journal, source: Object.freeze({}), requestWallets: [] });
  const store = new Map();
  const live = operation('op_a');
  store.set(live.id, structuredClone(live));
  const bridgeA = selected.bridgeFor(live);
  const readBack = structuredClone(store.get('op_a'));
  assert.notEqual(readBack, live);
  assert.equal(selected.bridgeFor(readBack), bridgeA, 'equal binding fields, a fresh object: the same bridge');
  assert.equal(selected.factoryCalls.length, 1);
  for (const changed of [{ accountId: 'acct_b' }, { wallet: `0x${'c'.repeat(64)}` }, { jobId: 'job-other' }]) {
    assert.throws(() => selected.bridgeFor(operation('op_a', changed)), (error) => error.code === 'wallet_operation_binding_changed', JSON.stringify(changed));
  }
  assert.equal(selected.bridgeFor(live), bridgeA, 'the cached bridge is kept');
  assert.equal(selected.factoryCalls.length, 1, 'no new bridge for a changed binding');
  const invalid = [
    { ...live, id: undefined }, { ...live, id: 7 }, { ...live, accountId: undefined }, { ...live, accountId: null },
    { ...live, terms: { ...live.terms, buyer: {} } }, { ...live, terms: { ...live.terms, buyer: { wallet: 1 } } },
    { ...live, terms: { ...live.terms, protocol: {} } }, { ...live, terms: { ...live.terms, protocol: { jobId: null } } }, { ...live, terms: undefined }, null,
  ];
  for (const bad of invalid) {
    assert.throws(() => selected.bridgeFor(bad), (error) => error.code === 'wallet_operation_binding_invalid', JSON.stringify(bad));
  }
  assert.equal(selected.factoryCalls.length, 1);
});

test('a selector with no admitted wallet context calls neither the request-wallet factory nor the bridge factory', () => {
  const calls = { requestWalletFor: 0, createPurchaseWalletBridge: 0, contextOf: 0 };
  const bridgeFor = createBridgeSelector({
    createPurchaseWalletBridge: () => { calls.createPurchaseWalletBridge += 1; return Object.freeze({}); },
    contextOf: () => { calls.contextOf += 1; return null; },
    requestWalletFor: () => { calls.requestWalletFor += 1; return () => ({}); },
    rpcUrl: 'https://node.example/', network: 'demos-testnet',
  });
  for (const id of ['op_a', 'op_a', 'op_b']) {
    assert.throws(() => bridgeFor(operation(id)), (error) => error.code === 'wallet_context_unavailable' && error.name === 'OperationError');
  }
  assert.throws(() => bridgeFor({ ...operation('op_c'), accountId: null }), (error) => error.code === 'wallet_operation_binding_invalid');
  assert.deepEqual(calls, { requestWalletFor: 0, createPurchaseWalletBridge: 0, contextOf: 3 }, 'the context is asked once per unbuilt operation; nothing else is called');
});

test('one buyer session builds one protocol and one purchase service that share the stop source, the fee ceiling and the fee reader, and its bridge selector builds one bridge for an operation', async (t) => {
  const { namespace, calls } = factorySpies();
  const bridge = bridgeSpy();
  const recorded = sourceRecorder();
  const origins = [];
  const { h, node } = await switchOnHarness(t, { origins, appOptions: { purchaseClientNamespace: namespace, walletBridgeNamespace: bridge.namespace,
    nodeWalletNamespace: recorded.namespace } });
  const [a, b] = [await linkedUser(h), await linkedUser(h)];
  const [originsBefore, readsBefore] = [origins.length, node.reads.length];
  for (const key of ['session-one', 'session-two']) await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, a, key)), prepareRefused);
  assert.deepEqual([calls.service.length, calls.protocol.length], [1, 1], 'two actions of one session build one pair');
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, b, 'session-three')), prepareRefused);
  assert.deepEqual([calls.service.length, calls.protocol.length], [2, 2], 'another linked wallet builds its own pair');
  const [{ options: service }] = calls.service;
  const [{ options: protocol, built: protocolObject }] = calls.protocol;
  assert.equal(service.stopped, protocol.stopped, 'one stop source');
  for (const options of [service, protocol]) {
    assert.equal(options.feeCeilingOs, installedClient.PAID_WRITE_FEE_CEILING_OS);
    assert.equal(options.chain, service.chain, "the session's one chain reader");
    assert.notEqual(options.chain, h.app.services.chain, "not the process's shared reader");
    for (const name of ['network', 'rpcOrigin', 'pinnedIdentity']) assert.equal(options.chain[name], h.app.services.chain[name], name);
  }
  assert.equal(typeof service.chain.getTransactionFees, 'function');
  assert.equal(service.protocol, protocolObject, 'the service runs over the session protocol');
  assert.notEqual(calls.service[1].options.chain, service.chain, 'another session has its own reader');

  // A purchase read back from the store gets one bridge over the session's journal and source, and the same one again.
  const accountId = h.app.services.accounts.walletOwner(a.wallet.address);
  const stored = seedHandoffPurchase(h, { accountId, wallet: a.wallet.address, key: 'stored', jobId: 'job-stored' });
  const read = () => h.app.services.ops.get(accountId, stored.id);
  const built = protocol.dacsProtocol.walletAgreement.bridgeFor(read());
  assert.equal(protocol.dacsProtocol.walletAgreement.bridgeFor(read()), built, 'the repeat answers the same bridge');
  assert.equal(bridge.calls.length, 1, 'one wallet bridge was built');
  const configuration = bridge.calls[0].walletFactory();
  assert.equal(configuration.journal, h.app.services.clientJournal);
  assert.equal(configuration.sourceCapability, recorded.sources[0]);
  assert.equal(typeof configuration.requestWallet, 'function');
  assert.equal(h.app.db.prepare('SELECT COUNT(*) AS n FROM agreement_create_deliveries').get().n, 0, 'no wallet request reached the CREATE delivery');
  assertOnlyBindingReads({ h, origins, node, originsBefore, readsBefore }, 16, 'the buyer session');
});

/** An atomic buyer-wallet journal double whose withWalletLock runs each lane's work one at a time; `locks` counts lock takes. */
function laneJournal() {
  const tails = new Map();
  const journal = {
    locks: 0,
    get: async () => undefined,
    put: async () => {},
    entries: async () => [],
    withWalletLock(lane, work) {
      journal.locks += 1;
      const run = (tails.get(lane) ?? Promise.resolve()).then(() => work());
      tails.set(lane, run.catch(() => {}));
      return run;
    },
  };
  return journal;
}

/**
 * The selector over a spy bridge factory and an injected context answering `journal` and `source`. The spy calls the
 * configuration callback once, as the client's factory does, and returns a bridge whose `anchor({ lane, work })` runs
 * `work` under the configuration journal's wallet lock.
 */
function selectionWorld({ journal, source, requestWallets }) {
  const factoryCalls = [];
  const createPurchaseWalletBridge = ({ walletFactory }) => {
    const configuration = walletFactory();
    factoryCalls.push({ configuration });
    return Object.freeze({ anchor: ({ lane, work }) => configuration.journal.withWalletLock(lane, work), resume: async () => ({}), verifyReceipt: async () => 'indeterminate' });
  };
  const requestWalletFor = (operationId) => {
    const requestWallet = () => ({ request: async () => { throw new Error('no wallet request is sent'); } });
    requestWallet.operationId = operationId;
    requestWallets.push(requestWallet);
    return requestWallet;
  };
  const bridgeFor = createBridgeSelector({ createPurchaseWalletBridge, contextOf: () => ({ journal, sourceCapability: source }), requestWalletFor,
    rpcUrl: 'https://node.example/', network: 'demos-testnet' });
  return { bridgeFor, factoryCalls };
}

const CHILD_HOOK = (mode) => `import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@kynesyslabs/dacs-client/purchase/wallet-bridge') {
    if (${JSON.stringify(mode)} === 'absent') throw Object.assign(new Error("Package subpath './purchase/wallet-bridge' is not defined by \\"exports\\""), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
    if (${JSON.stringify(mode)} === 'broken') throw Object.assign(new Error('the wallet bridge subpath failed to load'), { code: 'ERR_TEST_BRIDGE_BROKEN' });
  }
  return next(specifier, context);
} });
`;

/**
 * Runs, in a child process with the test-only resolve hook `mode`, a direct createApp with the switch on over a prepared
 * node connection, then a second createApp on the same configuration and handle with a function bridge namespace.
 * Resolves the child's JSON report: the first refusal, whether a database file existed, sockets opened, and the reads
 * of the prepared and own connections.
 */
function runChildApp(t, mode) {
  const dir = scratchDir(t, 'bridge-child-');
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  writeFileSync(join(dir, 'hook.mjs'), CHILD_HOOK(mode));
  const src = (path) => pathToFileURL(join(import.meta.dirname, '..', path)).href;
  writeFileSync(join(dir, 'child.mjs'), `
import net from 'node:net';
import { existsSync } from 'node:fs';
let sockets = 0;
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) { sockets += 1; return listen.apply(this, args); };
const { loadConfig } = await import(${JSON.stringify(src('src/config.mjs'))});
const { createApp } = await import(${JSON.stringify(src('src/app.mjs'))});
const { prepareSwitchOnOwner } = await import(${JSON.stringify(src('src/sdk/switch-on.mjs'))});
const { createLogger } = await import(${JSON.stringify(src('src/util/log.mjs'))});
const env = { DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: ${JSON.stringify(dataDir)} };
const config = { ...loadConfig(env), sdkPurchases: 'on', chain: { rpcUrl: 'https://node.chain.invalid', network: 'demos-testnet', timeoutMs: 1000 }, tp1TransportAuthority: 'tp1-node' };
const reads = { prepared: 0, own: 0 };
const counting = (name) => async () => { reads[name] += 1; throw new Error('the node is unreachable in this test'); };
const logger = createLogger({ level: 'error', sink: () => {} });
const preparedOwner = prepareSwitchOnOwner({ config, fetchImpl: counting('prepared') });
const report = { sockets: 0 };
try {
  await createApp({ config, logger, fetchImpl: counting('own'), preparedOwner });
  report.refusal = null;
} catch (error) {
  report.refusal = { code: error.code ?? null, name: error.constructor?.name, message: error.message };
}
report.databaseFile = existsSync(config.databasePath);
const second = await createApp({ config, logger, fetchImpl: counting('own'), preparedOwner, walletBridgeNamespace: { createPurchaseWalletBridge: () => ({}) } });
await second.close();
report.sockets = sockets;
report.reads = reads;
console.log(JSON.stringify(report));
`);
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(join(dir, 'hook.mjs')).href, join(dir, 'child.mjs')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

test('a missing wallet bridge subpath or export refuses at start and other import failures keep their cause', async (t) => {
  // A package without the subpath: refused at start, before the database file, a socket or the node connection is used.
  const absent = runChildApp(t, 'absent');
  assert.equal(absent.refusal?.code, 'wallet_bridge_unavailable');
  assert.equal(absent.refusal.name, 'ConfigError');
  assert.equal(absent.refusal.message, 'wallet_bridge_unavailable: the installed client has no wallet bridge subpath with createPurchaseWalletBridge');
  assert.equal(absent.databaseFile, false);
  assert.equal(absent.sockets, 0);
  assert.equal(absent.reads.prepared, 0, 'the prepared connection was released unread');
  assert.ok(absent.reads.own > 0, 'the next createApp on the same handle opened its own connection');
  // Any other import failure is not mapped: its own error comes through, at the same point.
  const broken = runChildApp(t, 'broken');
  assert.equal(broken.refusal?.code, 'ERR_TEST_BRIDGE_BROKEN');
  assert.equal(broken.refusal.message, 'the wallet bridge subpath failed to load');
  assert.equal(broken.databaseFile, false);
  assert.equal(broken.sockets, 0);
  assert.equal(broken.reads.prepared, 0);
  // A namespace whose bridge factory is not a function is refused the same way.
  for (const walletBridgeNamespace of [{}, { createPurchaseWalletBridge: 'not a function' }]) {
    const config = directConfig(t);
    await assertRefusedBeforeDatabase(t, { config, options: { walletBridgeNamespace }, code: 'wallet_bridge_unavailable', repair: () => ({ walletBridgeNamespace: bridgeSpy().namespace }) });
  }
  // With the installed subpath the app starts, and the first session's selector builds a real bridge over its journal and source.
  const { namespace, calls } = factorySpies();
  const { h, node } = await switchOnHarness(t, { appOptions: { purchaseClientNamespace: namespace } });
  assert.equal(h.app.services.switchOn.startupResult.ok, true);
  const user = await linkedUser(h);
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, user, 'installed-bridge')), prepareRefused);
  const { walletAgreement } = calls.protocol[0].options.dacsProtocol;
  assert.equal(walletAgreement.journal, h.app.services.clientJournal);
  assert.equal(installedNodeWallet.isDevnetAgreementTransport(walletAgreement.sourceCapability), true);
  const accountId = h.app.services.accounts.walletOwner(user.wallet.address);
  const stored = seedHandoffPurchase(h, { accountId, wallet: user.wallet.address, key: 'stored', jobId: 'job-stored' });
  const reads = node.reads.length;
  const built = walletAgreement.bridgeFor(h.app.services.ops.get(accountId, stored.id));
  assert.deepEqual(Object.keys(built).sort(), ['anchor', 'keepsFeeLimit', 'resume', 'verifyReceipt'], 'the installed bridge');
  assert.equal(node.reads.length, reads, 'building the bridge read nothing');
  assert.equal(h.app.db.prepare('SELECT COUNT(*) AS n FROM agreement_create_deliveries').get().n, 0, 'no wallet request was sent');
});
