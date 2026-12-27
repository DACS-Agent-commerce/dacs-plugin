// The SDK contracts the plugin's pin must carry, read from the installed package (the archives packed from the pinned
// SDK commit), never from a source tree: the purchase factories' stop and fee ceiling inputs, the evidence recorder
// subpath and its own-delivery CREATE reader, the wallet-free node RPC endpoint check, the held transport facade's relay
// option, the Agreement challenge scope and the wallet bridge subpath.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, mkdtempSync, rmSync, statSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createRequire } from 'node:module';
import { relative, dirname, join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import * as client from '@kynesyslabs/dacs-client';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { loadConfig, ConfigError, SWITCHES } = await import('../src/config.mjs');
const { createApp } = await import('../src/app.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { openInstalledPurchases } = await import('./helpers/installed-purchases.mjs');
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
  const { PAID_WRITE_FEE_CEILING_OS: ceiling, ...withoutFeeCeiling } = client;
  assert.equal(typeof ceiling, 'string');
  for (const [part, name, root, namespaces] of [
    ['fee ceiling', 'PAID_WRITE_FEE_CEILING_OS', withoutFeeCeiling, options],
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
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, await linkedUser(h))), { code: 'listing_not_transactable' });
  assert.deepEqual(built.map(([name]) => name).sort(), ['createProtocolPurchases', 'createPurchaseService']);
  for (const [, options] of built) {
    assert.equal(options.feeCeilingOs, client.PAID_WRITE_FEE_CEILING_OS);
    assert.equal(options.stopped, built[0][1].stopped);
    assert.equal(options.stopped(), false);
    assert.equal(options.chain, built[0][1].chain, "the session's one chain reader");
    assert.notEqual(options.chain, h.app.services.chain, "not the process's shared reader");
    for (const name of ['network', 'rpcOrigin', 'pinnedIdentity']) assert.equal(options.chain[name], h.app.services.chain[name], name);
    assert.equal(typeof options.chain.getTransactionFees, 'function');
  }
  assert.equal((await openInstalledPurchases(t)).opened.service.actionsAdmitted, true);
});

// The buyer's own limits for a price above 18 DEM and the highest network fee the client accepts.
const WIDE_LIMITS = { receiptFeeCeilings: { payFeeCeilingOs: '18000000000', anchorFeeCeilingOs: '1000000000' }, buyerMandateCapOs: '60000000000' };
// The broadcasts the held transport has sent to its node.
const sends = ({ node }) => node.reads.filter(name => name === 'broadcastTx').length;

test('a paid write whose item price is over 18 DEM passes the fee guard and fees over the purchase total refuse before any effect', async t => {
  await t.test('through the installed public purchase factory a payment at exactly the remaining purchase limit passes, and one OS over it or a payment using the whole limit after CREATE is refused with write-fee-cap', async t => {
    const w = await openInstalledPurchases(t, { price: '19', limits: WIDE_LIMITS }), { purchase, opened, calls } = w, saved = () => opened.coordinates.get(purchase.id);
    const handoff = () => opened.service.prepareHandoff({ operationId: purchase.id, token: purchase.token }), effects = () => [w.page.sent.length, w.wallets.length, w.sellerRequests.length, sends(w)];
    const isFeeRefusal = error => error instanceof client.OperationError && error.code === 'write-fee-cap' && error.cause === undefined;
    await purchase.submit();
    w.fees.networkFeeOs = 20000000000n;
    await assert.rejects(purchase.approve(), isFeeRefusal);
    const rows = databaseRows(opened.db), before = effects();
    // The signed CREATE spent 3 DEM on storage, 1 on gas and 1 each on network and RPC fees.
    const remaining = client.paymentFeeCeilingOs(purchase.read(), client.PAID_WRITE_FEE_CEILING_OS);
    assert.equal(remaining, '12000000000');
    for (const fee of [BigInt(remaining) + 1n, 18000000000n, 18000000001n, 20000000000n]) {
      w.fees.networkFeeOs = fee;
      calls.length = 0;
      await assert.rejects(handoff(), isFeeRefusal);
      assert.deepEqual(calls, ['getTransactionFees']);
      assert.equal(databaseRows(opened.db), rows);
      assert.equal(purchase.status(), 'approved');
      assert.equal(saved(), null);
    }
    w.fees.networkFeeOs = BigInt(remaining);
    calls.length = 0;
    const result = await handoff(), { wallet } = purchase.read().terms.buyer, { payee } = purchase.read().terms.seller;
    assert.deepEqual(calls, ['getTransactionFees', 'verify', 'networkIdentity', 'getAddressNonce', 'verify']);
    assert.equal(result.expectedNonce, 2);
    assert.equal(result.payload.signature, null);
    assert.partialDeepStrictEqual(result.payload.content, { from: wallet, to: payee, amount: '19000000000', nonce: 2 });
    assert.equal(result.operation.status, 'payment_handoff');
    assert.equal(purchase.status(), 'payment_handoff');
    assert.equal(purchase.history('payment_handoff').length, 1);
    assert.partialDeepStrictEqual(saved(), { payload: result.payload, kind: 'dem-transfer', target: payee, amountOs: '19000000000', nonceFence: 1, expectedNonce: 2 });
    assert.deepEqual(effects(), before);
    const again = await handoff();
    assert.deepEqual([again.payload, again.refused], [null, 'native_payment_already_issued']);
    assert.equal(purchase.history('payment_handoff').length, 1);
    assert.deepEqual(calls, ['getTransactionFees', 'verify', 'networkIdentity', 'getAddressNonce', 'verify']);
    assert.deepEqual(effects(), before);
  });
});

test('the final listing read after the nonce checks the price before handing out a payment', async t => {
  const w = await openInstalledPurchases(t, { price: '1' }), { purchase, opened, calls } = w;
  await purchase.submit();
  const { price } = opened, changed = { ...price, amount: '2', amountOs: '2000000000' };
  const effects = () => [w.page.sent.length, w.wallets.length, w.sellerRequests.length, sends(w)], before = effects();
  // The verifier records its call before reading the price.
  Object.defineProperty(opened, 'price', { get: () => calls.at(-2) === 'getAddressNonce' ? changed : price });
  calls.length = 0;
  const answer = await purchase.approve();
  assert.deepEqual(calls, ['verify', 'networkIdentity', 'getTransactionFees', 'verify', 'networkIdentity', 'getAddressNonce', 'verify']);
  assert.deepEqual([answer.payload, purchase.status(), opened.coordinates.get(purchase.id)], [null, 'terms_changed', null]);
  assert.deepEqual(purchase.history('payment_handoff'), []);
  assert.deepEqual(effects(), before);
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
