// The admitted buyer session's wallet parts: the one process journal and a keyless source capability per session, how
// they reach the session protocol and its wallet bridges, how a session's source is shared, refused, swept and closed,
// and what the parts are worth to the client's offline Agreement mode. These cases open sessions, so the purchase hold
// is lifted in this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';

// Observe close in place. The router and signed admission must see the exact registered transport.
const relayClosers = globalThis.sessionRelayClosers = new WeakMap();
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/wallet/keyless-signed-relay.mjs')) return loaded;
    const source = String(loaded.source);
    const close = 'async close() { await inner.close(); }';
    assert.equal(source.split(close).length, 2, 'one registered relay close method');
    return { ...loaded, source: source.replace(close, `async close() {
      const observe = globalThis.sessionRelayClosers.get(nativeTransport);
      if (observe) return observe(() => inner.close());
      await inner.close();
    }`) };
  },
});
await import('./helpers/lift-purchase-hold.mjs');

const installedClient = await import('@kynesyslabs/dacs-client');
const { OFFLINE_AGREEMENT_MODE, OperationError, PAID_WRITE_FEE_CEILING_OS } = installedClient;
const installedNodeWallet = await import('@kynesyslabs/dacs-client/node-wallet');
const { isDevnetAgreementTransport } = installedNodeWallet;
const installedBridge = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
const installedRecorder = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { contentHash, signedBytes } = await import('@kynesyslabs/dacs');
const { isPublicEndpoint } = await import('@kynesyslabs/dacs/wire');
const { createApp } = await import('../src/app.mjs');
const { PURCHASE_LIMITS, loadConfig } = await import('../src/config.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { readActivationSeams } = await import('../src/sdk/activation-seams.mjs');
const { composeSdkPurchasesOn, preflightSwitchOn, prepareSwitchOnOwner } = await import('../src/sdk/switch-on.mjs');
const { createSessionWalletParts } = await import('../src/sdk/session-wallet-parts.mjs');
const { createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { NODE_ORIGIN, TRANSPORT_AUTHORITY, postJson, prepareRefused, purchaseArgs, recoveryRow, routedFetch, saveRow, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { LISTING, SELLER, SELLER_ENDPOINT, admittedSessionWorld, fixtureVerifier, sessionProtocolClient, verifiedListing } = await import('./helpers/admitted-session.mjs');

const quiet = createLogger({ level: 'error', sink: () => {} });
// Room for the open purchases a case saves next to the one that opens its session.
const ROOM = { purchaseLimits: { ...PURCHASE_LIMITS, maxUnpaidPerAccount: 4, maxUnpaidPerWallet: 4 } };
// The inputs of the session protocol other than its wallet Agreement.
const NATIVE_INPUTS = ['demDeliveryContext', 'nativeAgreementPayment', 'nativeDemDelivery', 'nativePaymentEvidence', 'nativeSellerCommitment', 'sellerTransport'];
const operationOf = (world, buyer, seeded) => world.h.app.services.ops.get(buyer.accountId, seeded.operationId);
const totalReads = (world) => world.node.reads.length;
const purchaseRows = (world) => world.h.app.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE kind = 'purchase'").get().n;
const SOURCE_MEMBERS = ['binding', 'cancelNativeTransfer', 'chainReader', 'close', 'isWalletIdle', 'journal', 'nativeNonceConsumer', 'nativeTransferCancelled',
  'nativeTransferClaimed', 'nativeTransferRefused', 'observeBinding', 'pins', 'readRpc', 'transportBinding'];

function gate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

// A closed source answers transport_closed; an open one never does.
const sourceClosed = (source) => source.observeBinding().then(() => false, (error) => error?.code === 'transport_closed');

/** Whether `source` closes within a second. A dropped session closes its evidence source before this one. */
async function sourceCloses(source) {
  for (const end = Date.now() + 1000; Date.now() < end; await new Promise((resolve) => setImmediate(resolve))) if (await sourceClosed(source)) return true;
  return false;
}

/** Removes `buyer`'s wallet link and puts the same row back. */
function walletLink(world, buyer) {
  const { db } = world.h.app;
  const row = db.prepare('SELECT * FROM wallets WHERE address = ?').get(buyer.wallet);
  return {
    unlink: () => db.prepare('DELETE FROM wallets WHERE address = ?').run(buyer.wallet),
    relink: () => db.prepare('INSERT INTO wallets (address, account_id, scheme, linked_at, link_challenge_id) VALUES (?, ?, ?, ?, ?)')
      .run(row.address, row.account_id, row.scheme, row.linked_at, row.link_challenge_id),
  };
}

/** A durable journal of its own, closed and removed after the test. */
function scratchJournal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'session-parts-journal-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  return journal;
}

/** A bridge namespace over the installed factory that lists each bridge's configuration and request-wallet calls. */
function countingBridges() {
  const built = [];
  return { built, walletBridgeNamespace: { createPurchaseWalletBridge({ walletFactory }) {
    const entry = { configuration: null, requestWallets: 0 };
    built.push(entry);
    return installedBridge.createPurchaseWalletBridge({ walletFactory() {
      entry.configuration = walletFactory();
      return { ...entry.configuration, requestWallet(options) { entry.requestWallets += 1; return entry.configuration.requestWallet(options); } };
    } });
  } } };
}

/**
 * A switch-on composition the test builds itself over the world's database and stores, with no recovery gate and no
 * journal bound. `protocols` lists the options of each session protocol it builds.
 */
async function directDescriptor(t, world, { config = world.h.config, preparedOwner = null, fetchImpl = routedFetch(world.node, world.origins), walletBridgeNamespace, chain = world.h.app.services.chain } = {}) {
  const protocols = [];
  const purchaseClientNamespace = { ...installedClient, createProtocolPurchases(options) {
    if (options.passiveOnly !== true) protocols.push(options);
    return installedClient.createProtocolPurchases(options);
  } };
  const { db, services: { accounts, ops, coordinates, challenges, directory } } = world.h.app;
  const composed = await composeSdkPurchasesOn({ config, db, accounts, ops, coordinates, challenges, directory, chain, fetchImpl, now: () => Date.now(), logger: quiet,
    stopped: () => false, preflight: await preflightSwitchOn({ config, walletBridgeNamespace }), preparedOwner, nodeWalletNamespace: world.nodeWalletNamespace,
    purchaseClientNamespace });
  t.after(() => composed.close());
  return { composed, protocols };
}

/** The isolated protocol: the installed factory called again with the session's options and these Listing inputs; null leaves one out. */
function isolatedProtocol(options, { listingVerifier = fixtureVerifier(), service = { kind: 'fixed-text' }, walletAgreement } = {}) {
  return installedClient.createProtocolPurchases({ ...options, listingVerifier, service,
    ...(walletAgreement ? { dacsProtocol: { walletAgreement } } : {}) });
}

/** A verified result for a Listing of SELLER signed now with `publicEndpoint` (null for none). */
function signedVerification(publicEndpoint) {
  const listing = fixtureListing(SELLER, { publicEndpoint });
  return { ...verifiedListing(SELLER.claim), listing, contentHash: contentHash(listing) };
}

/**
 * A fake keyless source constructor over plain sources; `gates` hold constructions, `closes` counts each source's closes,
 * and a source close throws `state.closeError` when one is set.
 */
function fakeSources({ logger = quiet } = {}) {
  const built = [], gates = [], state = { closeError: null };
  const keylessPurchaseSource = async (options) => {
    const entry = { options, closes: 0 };
    built.push(entry);
    const held = gates.shift();
    if (held) await held.promise;
    if (entry.fail) throw entry.fail;
    entry.sourceCapability = { pins: { endpoint: 'https://node.chain.invalid/', network: 'demos-testnet' }, close() {
      entry.closes += 1;
      if (state.closeError) throw state.closeError;
    } };
    return { sourceCapability: entry.sourceCapability };
  };
  const parts = (missing = []) => createSessionWalletParts({ journalOf: () => ({ journal: true }), owner: {}, stopped: () => false, feeCeilingOs: '1',
    keylessPurchaseSource, missing, logger });
  return { built, gates, state, keylessPurchaseSource, parts };
}

test("the world's fixture Listing is signed with an origin-only public endpoint that the SDK accepts", async (t) => {
  const unsigned = { ...LISTING };
  delete unsigned.signature;
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), SELLER.publicKeyRaw]), format: 'der', type: 'spki' });
  assert.ok(verify(null, signedBytes('dacs-listing:v1:', contentHash(unsigned)), key, Buffer.from(LISTING.signature.value, 'base64url')), 'the Listing was not changed after signing');
  assert.equal(LISTING.seller.publicEndpoint, SELLER_ENDPOINT);
  assert.equal(isPublicEndpoint(SELLER_ENDPOINT), true);
  assert.equal(isPublicEndpoint('https://seller.example/agent'), false);
  const unpublished = (buyer) => ({ accountId: buyer.accountId, listingId: 'unpublished-report', version: 1, seller: SELLER.claim, idempotencyKey: 'unpublished', protocol: OFFLINE_AGREEMENT_MODE });
  // The first purchase of a buyer reaches the session's Listing verifier, whose answer decides it.
  const first = async (appOptions) => {
    const world = await admittedSessionWorld(t, { appOptions }), args = unpublished(await world.linkBuyer());
    return { world, answer: await world.h.app.services.purchases.prepare(args).then(({ operation }) => operation.status, (error) => error.code) };
  };
  const installed = await first({ listingVerifierFactory: null });
  assert.equal(installed.answer, 'listing_not_transactable');
  assert.equal(installed.world.verifierCalls.length, 0, "the world's verifier is not used when the option is null");
  const own = [];
  const given = await first({ listingVerifierFactory: () => fixtureVerifier(own) });
  assert.equal(given.answer, 'agreement_pending');
  assert.equal(own.length, 1, "the given factory's verifier is called");
  assert.equal(given.world.verifierCalls.length, 0);
  const absent = await first({});
  assert.equal(absent.answer, 'agreement_pending');
  assert.equal(absent.world.verifierCalls.length, 1, "without the option the world's verifier is called");
  assert.equal(absent.world.verifierCalls[0].seller, SELLER.claim);
});

test('one buyer session hands the same journal and source capability to its protocol and to every operation bridge', async (t) => {
  const world = await admittedSessionWorld(t);
  const seam = readActivationSeams(undefined, { nodeWalletNamespace: world.nodeWalletNamespace });
  assert.equal(seam.keylessPurchaseSource, world.nodeWalletNamespace.createKeylessPurchaseSource, 'the seam selects the injected constructor');
  const buyer = await world.linkBuyer();
  let readsAtSource;
  world.hooks.beforeSource = () => { readsAtSource = totalReads(world); };
  const opened = await world.openSession(buyer);
  assert.equal(world.captured.sources.length, 1, 'the session called the constructor the seam returned, once');
  assert.ok(totalReads(world) > readsAtSource, 'building the source read the node authority');
  const journal = world.h.app.services.clientJournal;
  const [{ sourceCapability }] = world.captured.sources;
  const { walletAgreement } = world.captured.protocols[0].dacsProtocol;
  assert.equal(walletAgreement.journal, journal);
  assert.equal(walletAgreement.sourceCapability, sourceCapability);
  assert.equal(sourceCapability.journal, journal);
  assert.equal(world.captured.recorders[0].journal, journal, 'the evidence recorder runs over the same journal');
  assert.equal(walletAgreement.rpcUrl, sourceCapability.pins.endpoint);
  assert.equal(walletAgreement.network, sourceCapability.pins.network);
  assert.deepEqual([opened.journal, opened.sourceCapability, opened.rpcUrl, opened.network], [journal, sourceCapability, sourceCapability.pins.endpoint, sourceCapability.pins.network]);
  const a = await world.seedPurchase(buyer), b = await world.seedPurchase(buyer);
  const readsBefore = totalReads(world);
  const bridgeA = walletAgreement.bridgeFor(operationOf(world, buyer, a));
  const bridgeB = walletAgreement.bridgeFor(operationOf(world, buyer, b));
  assert.equal(totalReads(world), readsBefore, 'a bridge callback reads nothing');
  assert.notEqual(bridgeA, bridgeB);
  assert.equal(walletAgreement.bridgeFor(operationOf(world, buyer, a)), bridgeA, 'operation A again answers bridge A');
  const [first, second] = world.captured.bridges.map(({ configuration }) => configuration);
  assert.equal(world.captured.bridges.length, 2);
  for (const configuration of [first, second]) {
    assert.equal(configuration.journal, journal);
    assert.equal(configuration.sourceCapability, sourceCapability);
    assert.equal(configuration.rpcUrl, sourceCapability.pins.endpoint);
    assert.equal(configuration.network, sourceCapability.pins.network);
  }
  assert.notEqual(first.requestWallet, second.requestWallet, 'each operation has its own request wallet');
  assert.equal(world.counters.walletRequests, 0);
});

test('two wallets in one process get separate source capabilities over the one journal', async (t) => {
  const world = await admittedSessionWorld(t);
  const [one, two] = [await world.linkBuyer(), await world.linkBuyer()];
  const first = await world.openSession(one), second = await world.openSession(two);
  assert.equal(world.captured.sources.length, 2);
  assert.notEqual(first.sourceCapability, second.sourceCapability);
  assert.equal(first.journal, world.h.app.services.clientJournal);
  assert.equal(second.journal, first.journal);
  assert.equal(second.sourceCapability.journal, first.sourceCapability.journal);
});

test('two first purchase calls for one session build one source capability', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const { purchases } = world.h.app.services;
  const calls = [world.prepareArgs(buyer), world.prepareArgs(buyer)].map((args) => purchases.prepare(args));
  const [one, two] = await Promise.all(calls);
  assert.equal(one.operation.id, two.operation.id, 'both calls got the one purchase');
  assert.deepEqual([one.created, two.created].sort(), [false, true]);
  assert.equal(purchaseRows(world), 1);
  assert.equal(world.captured.sources.length, 1, 'one constructor call');
  assert.equal(world.captured.protocols.length, 1, 'both calls got the one session and its parts');
  // The parts share one build between two calls for one session that arrive while it is running.
  const fake = fakeSources();
  const parts = fake.parts();
  const held = gate();
  fake.gates.push(held);
  const both = [parts.partsFor({ session: 'a', admission: {} }), parts.partsFor({ session: 'a', admission: {} })];
  held.release();
  const [first, second] = await Promise.all(both);
  assert.equal(fake.built.length, 1, 'one source built');
  assert.equal(first, second);
});

test('a session built before the process journal is bound refuses with no source built and builds once it is bound', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const { built, walletBridgeNamespace } = countingBridges();
  const { composed, protocols } = await directDescriptor(t, world, { walletBridgeNamespace });
  const rows = databaseRows(world.h.app.db), sources = world.captured.sources.length;
  await assert.rejects(composed.purchases.prepare(world.prepareArgs(buyer)), { code: 'wallet_journal_unavailable' });
  assert.equal(world.captured.sources.length, sources, 'no source was built');
  assert.equal(protocols.length, 0);
  assert.equal(built.length, 0, 'no wallet bridge was built');
  assert.equal(built.reduce((n, entry) => n + entry.requestWallets, 0), 0);
  assert.equal(databaseRows(world.h.app.db), rows, 'no effect was written');
  const journal = scratchJournal(t);
  composed.createSwitchOnEvidencePorts({ journal });
  await assert.rejects(composed.purchases.prepare(world.prepareArgs(buyer)), prepareRefused);
  assert.equal(world.captured.sources.length, sources + 1);
  assert.equal(world.captured.sources.at(-1).options.journal, journal);
  assert.equal(protocols[0].dacsProtocol.walletAgreement.journal, journal);
});

test('the source capability is built from five keyless options only and the parts hold no key, phrase or signing handle', async (t) => {
  const received = [], returned = [];
  const spy = { ...installedNodeWallet, async createKeylessPurchaseSource(options) {
    received.push(options);
    const result = await installedNodeWallet.createKeylessPurchaseSource(options);
    returned.push(result.sourceCapability);
    return result;
  } };
  const world = await admittedSessionWorld(t, { nodeWalletNamespace: spy });
  const buyer = await world.linkBuyer();
  await world.openSession(buyer);
  assert.equal(received.length, 1);
  const [options] = received;
  assert.deepEqual(Object.keys(options).sort(), ['admission', 'feeCeilingOs', 'journal', 'owner', 'stopped']);
  assert.equal(options.feeCeilingOs, PAID_WRITE_FEE_CEILING_OS);
  assert.equal(world.captured.protocols[0].feeCeilingOs, options.feeCeilingOs, 'the protocol has the same ceiling');
  assert.equal(world.captured.serviceOptions[0].feeCeilingOs, options.feeCeilingOs, 'the purchase service has the same ceiling');
  assert.equal(options.journal, world.h.app.services.clientJournal);
  assert.equal(options.owner, world.h.app.services.switchOn.owner);
  // The parts object itself, from the same constructor and options.
  const walletParts = createSessionWalletParts({ journalOf: () => options.journal, owner: options.owner, stopped: options.stopped, feeCeilingOs: options.feeCeilingOs,
    keylessPurchaseSource: spy.createKeylessPurchaseSource, missing: [], logger: quiet });
  t.after(() => walletParts.close());
  const parts = await walletParts.partsFor({ session: 'direct', admission: options.admission });
  assert.ok(Object.isFrozen(parts));
  assert.deepEqual(Object.keys(parts).sort(), ['journal', 'network', 'rpcUrl', 'sourceCapability']);
  for (const value of Object.values(parts)) assert.notEqual(typeof value, 'function');
  assert.equal(parts.sourceCapability, returned.at(-1), 'the source is not copied');
  assert.equal(parts.journal, options.journal);
});

test('the session source has the fourteen reviewed members and none of the five that are not on it', async (t) => {
  const world = await admittedSessionWorld(t);
  const { sourceCapability } = await world.openSession(await world.linkBuyer());
  assert.deepEqual(Object.keys(sourceCapability).sort(), SOURCE_MEMBERS);
  for (const name of ['recoverStorageWrite', 'rpc', 'walletBinding', 'reserveRpcAuth', 'withWalletNonceLock']) assert.equal(name in sourceCapability, false, name);
  assert.equal(isDevnetAgreementTransport(sourceCapability), true);
});

test("the session protocol reaches the node at the source's own pinned endpoint even when the configured root is spelled differently", async (t) => {
  const world = await admittedSessionWorld(t, { settings: ROOM });
  const buyer = await world.linkBuyer();
  const ALIAS = 'https://alias.chain.invalid/';
  const fetchImpl = (input, init) => {
    const { origin } = new URL(input instanceof Request ? input.url : String(input));
    world.origins.push(origin);
    return [new URL(ALIAS).origin, NODE_ORIGIN].includes(origin) ? world.node.fetch(input, init) : fetch(input, init);
  };
  const config = { ...world.h.config, chain: { ...world.h.config.chain, rpcUrl: ALIAS } };
  const preparedOwner = prepareSwitchOnOwner({ config, fetchImpl });
  config.chain.rpcUrl = `${NODE_ORIGIN}/`;
  const { built, walletBridgeNamespace } = countingBridges();
  // The process reader is on the owner's host too: a session never joins two nodes.
  const chain = { ...world.h.app.services.chain, rpcOrigin: new URL(ALIAS).origin };
  const { composed, protocols } = await directDescriptor(t, world, { config, preparedOwner, fetchImpl, walletBridgeNamespace, chain });
  assert.equal(composed.startupResult.ok, true);
  composed.createSwitchOnEvidencePorts({ journal: scratchJournal(t) });
  await assert.rejects(composed.purchases.prepare(world.prepareArgs(buyer)), prepareRefused);
  const { walletAgreement } = protocols[0].dacsProtocol;
  assert.equal(isDevnetAgreementTransport(walletAgreement.sourceCapability), true);
  assert.equal(walletAgreement.sourceCapability.pins.endpoint, ALIAS);
  assert.equal(walletAgreement.rpcUrl, ALIAS);
  walletAgreement.bridgeFor(operationOf(world, buyer, await world.seedPurchase(buyer)));
  assert.equal(built[0].configuration.rpcUrl, ALIAS);
  // One host spelled two ways: the configured root has no slash, the owner's pin has one.
  assert.equal(world.h.config.chain.rpcUrl, NODE_ORIGIN);
  const parts = await world.openSession(buyer);
  assert.equal(parts.rpcUrl, `${NODE_ORIGIN}/`);
  assert.equal(parts.rpcUrl, parts.sourceCapability.pins.endpoint);
  world.captured.protocols[0].dacsProtocol.walletAgreement.bridgeFor(operationOf(world, buyer, await world.seedPurchase(buyer)));
  assert.equal(world.captured.bridges[0].configuration.rpcUrl, `${NODE_ORIGIN}/`);
});

test("the SDK accepts the session's node address and network with the real source", async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  await world.openSession(buyer);
  const [options] = world.captured.protocols;
  const isolated = isolatedProtocol(options);
  assert.equal(isolated.supportsMode(OFFLINE_AGREEMENT_MODE), true);
  const seeded = await world.seedPurchase(buyer);
  options.dacsProtocol.walletAgreement.bridgeFor(operationOf(world, buyer, seeded));
  assert.equal(world.captured.bridges.length, 1, 'the installed factory built one bridge');
  assert.equal(world.counters.walletRequests, 0);
  const { configuration } = world.captured.bridges[0];
  let asked = 0;
  assert.throws(() => installedBridge.createPurchaseWalletBridge({ walletFactory: () => ({ ...configuration, rpcUrl: configuration.rpcUrl.replace(/\/$/, ''),
    requestWallet: (...args) => { asked += 1; return configuration.requestWallet(...args); } }) }), { code: 'offline-only' });
  assert.equal(asked, 0, 'the refused bridge asked for no wallet');
});

test('a prepare takes the seller address only from the verified Listing it was given', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const { sourceCapability, prepared } = await world.openSession(buyer);
  assert.equal(prepared.terms.protocol.sellerAgent, SELLER_ENDPOINT);
  const isolated = isolatedProtocol(world.captured.protocols[0]);
  const domain = { mode: 'public-chain-read', network: sourceCapability.pins.network, chainIdentity: sourceCapability.pins.chainIdentity };
  const terms = (publicEndpoint) => isolated.prepareTerms({ verification: signedVerification(publicEndpoint), domain, mode: OFFLINE_AGREEMENT_MODE });
  assert.equal((await terms(SELLER_ENDPOINT)).terms.sellerAgent, SELLER_ENDPOINT);
  for (const endpoint of [null, 'http://seller.example', 'https://seller.example/agent']) await assert.rejects(terms(endpoint), { code: 'seller_agent_unavailable' }, String(endpoint));
  await assert.rejects(terms(null), { code: 'seller_agent_unavailable' }, 'an earlier Listing of the seller is not remembered');
  assert.deepEqual([world.counters.sellerRequests, world.counters.walletRequests], [0, 0]);
  // Through the composed facade and its registering verifier.
  const answers = [], asked = [];
  const other = createEphemeralWallet();
  const composed = await admittedSessionWorld(t, { appOptions: { listingVerifierFactory: () => ({ async verify(args) { asked.push(args); return answers.shift(); } }) } });
  const user = await composed.linkBuyer();
  const refusedListing = { ...verifiedListing(SELLER.claim), transactable: false, disposition: 'not_transactable' };
  const { purchases } = composed.h.app.services, rows = purchaseRows(composed);
  answers.push(refusedListing);
  await assert.rejects(purchases.prepare(composed.prepareArgs(user, 'refused')), { code: 'listing_not_transactable' });
  assert.equal(purchaseRows(composed), rows, 'no purchase row for the refused Listing');
  answers.push(verifiedListing(other.claim));
  await purchases.prepare(composed.prepareArgs(user, 'other-seller')).catch(() => {});
  assert.equal(asked.length, 2);
  const { listings } = composed.h.app.services.switchOn;
  assert.equal(listings.isRegistered(SELLER.claim), false);
  assert.equal(listings.isRegistered(other.claim), false);
  assert.deepEqual([composed.counters.sellerRequests, composed.counters.walletRequests], [0, 0]);
});

test('the session protocol is given the journal and the source capability and no seller endpoint', async (t) => {
  const world = await admittedSessionWorld(t);
  const { prepared: { id: operationId } } = await world.openSession(await world.linkBuyer());
  const [options] = world.captured.protocols;
  const [{ sourceCapability, options: sourceOptions }] = world.captured.sources;
  assert.deepEqual(Object.keys(options.dacsProtocol).sort(), ['closePayment', ...NATIVE_INPUTS, 'signedLane', 'walletAgreement']);
  assert.equal(Object.hasOwn(options.dacsProtocol, 'sellerEndpoint'), false);
  // The lane reader answers from this server's own grants, about a payment only.
  const { signedLane } = options.dacsProtocol;
  assert.equal(signedLane({ operationId, kind: 'native' }), 'unsigned');
  assert.throws(() => signedLane({ operationId, kind: 'pay' }), { name: 'TypeError', message: 'signed_lane_kind_unknown' });
  world.h.app.db.exec('ALTER TABLE signed_relay_grants RENAME TO unreadable_grants');
  assert.throws(() => signedLane({ operationId, kind: 'native' }), /no such table/);
  world.h.app.db.exec('ALTER TABLE unreadable_grants RENAME TO signed_relay_grants');
  const { walletAgreement } = options.dacsProtocol;
  assert.equal(Object.hasOwn(walletAgreement, 'sellerEndpoint'), false);
  assert.deepEqual(Object.keys(walletAgreement).sort(), ['bridgeFor', 'journal', 'network', 'readAgreementDelivery', 'rpcUrl', 'sourceCapability']);
  assert.equal(walletAgreement.readAgreementDelivery, world.h.app.services.switchOn.delivery.releaseRecord);
  assert.equal(walletAgreement.journal, world.h.app.services.clientJournal);
  assert.equal(walletAgreement.sourceCapability, sourceCapability);
  assert.equal(options.feeCeilingOs, PAID_WRITE_FEE_CEILING_OS);
  assert.equal(options.feeCeilingOs, sourceOptions.feeCeilingOs);
  assert.equal(options.feeCeilingOs, world.captured.serviceOptions[0].feeCeilingOs);
});

// Regression coverage of the client's own availability rule; it passes with this server's wiring reverted.
test('the protocol does not support the offline mode without the source capability', async (t) => {
  const world = await admittedSessionWorld(t);
  const { sourceCapability } = await world.openSession(await world.linkBuyer());
  const [options] = world.captured.protocols;
  const withoutSource = isolatedProtocol(options, { walletAgreement: { ...options.dacsProtocol.walletAgreement, sourceCapability: null } });
  assert.equal(withoutSource.supportsMode(OFFLINE_AGREEMENT_MODE), false);
  const domain = { mode: 'public-chain-read', network: sourceCapability.pins.network, chainIdentity: sourceCapability.pins.chainIdentity };
  await assert.rejects(withoutSource.prepareTerms({ verification: signedVerification(SELLER_ENDPOINT), domain, mode: OFFLINE_AGREEMENT_MODE }), { code: 'dacs_protocol_unavailable' });
});

// The session's own protocol has every input; without the Listing verifier or the service the client's rule turns the mode off.
test("the session's own journal and source make the offline mode available once the Listing verifier and the service are added", async (t) => {
  const world = await admittedSessionWorld(t);
  await world.openSession(await world.linkBuyer());
  const [options] = world.captured.protocols;
  assert.equal(isolatedProtocol(options).supportsMode(OFFLINE_AGREEMENT_MODE), true);
  assert.equal(isolatedProtocol(options, { listingVerifier: null }).supportsMode(OFFLINE_AGREEMENT_MODE), false);
  assert.equal(isolatedProtocol(options, { service: null }).supportsMode(OFFLINE_AGREEMENT_MODE), false);
  const [production] = world.captured.services.keys();
  assert.equal(production.supportsMode(OFFLINE_AGREEMENT_MODE), true, "the session's own protocol has its Listing verifier and service");
});

// Regression coverage of the client's wallet bridge; it passes with this server's wiring reverted.
test('an active call without the journal refuses before any wallet request', async (t) => {
  const world = await admittedSessionWorld(t);
  const { sourceCapability, rpcUrl, network } = await world.openSession(await world.linkBuyer());
  let asked = 0;
  assert.throws(() => installedBridge.createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl, network, journal: null, sourceCapability,
    requestWallet: () => { asked += 1; return {}; } }) }), { code: 'journal-required' });
  assert.equal(asked, 0);
});

/**
 * Two Agreement purchases A and B of one buyer, each with its bridge from the session's own selector, and their anchor
 * inputs. A's anchor is started and held at the world's wallet recorder until `release()`.
 */
async function pendingLane(t) {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  await world.openSession(buyer);
  const { bridgeFor } = world.captured.protocols[0].dacsProtocol.walletAgreement;
  const writer = 'did:demos:agent:' + buyer.wallet.slice(2);
  const purchase = async (name) => {
    const seeded = await world.seedPurchase(buyer);
    const operation = operationOf(world, buyer, seeded);
    return { bridge: bridgeFor(operation), input: { logicalAddress: `dacs-test:${name}`, artifact: { artifactType: 'LaneProbe', jobId: operation.terms.protocol.jobId }, writer } };
  };
  const a = await purchase('a'), b = await purchase('b');
  const held = gate(), reached = gate();
  // Only A's request is held, so a request from B would go on and fail an assertion rather than wait.
  world.hooks.beforeWalletRequest = async () => { world.hooks.beforeWalletRequest = undefined; reached.release(); await held.promise; };
  const anchoredA = a.bridge.anchor(a.input).then((value) => ({ value }), (error) => ({ error }));
  await Promise.race([reached.promise, anchoredA.then(({ value, error }) => {
    if (error) throw error;
    assert.fail(`the anchor ended before the wallet request: ${JSON.stringify(value)}`);
  })]);
  return { world, a, b, anchoredA, release: () => held.release() };
}

test('a pending wallet request on one purchase fences another on the shared buyer lane through the session protocol', async (t) => {
  const { world, b, anchoredA, release } = await pendingLane(t);
  try {
    assert.equal(world.counters.walletRequests, 1, "A's request is pending at the wallet");
    const journal = world.h.app.services.clientJournal;
    const before = JSON.stringify(await journal.entries());
    await assert.rejects(b.bridge.anchor(b.input), { code: 'wallet-fenced' });
    assert.equal(world.counters.walletRequests, 1, "B's wallet is never asked");
    assert.equal(JSON.stringify(await journal.entries()), before, "A's retained intent is unchanged");
  } finally { release(); await anchoredA; }
});

test('readback on the first purchase keeps its retained intent and sends no second request', async (t) => {
  const { world, a, b, anchoredA, release } = await pendingLane(t);
  try {
    await assert.rejects(b.bridge.anchor(b.input), { code: 'wallet-fenced' });
  } finally { release(); await anchoredA; }
  const journal = world.h.app.services.clientJournal;
  const retained = JSON.stringify(await journal.entries());
  assert.ok(retained.includes('dacs-test:a'), "A's intent is retained");
  const asked = world.counters.walletRequests;
  await a.bridge.resume(a.input).catch(() => {});
  assert.equal(JSON.stringify(await journal.entries()), retained, 'the retained intent is byte-equal after readback');
  assert.equal(world.counters.walletRequests, asked, 'resume sends no request');
});

/**
 * Records the shutdown order through the probes it has: `relay` when the relay transport close starts (with whether
 * every session source and the node connection were closed by then), then each SQLite file as it closes, with whether
 * the node connection was closed by then.
 */
function shutdownOrder(t, world, { rejectRelay = false } = {}) {
  const order = [];
  const ownerClosed = () => { try { world.h.app.services.switchOn.owner.currentLocal(); return false; } catch { return true; } };
  const relayClose = async (close) => {
    const sources = await Promise.all(world.captured.sources.filter((entry) => entry.sourceCapability).map((entry) => sourceClosed(entry.sourceCapability)));
    order.push({ step: 'relay', sourcesClosed: sources.every(Boolean), ownerClosed: ownerClosed() });
    await close();
    if (rejectRelay) throw new OperationError('relay_close_failed', 'the relay transport did not close');
  };
  const { close } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    if (this.isOpen && this.location()) order.push({ step: this.location(), ownerClosed: ownerClosed() });
    return close.call(this);
  });
  const { nativeTransport } = world.captured.relays[0].relay;
  assert.equal(world.h.app.services.switchOn.routeInputs.portal.signedTransport, nativeTransport);
  relayClosers.set(nativeTransport, relayClose);
  return { order };
}

test('closing a swept session or the process closes its source capability before the relay transport, the node connection and the journal', async (t) => {
  // A sweep closes the unlinked session's source; a call that still holds it meets transport_closed and sends nothing.
  const swept = await admittedSessionWorld(t);
  const [a, b] = [await swept.linkBuyer(), await swept.linkBuyer()];
  const held = await swept.openSession(a);
  walletLink(swept, a).unlink();
  await swept.openSession(b);
  assert.equal(await sourceClosed(held.sourceCapability), true, 'the sweep closed the source');
  assert.deepEqual([swept.counters.walletRequests, swept.node.writes.length], [0, 0]);
  // The relay's lookup drops an unlinked session first, and closes its source too.
  const looked = await admittedSessionWorld(t, { settings: ROOM });
  const c = await looked.linkBuyer();
  const seeded = await looked.seedPurchase(c);
  const parts = await looked.openSession(c);
  walletLink(looked, c).unlink();
  const { switchOn, clientJournal } = looked.h.app.services;
  const transportFor = switchOn.createNativeTransportFor({ journal: clientJournal, delivery: switchOn.delivery });
  await assert.rejects(transportFor({ accountId: c.accountId, operationId: seeded.operationId, wallet: c.wallet }, { phase: 'readback', hash: 'a'.repeat(64),
    admit: () => ({ operationId: seeded.operationId, accountId: c.accountId, wallet: c.wallet }) }));
  assert.equal(await sourceCloses(parts.sourceCapability), true, "the relay's lookup closed the source");

  // App close while a session's source is still being built: nothing after the sources closes until it has closed.
  const world = await admittedSessionWorld(t);
  const observer = shutdownOrder(t, world);
  const { relays: [relay] } = world.captured;
  const { tp1Relay, routeInputs } = world.h.app.services.switchOn;
  assert.equal(tp1Relay.nativeTransport, relay.relay.nativeTransport, 'the descriptor relay carries the transport the client built');
  assert.equal(routeInputs.portal.tp1Relay, tp1Relay);
  const [first, second] = [await world.linkBuyer(), await world.linkBuyer()];
  await world.openSession(first);
  const building = gate(), entered = gate();
  world.hooks.beforeSource = async () => { entered.release(); await building.promise; };
  const pending = world.h.app.services.purchases.prepare(world.prepareArgs(second)).then(() => null, (error) => error);
  await entered.promise;
  const closing = world.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(observer.order, [], 'the relay, connection, journal and database wait for the source');
  assert.equal(world.h.app.services.switchOn.owner.currentLocal().endpoint, `${NODE_ORIGIN}/`, 'the node connection is still open');
  building.release();
  await closing;
  const inFlight = await pending;
  assert.equal(inFlight?.code, 'not_found', 'a session still being built when shutdown starts is not published');
  assert.deepEqual([world.counters.walletRequests, world.counters.sellerRequests, world.node.writes.length], [0, 0, 0], 'and sends nothing');
  const descriptor = world.h.app.services.switchOn;
  assert.deepEqual(observer.order, [
    { step: 'relay', sourcesClosed: true, ownerClosed: false },
    { step: world.journalPath, ownerClosed: true },
    { step: world.h.config.databasePath, ownerClosed: true },
  ]);
  const again = descriptor.close();
  assert.equal(again, descriptor.close(), 'a repeated close returns the same result');
  await again;
  assert.equal(observer.order.filter(({ step }) => step === 'relay').length, 1, 'the relay transport closed once');
});

test('a relay transport that fails to close is logged once and the node connection, journal and database still close in order', async (t) => {
  const world = await admittedSessionWorld(t);
  const observer = shutdownOrder(t, world, { rejectRelay: true });
  await world.openSession(await world.linkBuyer());
  await world.close();
  assert.deepEqual(observer.order.map(({ step }) => step), ['relay', world.journalPath, world.h.config.databasePath]);
  assert.equal(observer.order[1].ownerClosed, true);
  const warnings = world.h.logs.map((line) => JSON.parse(line)).filter(({ event }) => event === 'switch_on_close_failed');
  assert.deepEqual(warnings.map(({ step, cause }) => [step, cause]), [['relay_transport', 'relay_close_failed']]);
});

/**
 * Starts an enabled app over a fresh data directory whose portal router throws once the relay is built. Returns the
 * order the relay transport, the journal and the database closed in (each with whether the node connection was closed
 * by then) and the close warnings the app logged.
 */
async function failedStartup(t, { rejectRelay = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'startup-close-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_DATA_DIR: dir, DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64),
    DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: NODE_ORIGIN, DACS_CHAIN_NETWORK: 'demos-testnet',
    DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY }, { recorderNamespace: installedRecorder });
  const order = [], logs = [];
  let owner;
  const ownerClosed = () => { try { owner.currentLocal(); return false; } catch { return true; } };
  const purchaseClientNamespace = { ...installedClient, async createKeylessSignedRelayTransport(options) {
    owner = options.owner;
    const relay = await installedClient.createKeylessSignedRelayTransport(options);
    relayClosers.set(relay.nativeTransport, async close => {
      order.push({ step: 'relay', ownerClosed: ownerClosed() });
      await close();
      if (rejectRelay) throw new OperationError('relay_close_failed', 'the relay transport did not close');
    });
    return relay;
  } };
  const { close } = DatabaseSync.prototype;
  const closes = t.mock.method(DatabaseSync.prototype, 'close', function () {
    if (this.isOpen && this.location()?.startsWith(dir)) order.push({ step: basename(this.location()), ownerClosed: ownerClosed() });
    return close.call(this);
  });
  const failure = new Error('the portal router could not be built');
  await assert.rejects(createApp({ config, logger: createLogger({ level: 'debug', sink: (line) => logs.push(JSON.parse(line)) }),
    fetchImpl: routedFetch(tp1Node()), purchaseClientNamespace, recorderNamespace: installedRecorder,
    routerFactories: { portal() { throw failure; }, agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter } }), (error) => error === failure, 'the startup error is the one rethrown');
  closes.mock.restore();
  return { order, warnings: logs.filter(({ event }) => event === 'switch_on_close_failed').map(({ step, cause }) => [step, cause]) };
}

test('a startup that fails after the relay is built closes the relay once, then the node connection, the journal and the database, and rethrows its own error', async (t) => {
  const closedInOrder = [{ step: 'relay', ownerClosed: false }, { step: 'wallet-journal.sqlite', ownerClosed: true }, { step: 'dacs-chatgpt.sqlite', ownerClosed: true }];
  const plain = await failedStartup(t);
  assert.deepEqual(plain.order, closedInOrder);
  assert.deepEqual(plain.warnings, []);
  // A relay transport that fails to close is logged once and the rest still closes in the same order.
  const rejecting = await failedStartup(t, { rejectRelay: true });
  assert.deepEqual(rejecting.order, closedInOrder);
  assert.deepEqual(rejecting.warnings, [['relay_transport', 'relay_close_failed']]);
});

test('a session swept while its source is still being built closes that source once it exists and a new session builds a fresh one', async (t) => {
  const world = await admittedSessionWorld(t);
  const [a, b] = [await world.linkBuyer(), await world.linkBuyer()];
  const building = gate(), entered = gate();
  world.hooks.beforeSource = async () => { world.hooks.beforeSource = undefined; entered.release(); await building.promise; };
  const old = world.h.app.services.purchases.prepare(world.prepareArgs(a)).then(() => null, (error) => error);
  await entered.promise;
  const link = walletLink(world, a);
  link.unlink();
  await world.openSession(b);
  building.release();
  assert.equal((await old)?.code, 'not_found');
  const [oldSource] = world.captured.sources;
  assert.equal(await sourceClosed(oldSource.sourceCapability), true, 'the swept source closed once it existed');
  link.relink();
  const fresh = await world.openSession(a);
  assert.notEqual(fresh.sourceCapability, oldSource.sourceCapability);
  assert.equal(await sourceClosed(fresh.sourceCapability), false);
  // The parts themselves close a swept source exactly once.
  const fake = fakeSources();
  const parts = fake.parts();
  const held = gate();
  fake.gates.push(held);
  const pending = parts.partsFor({ session: 'a', admission: {} });
  const closed = parts.closeSession('a');
  held.release();
  await pending;
  await closed;
  assert.equal(fake.built[0].closes, 1);
  const again = await parts.partsFor({ session: 'a', admission: {} });
  assert.notEqual(again.sourceCapability, fake.built[0].sourceCapability);
  await parts.close();
  assert.deepEqual(fake.built.map(({ closes }) => closes), [1, 1]);
});

test('a session asked for after the process closed refuses and builds nothing', async () => {
  const fake = fakeSources();
  const parts = fake.parts();
  await parts.close();
  await assert.rejects(parts.partsFor({ session: 'late', admission: {} }), { code: 'session_wallet_parts_closed' });
  assert.equal(fake.built.length, 0);
});

test('a source that fails to close is logged once with its code, and the session and process closes still resolve', async () => {
  const logs = [];
  const fake = fakeSources({ logger: createLogger({ level: 'debug', sink: (line) => logs.push(JSON.parse(line)) }) });
  const parts = fake.parts();
  fake.state.closeError = new OperationError('source_close_failed', 'the source did not close');
  await parts.partsFor({ session: 'a', admission: {} });
  await parts.partsFor({ session: 'b', admission: {} });
  await parts.closeSession('a');
  await parts.close();
  await parts.close();
  assert.deepEqual(fake.built.map(({ closes }) => closes), [1, 1], 'each source was asked to close once');
  assert.deepEqual(logs.filter(({ event }) => event === 'session_source_close_failed').map(({ cause }) => cause), ['source_close_failed', 'source_close_failed']);
});

test("a process close that starts while a swept session's source is still being built waits for that source to close before the relay, owner and journal close", async (t) => {
  const world = await admittedSessionWorld(t);
  const observer = shutdownOrder(t, world);
  const [a, b] = [await world.linkBuyer(), await world.linkBuyer()];
  const building = gate(), entered = gate();
  world.hooks.beforeSource = async () => { world.hooks.beforeSource = undefined; entered.release(); await building.promise; };
  const old = world.h.app.services.purchases.prepare(world.prepareArgs(a)).then(() => null, (error) => error);
  await entered.promise;
  walletLink(world, a).unlink();
  await world.openSession(b);
  const closing = world.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(observer.order, [], 'the relay, connection, journal and database wait for the swept source');
  assert.equal(world.h.app.services.switchOn.owner.currentLocal().endpoint, `${NODE_ORIGIN}/`, 'the node connection is still open');
  building.release();
  await closing;
  assert.equal((await old)?.code, 'not_found');
  assert.deepEqual(observer.order.map(({ step }) => step), ['relay', world.journalPath, world.h.config.databasePath]);
  assert.equal(observer.order[0].sourcesClosed, true, 'the swept source closed before the relay');
  assert.equal(observer.order[0].ownerClosed, false);
  assert.equal(observer.order[1].ownerClosed, true);
  // The parts wait on a removed entry's pending source too.
  const fake = fakeSources();
  const parts = fake.parts();
  const held = gate();
  fake.gates.push(held);
  const pending = parts.partsFor({ session: 'a', admission: {} });
  parts.closeSession('a');
  let done = false;
  const closed = parts.close().then(() => { done = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(done, false, 'close waits for the swept source');
  held.release();
  await pending;
  await closed;
  assert.equal(fake.built[0].closes, 1);
});

test('a buyer removed during binding cannot publish over a replacement session', async (t) => {
  const world = await admittedSessionWorld(t);
  const [a, b] = [await world.linkBuyer(), await world.linkBuyer()];
  const { purchases } = world.h.app.services;
  world.node.mode = 'gated';
  world.node.reset();
  const old = purchases.prepare(world.prepareArgs(a)).then(() => null, (error) => error);
  await world.node.requested;
  world.node.mode = 'answer';
  const link = walletLink(world, a);
  link.unlink();
  await world.openSession(b);
  link.relink();
  const sources = world.captured.sources.length;
  const fresh = await world.openSession(a);
  world.node.release();
  assert.equal((await old)?.code, 'not_found');
  assert.equal(world.captured.sources.length, sources + 1, 'only the new session built a source');
  const protocols = world.captured.protocols.length, services = world.captured.services.size;
  const reused = await world.openSession(a);
  assert.deepEqual([world.captured.protocols.length, world.captured.services.size, world.captured.sources.length], [protocols, services, sources + 1]);
  assert.equal(reused.sourceCapability, fresh.sourceCapability);
  assert.equal(await sourceClosed(fresh.sourceCapability), false);
  // With no replacement yet, the removed build stops after its binding and builds no source of its own.
  const lone = await admittedSessionWorld(t);
  const [c, d] = [await lone.linkBuyer(), await lone.linkBuyer()];
  lone.node.mode = 'gated';
  lone.node.reset();
  const stale = lone.h.app.services.purchases.prepare(lone.prepareArgs(c)).then(() => null, (error) => error);
  await lone.node.requested;
  lone.node.mode = 'answer';
  const loneLink = walletLink(lone, c);
  loneLink.unlink();
  await lone.openSession(d);
  const before = lone.captured.sources.length;
  lone.node.release();
  assert.equal((await stale)?.code, 'not_found');
  assert.equal(lone.captured.sources.length, before, 'the removed build built no source');
  loneLink.relink();
  await lone.openSession(c);
  assert.equal(lone.captured.sources.length, before + 1, 'the relinked buyer builds its own source');
});

test("a late failed build cannot dispose of a replacement buyer's source", async (t) => {
  const world = await admittedSessionWorld(t);
  const [a, b] = [await world.linkBuyer(), await world.linkBuyer()];
  const { purchases } = world.h.app.services;
  const link = walletLink(world, a);
  const sentinel = new Error('protocol construction failed');
  let replacement;
  world.hooks.beforeProtocol = () => {
    world.hooks.beforeProtocol = undefined;
    link.unlink();
    const sweep = purchases.prepare(world.prepareArgs(b));
    link.relink();
    replacement = purchases.prepare(world.prepareArgs(a));
    sweep.catch(() => {});
    throw sentinel;
  };
  const waiters = [purchases.prepare(world.prepareArgs(a)), purchases.prepare(world.prepareArgs(a))].map((call) => call.then(() => null, (error) => error));
  for (const error of await Promise.all(waiters)) assert.equal(error, sentinel);
  const { operation: kept } = await replacement;
  assert.equal(kept.status, 'agreement_pending');
  const [oldSource] = world.captured.sources;
  assert.equal(await sourceClosed(oldSource.sourceCapability), true, 'the old source closed');
  const current = world.captured.sources.at(-1).sourceCapability;
  assert.equal(await sourceClosed(current), false, 'the replacement stays open');
  const protocols = world.captured.protocols.length;
  assert.equal((await purchases.prepare(world.prepareArgs(a))).operation.id, kept.id);
  assert.equal(world.captured.protocols.length, protocols, 'the replacement is reused');
  // The old source construction fails only after the replacement's parts exist.
  const late = await admittedSessionWorld(t);
  const [c, d] = [await late.linkBuyer(), await late.linkBuyer()];
  const lateLink = walletLink(late, c);
  const failing = gate(), entered = gate(), refused = new OperationError('profile_not_admitted', 'the source was refused');
  late.hooks.beforeSource = async () => { late.hooks.beforeSource = undefined; entered.release(); await failing.promise; throw refused; };
  const old = late.h.app.services.purchases.prepare(late.prepareArgs(c)).then(() => null, (error) => error);
  await entered.promise;
  lateLink.unlink();
  await late.openSession(d);
  lateLink.relink();
  const replaced = await late.openSession(c);
  failing.release();
  assert.equal(await old, refused);
  assert.equal(await sourceClosed(replaced.sourceCapability), false, 'the replacement source stays open');
  const sources = late.captured.sources.length;
  assert.equal((await late.openSession(c)).sourceCapability, replaced.sourceCapability);
  assert.equal(late.captured.sources.length, sources);
  // In the parts too, a build that fails after its session was replaced leaves the replacement's entry alone.
  const fake = fakeSources();
  const parts = fake.parts();
  const held = gate();
  fake.gates.push(held);
  const stale = parts.partsFor({ session: 'a', admission: {} }).then(() => null, (error) => error);
  fake.built[0].fail = refused;
  parts.closeSession('a');
  const replacing = await parts.partsFor({ session: 'a', admission: {} });
  held.release();
  assert.equal(await stale, refused);
  assert.equal(await parts.partsFor({ session: 'a', admission: {} }), replacing, "the replacement is still the session's parts");
  await parts.close();
  assert.deepEqual(fake.built.map(({ closes }) => closes), [0, 1], 'the replacement source closed with the process');
});

test("a build that finishes late closes only the session it opened and leaves the buyer's other wallet session open and usable", async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer(), second = await world.linkBuyer();
  // One account with two linked wallets: two sessions of one buyer.
  world.h.app.db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?').run(buyer.accountId, second.wallet);
  const { purchases } = world.h.app.services;
  const args = (wallet, key) => ({ ...world.prepareArgs(buyer, key), walletAddress: wallet });
  const building = gate(), entered = gate();
  world.hooks.beforeSource = async () => { world.hooks.beforeSource = undefined; entered.release(); await building.promise; };
  const late = purchases.prepare(args(buyer.wallet, 'late')).then(() => null, (error) => error);
  await entered.promise;
  walletLink(world, buyer).unlink();
  const { operation } = await purchases.prepare(args(second.wallet, 'other'));
  const other = world.captured.sources.at(-1).sourceCapability;
  building.release();
  assert.equal((await late)?.code, 'not_found');
  assert.equal(await sourceClosed(world.captured.sources[0].sourceCapability), true, 'the late build closed its own source');
  assert.equal(await sourceClosed(other), false, "the other wallet's source stays open");
  const protocols = world.captured.protocols.length;
  assert.equal((await purchases.prepare(args(second.wallet, 'other'))).operation.id, operation.id);
  assert.equal(world.captured.protocols.length, protocols, "the other wallet's session is reused");

  // The other wallet's session is open first; the late build's wallet is unlinked while its protocol is being built.
  const warm = await admittedSessionWorld(t);
  const owner = await warm.linkBuyer(), spare = await warm.linkBuyer();
  warm.h.app.db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?').run(owner.accountId, spare.wallet);
  const warmArgs = (wallet, key) => ({ ...warm.prepareArgs(owner, key), walletAddress: wallet });
  const { operation: opened } = await warm.h.app.services.purchases.prepare(warmArgs(spare.wallet, 'open'));
  const [open] = warm.captured.sources;
  warm.hooks.beforeProtocol = () => { warm.hooks.beforeProtocol = undefined; walletLink(warm, owner).unlink(); };
  assert.equal((await warm.h.app.services.purchases.prepare(warmArgs(owner.wallet, 'late')).catch((error) => error))?.code, 'not_found');
  assert.equal(await sourceClosed(open.sourceCapability), false, "the other wallet's source stays open");
  assert.equal(await sourceClosed(warm.captured.sources[1].sourceCapability), true, 'the late build closed its own source');
  const built = warm.captured.protocols.length;
  assert.equal((await warm.h.app.services.purchases.prepare(warmArgs(spare.wallet, 'open'))).operation.id, opened.id);
  assert.equal(warm.captured.protocols.length, built, "the other wallet's session is reused");
});

test('a session whose protocol construction fails closes the source it built', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const failure = new Error('protocol construction failed');
  world.hooks.beforeProtocol = () => { world.hooks.beforeProtocol = undefined; throw failure; };
  await assert.rejects(world.h.app.services.purchases.prepare(world.prepareArgs(buyer)), (error) => error === failure);
  const [first] = world.captured.sources;
  assert.equal(await sourceClosed(first.sourceCapability), true);
  const next = await world.openSession(buyer);
  assert.equal(world.captured.sources.length, 2, 'the next call builds a fresh source');
  assert.notEqual(next.sourceCapability, first.sourceCapability);
});

test('the session source and the process relay use the one journal', async (t) => {
  const world = await admittedSessionWorld(t);
  const parts = await world.openSession(await world.linkBuyer());
  const { switchOn, clientJournal } = world.h.app.services;
  const ports = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  assert.equal(world.captured.relays.length, 1);
  assert.equal(world.captured.relays[0].options.journal, parts.journal);
  assert.equal(parts.sourceCapability.journal, parts.journal);
  assert.equal(ports.journal, parts.journal);
});

test("with the protocol's other capabilities absent a prepare refuses with its named cause and no effect", async (t) => {
  const world = await admittedSessionWorld(t, { settings: ROOM });
  const buyer = await world.linkBuyer();
  await world.openSession(buyer);
  assert.equal(world.captured.protocols.length, 1, 'the session was built');
  const rows = purchaseRows(world), writes = world.node.writes.length, prepareWithout = (names, key) => world.protocolWithout(buyer, names).prepare(world.prepareArgs(buyer, key));
  await assert.rejects(prepareWithout(NATIVE_INPUTS, 'none'), { code: 'seller_commitment_unavailable' });
  await assert.rejects(prepareWithout(NATIVE_INPUTS.filter((name) => name !== 'nativeSellerCommitment'), 'commitment-only'), { code: 'seller_agent_unavailable' });
  assert.equal(purchaseRows(world), rows);
  assert.equal(world.node.writes.length, writes);
  assert.deepEqual([world.counters.sellerRequests, world.counters.walletRequests], [0, 0]);
});

test('a missing keyless source part refuses with the named part before any session is built', async (t) => {
  const { createKeylessPurchaseSource, ...without } = installedNodeWallet;
  assert.equal(typeof createKeylessPurchaseSource, 'function');
  const seam = readActivationSeams(undefined, { nodeWalletNamespace: without });
  assert.equal(seam.keylessPurchaseSource, null);
  assert.deepEqual(seam.missing.at(-1), { part: 'keyless-purchase-source', name: 'createKeylessPurchaseSource' });
  const world = await admittedSessionWorld(t, { nodeWalletNamespace: without });
  const buyer = await world.linkBuyer();
  const error = await world.h.app.services.purchases.prepare(world.prepareArgs(buyer)).then(() => null, (refusal) => refusal);
  assert.equal(error?.code, 'sdk_part_missing');
  assert.match(error.message, /keyless-purchase-source createKeylessPurchaseSource/);
  assert.deepEqual([world.captured.sources.length, world.captured.protocols.length], [0, 0]);
  const seeded = await world.seedPurchase(buyer);
  const status = world.h.app.services.purchases.status(buyer.accountId, seeded.operationId);
  assert.equal(status.operation.id, seeded.operationId, 'the passive readers still answer');
  assert.equal(status.recoveryHeld, false);
});

test('a refused or failing source construction gives no parts, drops the session and writes nothing to the journal', async (t) => {
  const failures = [new OperationError('profile_not_admitted', 'the source is not admitted'), new Error('the source failed')];
  let calls = 0;
  const failing = { ...installedNodeWallet, async createKeylessPurchaseSource(options) {
    calls += 1;
    if (failures.length) throw failures.shift();
    return installedNodeWallet.createKeylessPurchaseSource(options);
  } };
  const world = await admittedSessionWorld(t, { nodeWalletNamespace: failing });
  const buyer = await world.linkBuyer();
  const journal = world.h.app.services.clientJournal;
  const entries = JSON.stringify(await journal.entries());
  for (const expected of [...failures]) {
    await assert.rejects(world.h.app.services.purchases.prepare(world.prepareArgs(buyer)), (error) => error === expected);
    assert.equal(world.captured.protocols.length, 0, 'no parts and no protocol');
  }
  assert.equal(calls, 2, 'each call built again');
  assert.equal(JSON.stringify(await journal.entries()), entries);
  await world.openSession(buyer);
  assert.equal(calls, 3);
  // The parts drop a failed build's entry themselves: the same session builds again with no session close.
  const fake = fakeSources();
  const parts = fake.parts();
  const held = gate();
  fake.gates.push(held);
  const refusal = new OperationError('profile_not_admitted', 'the source is not admitted');
  const first = parts.partsFor({ session: 'a', admission: {} }).then(() => null, (error) => error);
  fake.built[0].fail = refusal;
  held.release();
  assert.equal(await first, refusal);
  const again = await parts.partsFor({ session: 'a', admission: {} }).then((value) => value, () => null);
  assert.equal(fake.built.length, 2, 'the same session built again');
  assert.equal(again?.sourceCapability, fake.built[1].sourceCapability);
});

test("with the purchase path open the page's automatic recheck reserves the purchase before it opens the session, and a purchase held after a restart is only read", async (t) => {
  // The gate is looked up at the call.
  const direct = await admittedSessionWorld(t);
  const buyer = await direct.linkBuyer();
  const seeded = await direct.seedPurchase(buyer);
  const { composed, protocols } = await directDescriptor(t, direct);
  const reads = totalReads(direct), sources = direct.captured.sources.length;
  const call = () => composed.purchases.verifyDeal({ accountId: buyer.accountId, operationId: seeded.operationId, attachOnly: true });
  await assert.rejects(call(), { code: 'recovery_gate_missing' });
  const seen = [], sentinel = new Error('gate');
  composed.installRecoveryGate({ beforeAdmittedEffect(args) { seen.push(args); throw sentinel; } });
  await assert.rejects(call(), (error) => error === sentinel);
  assert.deepEqual(seen, [{ operationId: seeded.operationId, accountId: buyer.accountId, wallet: buyer.wallet, effect: 'protocolRecheck' }]);
  assert.deepEqual([totalReads(direct), protocols.length, direct.captured.sources.length], [reads, 0, sources]);
  assert.equal(recoveryRow(direct.h, seeded.operationId), undefined);

  // The real route.
  let rechecks = 0;
  const recheck = async (operation) => { rechecks += 1; return operation; };
  let listingAnswer;
  const queries = [];
  const world = await admittedSessionWorld(t, { settings: { portalAutoAdvance: 'on', intentApproval: 'off' },
    appOptions: { purchaseClientNamespace: sessionProtocolClient(installedClient, { listingInputs: true, recheck }),
      listingVerifierFactory: () => ({ async verify(query) { queries.push(query); return listingAnswer; } }) } });
  const user = await world.linkBuyer();
  const committed = purchaseArgs(world.h, user.user, { jobId: 'job-recheck' });
  committed.state.protocol.commitment = { contentHash: 'c'.repeat(64) };
  const { operation, handoffToken: token } = world.h.app.services.ops.createIdempotent(committed);
  // Each of these purchases is saved with its recovery row, as `prepare` saves it.
  const rowOf = ({ id: operationId }) => saveRow(world.h, { operationId, accountId: user.accountId, wallet: user.wallet });
  rowOf(operation);
  let rowAtSource;
  world.hooks.beforeSource = () => { rowAtSource = recoveryRow(world.h, operation.id); };
  const post = () => postJson(world.h, `/portal/api/purchase/${operation.id}/auto/recheck`, { token });
  const first = await post();
  assert.equal(first.status, 200);
  assert.deepEqual([world.captured.protocols.length, world.captured.sources.length, rechecks], [1, 1, 1]);
  assert.deepEqual([rowAtSource?.state, rowAtSource?.revision], ['active', 1], 'the purchase was reserved before the session was opened');
  assert.equal(queries.length, 0, 'the recheck of a committed order is recovery and verifies no Listing');
  // The same recheck before the seller commitment: its saved Listing verifies, and the session's policy refuses it, because
  // its saved terms hash is not the hash of its saved terms.
  const early = purchaseArgs(world.h, user.user, { key: 'uncommitted', jobId: 'job-uncommitted' });
  early.state.protocol.listing = LISTING;
  early.terms.protocol.sellerAgent = SELLER_ENDPOINT;
  const uncommitted = world.h.app.services.ops.createIdempotent(early), saved = uncommitted.operation;
  rowOf(saved);
  listingAnswer = { transactable: true, checks: [], ...saved.terms.listing, seller: saved.terms.seller.claim, listing: LISTING };
  const gated = await postJson(world.h, `/portal/api/purchase/${saved.id}/auto/recheck`, { token: uncommitted.handoffToken });
  assert.deepEqual([gated.status, gated.body.error], [409, 'seller_session_policy_invalid']);
  assert.deepEqual([queries.length, queries[0].fresh], [1, true]);
  assert.deepEqual([world.captured.protocols.length, world.captured.sources.length, rechecks], [1, 1, 1], 'no recheck reached the client');
  assert.deepEqual(world.h.app.services.ops.get(user.accountId, saved.id), saved);
  await world.restart();
  const afterRestart = await post();
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.body.verification?.outcome, 'readback_only');
  assert.deepEqual([world.captured.protocols.length, world.captured.sources.length, rechecks], [1, 1, 1], 'a held purchase is only read');
  // A row being recovered refuses even while the purchase is not in the held map.
  const other = world.h.app.services.ops.createIdempotent(purchaseArgs(world.h, user.user, { key: 'recovering', jobId: 'job-recovering' }));
  rowOf(other.operation);
  createRecoveryRows({ db: world.h.app.db }).advance(other.operation.id, 'recovering', 1);
  assert.equal(world.h.app.services.purchases.status(user.accountId, other.operation.id).recoveryHeld, false, 'the purchase is not in the held map');
  const refused = await postJson(world.h, `/portal/api/purchase/${other.operation.id}/auto/recheck`, { token: other.handoffToken });
  assert.deepEqual([refused.status, refused.body.error], [409, 'recovery_held']);
  assert.deepEqual([world.captured.protocols.length, world.captured.sources.length, rechecks], [1, 1, 1]);
});

test("with the purchase path open the page's automatic recheck of a prepared purchase reaches this server's own protocol once", async (t) => {
  const rechecked = [];
  const purchaseClientNamespace = sessionProtocolClient(installedClient, { recheck: async (operation) => { rechecked.push([operation.id, recoveryRow(world.h, operation.id)?.state]); return operation; } });
  const world = await admittedSessionWorld(t, { settings: { portalAutoAdvance: 'on', intentApproval: 'off' }, appOptions: { purchaseClientNamespace } });
  const { prepared, approvalUrl } = await world.openSession(await world.linkBuyer());
  const saved = recoveryRow(world.h, prepared.id);
  assert.deepEqual([saved?.state, saved?.revision], ['active', 1], 'the purchase was saved with its row');
  const token = new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
  const { status, body } = await postJson(world.h, `/portal/api/purchase/${prepared.id}/auto/recheck`, { token });
  assert.deepEqual([status, body.error], [200, undefined]);
  assert.deepEqual(rechecked, [[prepared.id, 'active']], 'one recheck, of a purchase that was reserved first');
  assert.deepEqual(recoveryRow(world.h, prepared.id), saved, 'the recheck writes no row');
  assert.deepEqual([world.counters.sellerRequests, world.counters.walletRequests], [0, 0]);
});

// A new link of the same wallet. These imports stand here so that the lines above keep their numbers.
const { createLaneView } = await import('../src/portal/agreement-create-lane.mjs');
const { recordingClient } = await import('./helpers/switch-on-world.mjs');
const built = ({ captured }) => [captured.sources.length, captured.protocols.length, captured.services.size];
let newLinks = 0;

/** Removes `buyer`'s wallet link and links the wallet to `accountId` through the account service, with a new link challenge. */
function linkAgain(world, buyer, accountId = buyer.accountId) {
  walletLink(world, buyer).unlink();
  assert.deepEqual(world.h.app.services.accounts.linkWallet({ accountId, address: buyer.wallet, challengeId: `new-link-${++newLinks}` }), { linked: true, alreadyLinked: false });
}

test('a wallet unlinked and linked again to the same account ends its old buyer session, and the next call opens one new session', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const old = await world.openSession(buyer);
  assert.deepEqual(built(world), [1, 1, 1]);
  linkAgain(world, buyer);
  const fresh = await world.openSession(buyer);
  assert.equal(await sourceClosed(old.sourceCapability), true, "the old link's source closed");
  assert.deepEqual(built(world), [2, 2, 2], 'one new source, protocol and service');
  assert.notEqual(fresh.sourceCapability, old.sourceCapability);
  // Linking a wallet that is already linked keeps its link, so the session stays.
  assert.equal(world.h.app.services.accounts.linkWallet({ accountId: buyer.accountId, address: buyer.wallet, challengeId: 'unused' }).alreadyLinked, true);
  assert.equal((await world.openSession(buyer)).sourceCapability, fresh.sourceCapability);
  assert.deepEqual(built(world), [2, 2, 2], 'the second call reuses the new session');
  assert.equal(await sourceClosed(fresh.sourceCapability), false);
});

test('a session still being built when its wallet is unlinked and linked again answers not_found, is not published and leaves no open source', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const start = () => world.h.app.services.purchases.prepare(world.prepareArgs(buyer)).then(() => null, (error) => error);
  // The link changes while the build waits for the node.
  world.node.mode = 'gated';
  world.node.reset();
  const binding = start();
  await world.node.requested;
  linkAgain(world, buyer);
  world.node.mode = 'answer';
  world.node.release();
  assert.equal((await binding)?.code, 'not_found');
  assert.deepEqual(built(world), [0, 0, 0], 'the old build stopped after its binding');
  // The link changes while the build waits for its source, and a new session opens before the old source exists.
  const building = gate(), entered = gate();
  world.hooks.beforeSource = async () => { world.hooks.beforeSource = undefined; entered.release(); await building.promise; };
  const late = start();
  await entered.promise;
  linkAgain(world, buyer);
  const fresh = await world.openSession(buyer);
  building.release();
  assert.equal((await late)?.code, 'not_found');
  assert.equal(await sourceClosed(world.captured.sources[0].sourceCapability), true, "the old build's source closed");
  assert.equal(await sourceClosed(fresh.sourceCapability), false);
  assert.equal((await world.openSession(buyer)).sourceCapability, fresh.sourceCapability);
  assert.deepEqual(built(world), [2, 1, 1], 'only the new session has a protocol and a service');
});

test("after a new wallet link neither a status read nor the relay's lookup returns the old buyer session", async (t) => {
  const recorder = recordingClient();
  const world = await admittedSessionWorld(t, { settings: ROOM, appOptions: { purchaseClientNamespace: recorder.purchaseClientNamespace } });
  const buyer = await world.linkBuyer();
  const { ops, purchases, switchOn, clientJournal } = world.h.app.services;
  const { operation: { id: operationId } } = ops.createIdempotent(purchaseArgs(world.h, buyer.user));
  const access = { accountId: buyer.accountId, operationId, wallet: buyer.wallet };
  const transportFor = switchOn.createNativeTransportFor({ journal: clientJournal, delivery: switchOn.delivery });
  const relayRequest = () => ({ phase: 'execute', admit: () => access });
  const statusReader = () => { purchases.status(buyer.accountId, operationId); return recorder.calls.at(-1).reader; };
  const old = await world.openSession(buyer);
  const request = relayRequest();
  await transportFor(access, request);
  request.check();
  assert.equal(statusReader(), false, "the open session's service answers the status");
  linkAgain(world, buyer);
  assert.equal(statusReader(), true, 'the process reader answers the status');
  assert.throws(() => request.check(), { code: 'relay_access_denied' }, 'a relay request of the old link stops');
  await assert.rejects(transportFor(access, relayRequest()), { code: 'relay_access_denied' });
  assert.equal(await sourceCloses(old.sourceCapability), true, "the relay's lookup closed the old source");
  assert.deepEqual(built(world), [1, 1, 1], 'neither reader opened a session');
  await request.close();
});

test('a paid purchase keeps its payment hash, stage and records after a new wallet link of the same account, and another account that holds the link gets not_found', async (t) => {
  let lane;
  // The client's own lane read refuses here, because the purchase has no payment the client handed out. This one reads the
  // retained lane record from the journal the new session was given.
  const recorder = recordingClient({ session: { nativePaymentLaneRead: () => createLaneView({ journal: world.captured.protocols.at(-1).dacsProtocol.walletAgreement.journal }).get(lane) } });
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: recorder.purchaseClientNamespace } });
  const buyer = await world.linkBuyer(), other = await world.linkBuyer();
  // The session is open before the paid purchase exists: a wallet with an unresolved payment starts no new purchase.
  await world.openSession(buyer);
  const { ops, coordinates, purchases, clientJournal } = world.h.app.services;
  const args = purchaseArgs(world.h, buyer.user, { key: 'paid', jobId: 'job-paid' });
  args.state.protocol.stage = 'seller-committed';
  const { operation: { id: operationId }, handoffToken: token } = ops.createIdempotent({ ...args, status: 'broadcast_reported' });
  const txHash = 'd'.repeat(64);
  coordinates.save({ operationId, kind: 'purchase', network: args.terms.network, from: buyer.wallet, target: args.terms.seller.payee, nonceFence: 0, expectedNonce: 1, payload: {} });
  coordinates.reportHash(operationId, txHash);
  ({ lane } = await world.retainedPurchase(buyer, { seeded: { operationId, handoffToken: token } }));
  const view = () => postJson(world.h, `/portal/api/purchase/${operationId}/view`, { token });
  const laneRead = () => purchases.nativePaymentLaneRead({ operationId, token, key: 'lane' });
  const found = async () => {
    const status = purchases.status(buyer.accountId, operationId), page = await view();
    return { status: [status.operation.status, status.coordinates.reportedTxHash, status.protocol.stage],
      page: [page.status, page.body.status, page.body.evidence.reportedTxHash, page.body.evidence.protocol.stage], lane: await laneRead() };
  };
  // Every record except the link itself, the journal, and each wallet request, node write and seller request.
  const kept = async () => ({ rows: JSON.parse(databaseRows(world.h.app.db)).filter(([name]) => !['wallets', 'oidc_models'].includes(name)), journal: await clientJournal.entries(),
    effects: [world.captured.bridges.length, world.counters.walletRequests, world.counters.sellerRequests, world.node.writes.length] });
  const before = await found(), records = await kept();
  assert.deepEqual(before, { status: ['broadcast_reported', txHash, 'seller-committed'], page: [200, 'broadcast_reported', txHash, 'seller-committed'],
    lane: { stage: 'issued', nonce: 1, hash: 'ab'.repeat(32) } });
  assert.equal(recoveryRow(world.h, operationId).state, 'active');
  assert.deepEqual(records.effects, [0, 0, 0, 0]);
  linkAgain(world, buyer);
  for (let read = 0; read < 2; read += 1) assert.deepEqual(await found(), before, 'the same purchase, payment and lane record');
  assert.deepEqual(built(world), [2, 2, 2], 'the lane read opened the new session');
  assert.deepEqual(await kept(), records);

  linkAgain(world, buyer, other.accountId);
  assert.throws(() => purchases.status(other.accountId, operationId), { code: 'not_found' });
  await assert.rejects(purchases.verifyDeal({ accountId: other.accountId, operationId }), { code: 'not_found' });
  const page = await view();
  assert.deepEqual([page.status, page.body.error], [404, 'not_found']);
  await assert.rejects(laneRead(), { code: 'not_found' });
  assert.deepEqual(await kept(), records);
});
