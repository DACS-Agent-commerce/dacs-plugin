// The enabled server start (src/sdk/enabled-bin-startup.mjs): what createEnabledApp hands createApp, the refusals before
// any node connection exists, the release of the one connection when createApp refuses, and the bin's failure lines.
// The client-call counting hook is registered before any plugin module loads, so every module below sees its wrappers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countClientCalls } from './helpers/count-client-calls.mjs';

const calls = countClientCalls();
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const installedClient = await import('@kynesyslabs/dacs-client');
const { DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH, OperationError } = installedClient;
const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
const { ConfigError, loadConfig } = await import('../src/config.mjs');
const { createApp } = await import('../src/app.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { prepareSwitchOnOwner } = await import('../src/sdk/switch-on.mjs');
const { Tp1RecordCopyDrift } = await import('../src/tp1-record-copy.mjs');
const { createEnabledApp, startupFailure } = await import('../src/sdk/enabled-bin-startup.mjs');
const { FIXTURE_CHAIN, NODE_ORIGIN, TRANSPORT_AUTHORITY, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');

const ROOT = `${NODE_ORIGIN}/`;
const logger = createLogger({ level: 'error', sink: () => {} });
const PREFLIGHT_NAMES = ['fee_ceiling_required', 'invalid_configuration', 'wallet_bridge_unavailable'];

function scratchDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'enabled-app-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** The real loadConfig result with SDK purchases on over NODE_ORIGIN, in its own data directory. */
const enabledConfig = (t, origin = 'http://127.0.0.1:9', env = {}) => loadConfig({ DACS_PUBLIC_ORIGIN: origin, DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64),
  DACS_DATA_DIR: scratchDir(t), DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: NODE_ORIGIN, DACS_CHAIN_NETWORK: 'demos-testnet',
  DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY, ...env }, { recorderNamespace });

/** Wraps `fn` so that `seen` lists the argument object of each call. */
function counted(fn, seen) {
  return (options) => {
    seen.push(options);
    return fn(options);
  };
}

const isClosed = (owner) => {
  try {
    owner.currentLocal();
    return false;
  } catch (error) {
    return error.code === 'transport_closed';
  }
};

const localBindingInvalid = (error) => error instanceof OperationError && error.code === 'tp1_local_binding_invalid';

test('createEnabledApp hands one checked endpoint, one prepared owner and the same config and recorder namespace to createApp', async (t) => {
  // (a) The bin's path: one endpoint check, one owner, one createApp call with the same objects.
  const config = enabledConfig(t);
  const node = tp1Node();
  const fetchImpl = routedFetch(node);
  const [prepared, handles, built] = [[], [], []];
  const prepare = (options) => {
    prepared.push(options);
    const handle = prepareSwitchOnOwner(options);
    handles.push(handle);
    return handle;
  };
  const [checksBefore, ownersBefore] = [calls.endpointChecks.length, calls.owners.length];
  const { close, services } = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner: prepare, createApp: counted(createApp, built), logger, fetchImpl });
  assert.deepEqual(calls.endpointChecks.slice(checksBefore), [{ rpcUrl: ROOT, network: 'testnet', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }]);
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].config, config);
  assert.equal(prepared[0].fetchImpl, fetchImpl);
  const owners = calls.owners.slice(ownersBefore);
  assert.equal(owners.length, 1, 'one node connection');
  assert.deepEqual(Object.keys(owners[0].options).sort(), ['endpoint', 'fetchImpl', 'transportAuthority']);
  assert.equal(owners[0].options.endpoint, ROOT);
  assert.equal(built.length, 1);
  const [options] = built;
  assert.deepEqual(Object.keys(options).sort(), ['config', 'fetchImpl', 'logger', 'preparedOwner', 'recorderNamespace', 'tp1Relay']);
  assert.equal(options.config, config);
  assert.equal(options.recorderNamespace, recorderNamespace);
  assert.equal(options.logger, logger);
  assert.equal(options.fetchImpl, fetchImpl);
  assert.equal(options.preparedOwner, handles[0]);
  assert.equal(options.tp1Relay, null);
  assert.equal(services.switchOn.startupResult.ok, true);
  assert.equal(isClosed(owners[0].owner), false);
  await close();
  assert.equal(isClosed(owners[0].owner), true, 'close() closes the one connection');

  // (b) Refusals before any connection exists: the endpoint, a missing chain and a missing transport authority.
  const refused = [{ chain: { ...config.chain, rpcUrl: 'http://node.chain.invalid' } }, { chain: { ...config.chain, rpcUrl: 'https://buyer:pw@node.chain.invalid' } },
    { chain: null }, { tp1TransportAuthority: null }];
  for (const change of refused) {
    const [ownersAt, builtAt] = [calls.owners.length, built.length];
    await assert.rejects(createEnabledApp({ config: { ...config, ...change }, recorderNamespace, prepareSwitchOnOwner, createApp: counted(createApp, built), logger, fetchImpl }),
      localBindingInvalid, JSON.stringify(change));
    assert.equal(calls.owners.length, ownersAt, `${JSON.stringify(change)}: no connection`);
    assert.equal(built.length, builtAt, `${JSON.stringify(change)}: createApp is not called`);
  }

  // (c) Regression coverage of the use-or-release rule: a handle prepared for another config object is released and a
  // fresh connection is opened, so two exist in total. The bin's path above never reaches it.
  const ownersAt = calls.owners.length;
  const handle = prepareSwitchOnOwner({ config: { ...config }, fetchImpl });
  const app = await createApp({ config, preparedOwner: handle, logger, fetchImpl, recorderNamespace });
  t.after(() => app.close());
  const [foreign, fresh] = calls.owners.slice(ownersAt);
  assert.equal(calls.owners.length - ownersAt, 2);
  assert.equal(isClosed(foreign.owner), true, 'the handle for another config is released');
  assert.equal(isClosed(fresh.owner), false, 'the app runs on its own connection');
});

test('startup failures print their own line and exit status, and an unknown failure is rethrown', () => {
  const mismatch = Object.assign(new Error('purchase state schema mismatch: signed_relay_grants differs'), {
    code: 'purchase_state_schema_mismatch',
  });
  assert.equal(startupFailure(mismatch), 'startup error: ' + mismatch.message);
  assert.equal(startupFailure(new ConfigError('DACS_PUBLIC_ORIGIN is required')), 'configuration error: DACS_PUBLIC_ORIGIN is required');
  for (const name of PREFLIGHT_NAMES) {
    assert.equal(startupFailure(new ConfigError(`${name}: why`, name)), `configuration error: ${name}: why`, `${name} as a ConfigError`);
    assert.equal(startupFailure(new TypeError(name)), `configuration error: ${name}`, `${name} as a TypeError`);
    assert.equal(startupFailure(new OperationError(name, 'refused')), `configuration error: ${name}`, `${name} as an OperationError`);
  }
  assert.equal(startupFailure(new OperationError('tp1_local_binding_invalid', 'bad')), 'startup error: tp1_local_binding_invalid');
  assert.equal(startupFailure(new Tp1RecordCopyDrift(['differs from the SDK'])), 'startup error: tp1_record_copy_drift');
  for (const other of [new TypeError('stop_seam_invalid'), new Error('fee_ceiling_required'), new OperationError('tp1_authority_failed', 'x'), new Error('boom')]) {
    assert.equal(startupFailure(other), null, `${other.name}: ${other.message}`);
  }
});

test('preflight refusals from the app print the bin\'s configuration line, open no database and release the owner once', async (t) => {
  const withoutCeiling = { ...installedClient };
  delete withoutCeiling.PAID_WRITE_FEE_CEILING_OS;
  const rows = [
    ['a mainnet network', (config) => ({ ...config, chain: { ...config.chain, network: 'demos-mainnet' } }), {}, 'invalid_configuration'],
    ['no installed ceiling', (config) => config, { purchaseClientNamespace: withoutCeiling }, 'fee_ceiling_required'],
    ['a zero ceiling', (config) => config, { purchaseClientNamespace: { ...installedClient, PAID_WRITE_FEE_CEILING_OS: '0' } }, 'fee_ceiling_required'],
    ['a ceiling in DEM', (config) => config, { purchaseClientNamespace: { ...installedClient, PAID_WRITE_FEE_CEILING_OS: '18 DEM' } }, 'fee_ceiling_required'],
    ['no network member', (config) => ({ ...config, chain: { rpcUrl: config.chain.rpcUrl, timeoutMs: config.chain.timeoutMs } }), {}, 'invalid_configuration'],
  ];
  for (const [label, change, extra, name] of rows) {
    const loaded = enabledConfig(t);
    const config = change(loaded);
    const node = tp1Node();
    const ownersAt = calls.owners.length;
    const withSeam = (options) => createApp({ ...options, ...extra });
    const error = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, createApp: withSeam, logger, fetchImpl: routedFetch(node) }).then(
      () => assert.fail(`${label}: createEnabledApp resolved`), (refusal) => refusal);
    const line = startupFailure(error);
    assert.ok(line?.startsWith('configuration error: ') && line.includes(name), `${label}: ${line}`);
    assert.equal(existsSync(config.databasePath), false, `${label}: no database file`);
    assert.deepEqual(readdirSync(loaded.dataDir), [], `${label}: nothing in the data directory`);
    const owners = calls.owners.slice(ownersAt);
    assert.equal(owners.length, 1, `${label}: one connection was opened`);
    assert.equal(isClosed(owners[0].owner), true, `${label}: and released`);
    assert.deepEqual(node.reads, [], `${label}: no node request`);
  }
});

test('enabled app keeps its null caller handoff and mounted signed phases refuse', async (t) => {
  for (const failed of [false, true]) {
    const config = enabledConfig(t, 'https://127.0.0.1:9443');
    const node = tp1Node(failed ? { chainIdentity: FIXTURE_CHAIN } : {});
    const built = [];
    const { app, close, services } = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner,
      createApp: counted(createApp, built), logger, fetchImpl: routedFetch(node) });
    t.after(close);
    assert.deepEqual(built.map(options => options.tp1Relay), [null]);
    assert.equal(services.switchOn.startupResult.ok, !failed);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.once('listening', resolve));
    const baseline = node.reads.length;
    const origin = `http://127.0.0.1:${server.address().port}`;
    const headers = { 'content-type': 'application/json', origin: config.publicOrigin };
    const post = (path, body) => fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
    for (const phase of ['bind', 'signature', 'execute']) {
      const result = phase === 'execute' ? await post(DEVNET_NATIVE_RPC_PATH, { method: phase }) : await post(DEVNET_NATIVE_BINDING_PATH, { phase });
      assert.deepEqual([result.status, (await result.json()).error], [403, 'relay_access_denied']);
    }
    if (!failed) {
      const profile = await post('/portal/api/devnet-native-wallet-profile', {});
      assert.equal(profile.status, 200);
      assert.deepEqual(await profile.json(), services.switchOn.routeInputs.portal.nativeProfile);
      const probe = await fetch(origin + DEVNET_NATIVE_RPC_PATH);
      assert.equal(probe.status, 200);
      assert.deepEqual(await probe.json(), { result: 200, response: { relay: 'dacs-native-only', profile: 'devnet-native' } });
    }
    assert.equal(node.reads.length, baseline);
  }
});

test('the enabled app answers the embedded wallet profile, which the portal page must read before it opens a wallet', async (t) => {
  for (const [writes, held] of [['off', undefined], ['testnet-held', 'held']]) {
    const config = enabledConfig(t, 'https://127.0.0.1:9443', { DACS_EMBEDDED_WALLET_WRITES: writes });
    const { app, close } = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, createApp, logger, fetchImpl: routedFetch(tp1Node()) });
    t.after(close);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise(resolve => server.close(resolve)));
    await new Promise(resolve => server.once('listening', resolve));
    const answer = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/embedded-wallet/profile`, { method: 'POST' });
    assert.equal(answer.status, 200, writes);
    const profile = await answer.json();
    assert.deepEqual([profile.writes, profile.testnet?.profile], ['off', held], writes);
  }
});
