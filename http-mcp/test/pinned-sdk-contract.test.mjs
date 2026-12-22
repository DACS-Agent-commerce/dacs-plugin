// The SDK contracts the plugin's pin must carry, read from the installed package (the archives packed from the pinned
// SDK commit), never from a source tree: the purchase factories' stop and fee ceiling inputs, the evidence recorder
// subpath and its own-delivery CREATE reader, the wallet-free node RPC endpoint check, the held transport facade's relay
// option, the Agreement challenge scope and the wallet bridge subpath.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, mkdtempSync, rmSync, statSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createRequire } from 'node:module';
import { relative, dirname, join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import * as client from '@kynesyslabs/dacs-client';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { loadConfig, ConfigError, SWITCHES } = await import('../src/config.mjs');
const { createApp } = await import('../src/app.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { loadedOn, prepareArgs, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { purchaseStore } = await import('../src/store/database.mjs');
const { PURPOSES } = await import('../src/wallet/challenges.mjs');
const { PURCHASE_SERVICE_ACTIVE, createRefusalObject, readActivationSeams } = await import('../src/sdk/activation-seams.mjs');

const ROOT_URL = import.meta.resolve('@kynesyslabs/dacs-client');
const PACKAGE_DIR = realpathSync(fileURLToPath(new URL('..', ROOT_URL)));
// A file of the installed client beside its root entry, by URL.
const installedFile = (path) => new URL(`./${path}`, ROOT_URL);
const installedText = (path) => readFileSync(installedFile(path), 'utf8');
const insidePackage = (url) => realpathSync(fileURLToPath(url)).startsWith(`${PACKAGE_DIR}/`);

const POSITIVE_OS = /^[1-9][0-9]*$/;
const admission = () => ({ binding: {}, currentLocal: () => ({}) });
const feeReader = { getTransactionFees: async () => { throw new Error('construction reads no fee'); } };
const syncStop = () => false;
const asyncStop = async () => false;
const constructionCode = (factory, options) => {
  try {
    factory({ admission: admission(), ...options });
  } catch (error) {
    return error.message;
  }
  return 'constructed';
};
const DELIVERY_A = '01HZX5V7M8N9P0Q1R2S3T4V5W6';
const DELIVERY_B = '01HZX5V7M8N9P0Q1R2S3T4V5W7';
const signedCreate = (jobId) => ({ signedTransaction: { signature: { type: 'ed25519', data: 'c2ln' },
  content: { type: 'storageProgram', data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', data: { jobId }, metadata: { artifactBinding: { jobId } } }] } } });

/** A durable wallet journal double over `entries`, counting every call by member name. */
function countingJournal(entries) {
  const calls = { get: 0, entries: 0, withWalletLock: 0, appendUnderLock: 0 };
  const map = new Map(entries);
  return {
    calls,
    get: async (key) => { calls.get += 1; return map.get(key); },
    entries: async () => { calls.entries += 1; return [...map.entries()]; },
    withWalletLock: async (_lane, work) => { calls.withWalletLock += 1; return work(); },
    appendUnderLock: async (_lane, key, value) => { calls.appendUnderLock += 1; map.set(key, value); },
  };
}

test('the pinned client exposes the stop, fee ceiling and evidence recorder purchase contracts', async () => {
  // The single paid-write fee ceiling: the fee-only 18 DEM contract, exported at the client root.
  assert.notEqual(client.PAID_WRITE_FEE_CEILING_OS, '50000000000', 'the pin carries the old 50 DEM amount-plus-fee ceiling, not the fee-only one');
  assert.equal(client.PAID_WRITE_FEE_CEILING_OS, '18000000000', 'the pinned client root must export the fee-only 18 DEM ceiling');
  assert.match(client.PAID_WRITE_FEE_CEILING_OS, POSITIVE_OS);
  const ceiling = { feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, chain: feeReader };

  assert.equal(constructionCode(client.createProtocolPurchases, { ...ceiling, stopped: syncStop, store: client.createSqlitePurchaseStore(),
    dacsProtocol: { sellerEndpoint: () => 'https://seller.example.invalid/' } }), 'sellerEndpoint is no longer accepted');
  for (const factory of [client.createPurchaseService, client.createProtocolPurchases]) {
    assert.equal(typeof factory, 'function');
    // The construction refusals, in their order: stop, then passive-only, then the fee ceiling and its reader.
    assert.equal(constructionCode(factory, { stopped: asyncStop, passiveOnly: 'yes' }), 'stop_seam_invalid', factory.name);
    assert.equal(constructionCode(factory, { stopped: 'not a function' }), 'stop_seam_invalid');
    assert.equal(constructionCode(factory, { stopped: syncStop, passiveOnly: 'yes' }), 'passive_only_invalid');
    assert.equal(constructionCode(factory, { stopped: syncStop }), 'fee_ceiling_required');
    for (const feeCeilingOs of [undefined, '0', '-1', '1.5', '018000000000', 18000000000]) {
      assert.equal(constructionCode(factory, { stopped: syncStop, ...ceiling, feeCeilingOs }), 'fee_ceiling_required', String(feeCeilingOs));
    }
    for (const chain of [undefined, null, {}, { getTransactionFees: 'no' }]) {
      assert.equal(constructionCode(factory, { stopped: syncStop, ...ceiling, chain }), 'fee_ceiling_required', JSON.stringify(chain));
    }
    // With the installed ceiling and a fee reader the construction gate passes; what refuses next is the factory's own input check.
    assert.ok(!['stop_seam_invalid', 'passive_only_invalid', 'fee_ceiling_required'].includes(constructionCode(factory, { stopped: syncStop, ...ceiling })));
    // Passive-only construction takes no ceiling.
    assert.notEqual(constructionCode(factory, { stopped: syncStop, passiveOnly: true }), 'fee_ceiling_required');
  }

  // The evidence recorder comes from its package subpath only; the root has none.
  assert.equal(client.createPurchaseEvidenceRecorder, undefined, 'no root recorder fallback');
  const recorderUrl = import.meta.resolve('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  assert.ok(insidePackage(recorderUrl), recorderUrl);
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  assert.deepEqual(Object.keys(recorderNamespace), ['createPurchaseEvidenceRecorder']);

  // The own-delivery CREATE reader: one input member, a frozen snapshot, only this delivery's signed CREATEs.
  const journal = countingJournal([
    [`wallet/creates/${DELIVERY_A}`, signedCreate(DELIVERY_A)],
    [`wallet/creates/${DELIVERY_B}`, signedCreate(DELIVERY_B)],
    [`wallet/creates/${DELIVERY_A}/unsigned`, { ...signedCreate(DELIVERY_A), signedTransaction: { ...signedCreate(DELIVERY_A).signedTransaction, signature: null } }],
  ]);
  const recorder = recorderNamespace.createPurchaseEvidenceRecorder({ admission: admission(), journal });
  // The test stands in for the delivery route, which authenticates DELIVERY_A before reading.
  const snapshot = await recorder.openRetainedCreateJournal({ deliveryId: DELIVERY_A });
  assert.ok(Object.isFrozen(snapshot));
  assert.deepEqual(Object.keys(snapshot), ['deliveryId', 'records']);
  assert.equal(snapshot.deliveryId, DELIVERY_A);
  assert.deepEqual(snapshot.records, [[`wallet/creates/${DELIVERY_A}`, signedCreate(DELIVERY_A)]], 'only the delivery\'s own signed CREATE, not another delivery\'s under the same prefix');
  for (const name of Object.keys(journal.calls)) journal.calls[name] = 0;
  await assert.rejects(recorder.openRetainedCreateJournal({ deliveryId: DELIVERY_A, laneKey: `purchase-evidence/${DELIVERY_A}` }),
    (error) => error instanceof TypeError && error.message === 'reader_input_invalid');
  assert.deepEqual(journal.calls, { get: 0, entries: 0, withWalletLock: 0, appendUnderLock: 0 }, 'refused before any journal read');
});

test('the pinned client exposes the wallet-free node RPC endpoint check', async () => {
  const url = import.meta.resolve('@kynesyslabs/dacs-client/rpc-endpoint');
  assert.ok(insidePackage(url), url);
  const endpoint = await import('@kynesyslabs/dacs-client/rpc-endpoint');
  assert.deepEqual(Object.keys(endpoint), ['assertNodeRpcEndpoint']);
  const chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  assert.equal(endpoint.assertNodeRpcEndpoint({ rpcUrl: 'https://h/', network: 'testnet', chainIdentity }), 'https://h/');
  for (const input of [{ rpcUrl: 'https://h', network: 'testnet', chainIdentity }, { rpcUrl: 'http://h/', network: 'testnet' },
    { rpcUrl: 'http://h/', network: 'testnet', chainIdentity: 'ab'.repeat(32) }, { rpcUrl: 'http://h/', network: 'demos-testnet', chainIdentity }]) {
    assert.throws(() => endpoint.assertNodeRpcEndpoint(input), (error) => error.name === 'NetworkBindingError' && error.code === 'rpc_endpoint_invalid', JSON.stringify(input));
  }
});

test('the pinned client\'s held transport facade takes the relay authorization option', async () => {
  const nodeWallet = await import('@kynesyslabs/dacs-client/node-wallet');
  assert.equal(typeof nodeWallet.createHeldTransportFacade, 'function');
  const source = installedText('wallet/held-transport-facade.mjs');
  const start = source.indexOf('export function createHeldTransportFacade');
  assert.ok(start >= 0);
  const end = source.indexOf('export ', start + 1);
  const body = source.slice(start, end < 0 ? undefined : end);
  assert.match(body, /rpc\(body, headers, relayOptions\)/);
  assert.match(body, /relay_authorization_nested/);
  const { relayPassContext } = await import(installedFile('wallet/pass-context.mjs'));
  assert.ok(relayPassContext({ currentAuthorization: () => true }));
  for (const options of [{}, { currentAuthorization: () => true, extra: 1 }]) {
    assert.throws(() => relayPassContext(options), (error) => error instanceof TypeError && error.message === 'relay_authorization_invalid', JSON.stringify(Object.keys(options)));
  }
});

test('the pinned client keeps the Agreement challenge scope with its ten members', async () => {
  const { agreementChallengeScope } = await import(installedFile('dacs/agreement-context-consumer.mjs'));
  const operation = { terms: { buyer: { wallet: `0x${'1'.repeat(64)}` }, protocol: { jobId: DELIVERY_A }, seller: { claim: 'did:demos:agent:seller', payee: `0x${'2'.repeat(64)}` },
    listing: { listingId: 'fixture-report', version: 1, contentHash: 'c'.repeat(64) }, price: { amountOs: '1000', currency: 'DEM' } } };
  const scope = agreementChallengeScope({ operation, buyer: 'did:demos:agent:buyer', generatedAt: 1234 });
  assert.deepEqual(Object.keys(scope).sort(), ['buyer', 'generatedAt', 'jobId', 'listingPin', 'payee', 'price', 'rail', 'seller', 'source', 'wallet']);
  assert.equal(scope.generatedAt, 1234);
  assert.match(installedText('dacs/protocol-purchases.mjs'), /sessionDelegation: delegation, challengeScope/);
});

test('the installed wallet bridge subpath resolves from the SDK archive and exports only the bridge factory', async () => {
  const url = import.meta.resolve('@kynesyslabs/dacs-client/purchase/wallet-bridge');
  assert.ok(insidePackage(url), `${url} lies inside the installed client package`);
  assert.match(PACKAGE_DIR, /\/node_modules\/@kynesyslabs\/dacs-client$/, 'the client is installed from its archive, not linked to a source tree');
  const bridge = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
  assert.deepEqual(Object.keys(bridge), ['createPurchaseWalletBridge']);
  assert.equal(typeof bridge.createPurchaseWalletBridge, 'function');
});

test('the installed client supplies the buyer protocol inputs entry from its own archive', async () => {
  const url = import.meta.resolve('@kynesyslabs/dacs-client/host/buyer-protocol-inputs');
  assert.ok(insidePackage(url));
  assert.match(PACKAGE_DIR, /\/node_modules\/@kynesyslabs\/dacs-client$/);
  assert.equal(typeof (await import(url)).createBuyerProtocolInputs, 'function');
});

test('a passive-only purchase service from the installed client has the six passive readers and performs no purchase action', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const { db, services } = h.app;
  const before = databaseRows(db);
  const options = { ...services, db, config: h.config, store: purchaseStore, purposes: PURPOSES,
    admission: admission(), stopped: syncStop, passiveOnly: true };
  const protocol = client.createProtocolPurchases(options);
  const service = client.createPurchaseService({ ...options, protocol });
  assert.equal(service.actionsAdmitted, true);
  for (const name of ['status', 'portalOperation', 'portalEvidence', 'planRunning', 'verifyDeal', 'nativePaymentLaneRead']) {
    assert.equal(typeof service[name], 'function', name);
  }
  for (const name of PURCHASE_SERVICE_ACTIVE) assert.equal(service[name], undefined, name);
  assert.equal(databaseRows(db), before);
});

test('each fixed SDK part refuses by its plain label when omitted', async (t) => {
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  const bridgeNamespace = await import('@kynesyslabs/dacs-client/purchase/wallet-bridge');
  const options = { recorderNamespace, bridgeNamespace };
  assert.deepEqual(readActivationSeams(client, options).missing, []);
  for (const [part, name, root, namespaces] of [
    ['fee ceiling', 'PAID_WRITE_FEE_CEILING_OS', {}, options],
    ['evidence-recorder', 'createPurchaseEvidenceRecorder', client, { bridgeNamespace }],
    ['wallet bridge', 'createPurchaseWalletBridge', client, { recorderNamespace, bridgeNamespace: null }],
  ]) {
    const { missing } = readActivationSeams(root, namespaces);
    assert.deepEqual(missing, [{ part, name }]);
    const refusal = createRefusalObject({ passive: ['status'], active: [], missing: missing[0] });
    assert.throws(() => refusal.status(), { code: 'not_configured', message: `sdk_part_missing: ${part} ${name}` });
  }

  const dir = mkdtempSync(join(tmpdir(), 'purchase-parts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { DACS_PUBLIC_ORIGIN: 'https://plugin.example', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(32),
    DACS_DATA_DIR: dir, DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: 'https://node.chain.invalid', DACS_CHAIN_NETWORK: 'demos-testnet' };
  const withoutCeiling = { ...client };
  delete withoutCeiling.PAID_WRITE_FEE_CEILING_OS;
  const feeError = { code: 'sdk_part_missing', message: 'sdk_part_missing: fee ceiling PAID_WRITE_FEE_CEILING_OS' };
  assert.throws(() => loadConfig(env, { clientNamespace: withoutCeiling, recorderNamespace }), feeError);
  for (const value of ['0', '18 DEM', 18, null, '-1', '01', '1.5', 18000000000, '', '18e9', ' 18', '18 ', undefined, {}, true]) {
    const clientNamespace = { ...client, PAID_WRITE_FEE_CEILING_OS: value };
    assert.throws(() => loadConfig(env, { clientNamespace, recorderNamespace }), feeError);
    assert.throws(() => loadConfig(env, { clientNamespace }), feeError, 'the fee check comes first');
  }
  for (const recorder of [null, {}, { createPurchaseEvidenceRecorder: true }]) {
    assert.throws(() => loadConfig(env, { recorderNamespace: recorder }),
      { code: 'sdk_part_missing', message: 'sdk_part_missing: evidence-recorder createPurchaseEvidenceRecorder' });
  }
  const config = loadConfig(env, { recorderNamespace });
  for (const [purchaseClientNamespace, walletBridgeNamespace] of [
    [client, null], [client, {}], [client, { createPurchaseWalletBridge: true }], [{ ...client, ...bridgeNamespace }, {}],
  ]) {
    await assert.rejects(createApp({ config, recorderNamespace, purchaseClientNamespace, walletBridgeNamespace }),
      error => error instanceof ConfigError && error.code === 'wallet_bridge_unavailable' && error.message.includes('createPurchaseWalletBridge'));
    assert.deepEqual(readdirSync(dir), [], 'no database file');
  }
});

async function handoffWorld(t, fee) {
  const identity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
  const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
  const reads = { authority: 0, fee: 0, domain: 0, nonce: 0, balance: 0, verify: 0, effects: 0 };
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async scope => {
    reads.authority++;
    return { local: { ...scope.local }, chainIdentity: identity, provenance: 'TEST-authority-1', sessionId: scope.sessionId, participants: [] };
  } });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(client.PURCHASE_STATE_SCHEMA);
  const now = Date.now, buyer = '0x' + '1'.repeat(64), payee = '0x' + '2'.repeat(64);
  const origin = 'https://portal.example.invalid', purpose = 'TEST-approve';
  const store = client.createSqlitePurchaseStore();
  const accounts = client.createLocalPurchaseAccount({ db, store, wallet: buyer, now });
  const ops = client.createPurchaseOperations({ db, store, now, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86400000 });
  const coordinates = client.createCoordinateStore({ db, now });
  const challenges = client.createPurchaseChallenges({ db, store, now, origin, purpose, ttlMs: 300000 });
  const { accountId } = accounts;
  const seller = { claim: 'did:demos:agent:' + payee.slice(2), payee }, price = { amount: '19', amountOs: '19000000000' };
  const listing = { listingId: 'TEST-listing', version: 1, contentHash: 'a'.repeat(64) };
  const network = 'testnet', rail = 'demos-native:DEM', domain = { network, rail, mode: 'public-chain-read', chainIdentity: identity };
  const terms = { buyer: { accountId, wallet: buyer }, seller, price, listing, network, rail, domain };
  const { operation, handoffToken } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: 'TEST-fee', request: {}, status: 'approved',
    terms, termsHash: 'b'.repeat(64), state: { protocol: {} }, expiresAt: new Date(now() + 3600000).toISOString() });
  const trap = () => { reads.effects++; assert.fail('unexpected external effect'); };
  const fetchTrap = t.mock.method(globalThis, 'fetch', trap);
  const chain = { network, pinnedIdentity: identity, signTransaction: trap, confirmTx: trap, broadcastTx: trap, broadcastTransaction: trap,
    async getTransactionFees() { reads.fee++; return fee; },
    async networkIdentity() { reads.domain++; return { identity, mode: domain.mode }; },
    async getAddressBalance(address) { reads.balance++; assert.equal(address, buyer); return 100000000000n; },
    async getAddressNonce(address) { reads.nonce++; assert.equal(address, buyer); return 6; } };
  const verifier = { async verify(input) {
    reads.verify++;
    assert.deepEqual(input, { listingId: listing.listingId, version: 1, seller: seller.claim, purchaseId: operation.id, fresh: true });
    return { transactable: true, contentHash: listing.contentHash, price, payee, checks: [], evidence: { chainMode: domain.mode } };
  } };
  const service = client.createPurchaseService({ db, store, ops, accounts, coordinates, challenges, now, admission: { binding, currentLocal: () => ({ ...local }) },
    stopped: syncStop, chain, verifier, protocol: null, config: { demAmountEncoding: 'os-string', publicOrigin: origin },
    purposes: { APPROVE_PURCHASE: purpose }, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
  const snapshot = () => ['accounts', 'challenges', 'operations', 'operation_events', 'approvals', 'write_coordinates', 'wallet_nonce_consumptions']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const status = () => ops.get(accountId, operation.id).status, saved = () => coordinates.get(operation.id);
  assert.equal(status(), 'approved');
  assert.equal(saved(), null);
  assert.equal(client.PAID_WRITE_FEE_CEILING_OS, '18000000000');
  reads.authority = 0;
  return { restore: () => fetchTrap.mock.restore(), reads, buyer, payee, status, saved, snapshot, admitted: service.actionsAdmitted,
    handoff: () => service.prepareHandoff({ operationId: operation.id, token: handoffToken }) };
}

test('the final admitted pin exposes one 18 DEM fee ceiling to both purchase factories', async t => {
  const entry = createRequire(import.meta.url).resolve('@kynesyslabs/dacs-client');
  const file = realpathSync(join(dirname(entry), 'dacs/purchase-admission-state.mjs'));
  const path = relative(realpathSync(new URL('../node_modules/@kynesyslabs/dacs-client', import.meta.url)), file);
  assert.ok(!path.startsWith('..') && !isAbsolute(path) && statSync(file).isFile());
  assert.deepEqual(readFileSync(file, 'utf8').split('\n').filter(line => line.includes('PURCHASE_ADMISSION')),
    ["export const PURCHASE_ADMISSION = 'testnet-tp1';"]);
  const built = [];
  const purchaseClientNamespace = { ...client };
  for (const name of ['createPurchaseService', 'createProtocolPurchases']) {
    purchaseClientNamespace[name] = options => { built.push([name, options]); return client[name](options); };
  }
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  const h = await startHarness({ configure: loadedOn(), fetchImpl: routedFetch(tp1Node()), appOptions: { purchaseClientNamespace, recorderNamespace } });
  t.after(() => h.close());
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, await linkedUser(h))), { code: 'dacs_protocol_unavailable' });
  assert.deepEqual(built.map(([name]) => name).sort(), ['createProtocolPurchases', 'createPurchaseService']);
  for (const [, options] of built) {
    assert.equal(options.feeCeilingOs, client.PAID_WRITE_FEE_CEILING_OS);
    assert.equal(options.stopped, built[0][1].stopped);
    assert.equal(options.stopped(), false);
    assert.equal(options.chain, h.app.services.chain);
    assert.equal(typeof options.chain.getTransactionFees, 'function');
  }
  assert.equal((await handoffWorld(t, 18000000000n)).admitted, true);
});

test('a paid write whose item price is over 18 DEM passes the fee guard and a network fee over 18 DEM refuses before any effect', async t => {
  await t.test('through the installed public purchase factory a paid write at exactly the fee ceiling passes the fee guard, and one OS over it, or a whole fee above it with the network part within it, is refused with write-fee-cap', async t => {
    for (const fee of [18000000000n, 18000000001n, 20000000000n]) {
      const w = await handoffWorld(t, fee);
      assert.equal(w.admitted, true);
      const before = w.snapshot();
      const allowed = Number(fee === 18000000000n);
      if (allowed) {
        const result = await w.handoff();
        assert.equal(result.expectedNonce, 7);
        assert.equal(result.payload.signature, null);
        assert.partialDeepStrictEqual(result.payload.content, { from: w.buyer, to: w.payee, amount: '19000000000', nonce: 7 });
        assert.equal(result.operation.status, 'payment_handoff');
        assert.equal(w.status(), 'payment_handoff');
        assert.deepEqual(w.snapshot()[3].slice(before[3].length).map(row => row.type), ['payment_handoff']);
        assert.partialDeepStrictEqual(w.saved(), { payload: result.payload, kind: 'dem-transfer', target: w.payee, amountOs: '19000000000', nonceFence: 6, expectedNonce: 7 });
      } else {
        await assert.rejects(w.handoff(), e => e instanceof client.OperationError && e.code === 'write-fee-cap' && e.cause === undefined);
        assert.deepEqual(w.snapshot(), before);
        assert.equal(w.status(), 'approved');
        assert.equal(w.saved(), null);
      }
      w.restore();
      assert.deepEqual(w.reads, { authority: 1, fee: 1, domain: allowed, nonce: allowed, balance: 0, verify: allowed, effects: 0 });
    }
  });
});

test('the admitted pin keeps the paid path unmounted with the shipped switch off', async t => {
  const setting = SWITCHES.find(s => s.env === 'DACS_SDK_PURCHASES');
  assert.deepEqual([setting.default, setting.deployValue], ['off', 'off']);
  const calls = [];
  const trap = () => { calls.push('purchase'); assert.fail('unexpected SDK effect'); };
  const h = await startHarness({ appOptions: { purchaseClientNamespace: { ...client, createPurchaseService: trap, createProtocolPurchases: trap } } });
  t.after(() => h.close());
  assert.equal(h.config.sdkPurchases, 'off');
  assert.equal(h.app.services.switchOn, null);
  const challenge = await fetch(h.origin + '/portal/api/purchase/missing/agreement-create/challenge', { method: 'POST' });
  assert.equal(challenge.status, 404);
  await assert.rejects(h.app.services.purchases.prepare({}), { code: 'sdk_purchases_off' });
  for (const extra of ['confirmTx', 'broadcastTx']) {
    const reply = await fetch(h.origin + client.DEVNET_NATIVE_RPC_PATH, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'execute', params: [{ extra, data: {} }] }) });
    assert.equal(reply.status, 404);
  }
  assert.deepEqual(calls, []);
});

test('the installed client package exports the keyless signed relay transport from its root and its wallet subpath', async () => {
  assert.equal(typeof client.createKeylessSignedRelayTransport, 'function');
  const nodeWallet = await import('@kynesyslabs/dacs-client/node-wallet');
  assert.equal(client.createKeylessSignedRelayTransport, nodeWallet.createKeylessSignedRelayTransport);
});
