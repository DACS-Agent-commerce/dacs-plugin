// The SDK contracts the plugin's pin must carry, read from the installed package (the archives packed from the pinned
// SDK commit), never from a source tree: the purchase factories' stop and fee ceiling inputs, the evidence recorder
// subpath and its own-delivery CREATE reader, the wallet-free node RPC endpoint check, the held transport facade's relay
// option, the Agreement challenge scope and the wallet bridge subpath.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import * as client from '@kynesyslabs/dacs-client';
import { loadConfig, ConfigError } from '../src/config.mjs';
import { createApp } from '../src/app.mjs';
import { createRefusalObject, readActivationSeams } from '../src/sdk/activation-seams.mjs';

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
  const session = installedText('wallet/node-wallet-session.mjs');
  const facade = session.slice(session.indexOf('export function createHeldTransportFacade'));
  assert.ok(facade.length < session.length, 'the installed session file declares the held facade');
  const body = facade.slice(0, facade.indexOf('\nexport ', 1));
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

test('each fixed SDK part refuses by its plain label when omitted', async t => {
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
    DACS_DATA_DIR: dir, DACS_SDK_PURCHASES: 'on', DACS_CHAIN_RPC_URL: 'https://node.chain.invalid', DACS_CHAIN_NETWORK: 'demos-testnet' };
  const withoutCeiling = { ...client };
  delete withoutCeiling.PAID_WRITE_FEE_CEILING_OS;
  const feeError = { code: 'fee_ceiling_required', message: /^fee_ceiling_required: fee ceiling PAID_WRITE_FEE_CEILING_OS/ };
  assert.throws(() => loadConfig(env, { clientNamespace: withoutCeiling, recorderNamespace }), feeError);
  for (const value of ['0', '18 DEM', 18, null, '-1', '01', '1.5', 18000000000, '18e9']) {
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
