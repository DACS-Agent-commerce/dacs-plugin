// The wallet's unsigned testnet authority route and the testnet-tp1 profile answer: the route's fixed answer and
// refusals, its freshness rule, the process reader under it, the profile route in both wallet relay routers, and the
// switch-on app that builds the reader over its one node connection.
// The client-call counting hook is registered before any plugin module loads, so the app below sees its wrappers.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { countClientCalls } from './helpers/count-client-calls.mjs';

const calls = countClientCalls();
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { NetworkBindingError, OperationError } = await import('@kynesyslabs/dacs-client');
const { createNodeObserver } = await import('@kynesyslabs/dacs-client/node-wallet');
const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
const { TP1_IDENTITY_RECORD_DIGEST } = await import('../public/portal/tp1-identity-record.mjs');
const { loadConfig } = await import('../src/config.mjs');
const { createApp } = await import('../src/app.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { createRateLimiter } = await import('../src/util/rate-limit.mjs');
const { prepareSwitchOnOwner, tp1EndpointFromConfig } = await import('../src/sdk/switch-on.mjs');
const { createWalletRpcRouter } = await import('../src/portal/wallet-rpc.mjs');
const { TP1_AUTHORITY_MAX_AGE_MS, TP1_AUTHORITY_PATH, createTp1AuthorityRouter, createTp1ProcessReader, tp1ProfileAnswer } = await import('../src/portal/tp1-authority.mjs');
const { FIXTURE_CHAIN, NODE_ORIGIN, TRANSPORT_AUTHORITY, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { RECORDED_RPC_ORIGIN, startEnabledRpcFixture } = await import('./helpers/enabled-rpc.mjs');
const { PUBLIC_ORIGIN, openHeldTransport, startRelay, testClock } = await import('./helpers/relay-world.mjs');

const { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
const AUTHORITY_MEMBERS = ['chainIdentity', 'network', 'observedAt', 'pinVersion', 'profile', 'recordDigest'];
const PROFILE_PATH = '/portal/api/embedded-wallet/profile';
const NOW_MS = 1_800_000_000_000;
const logger = createLogger({ level: 'error', sink: () => {} });

/** The real loadConfig result for testnet-tp1 over the node at `rpcUrl`, with `publicOrigin` as the public origin. */
function tp1Config(t, publicOrigin = 'https://plugin.example', rpcUrl = NODE_ORIGIN) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tp1-authority-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return loadConfig({ DACS_PUBLIC_ORIGIN: publicOrigin, DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: dataDir,
    DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: rpcUrl, DACS_CHAIN_NETWORK: 'demos-testnet', DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY,
    DACS_EMBEDDED_WALLET_WRITES: 'testnet-tp1' }, { recorderNamespace });
}

/** Serves `handler` on loopback; resolves its origin. Closed after the test. */
async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function getJson(url, init = {}) {
  const response = await fetch(url, init);
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
}

/** The authority router alone over `readAuthority`, with a limit of `limit` requests a minute and the clock `clock`. */
async function authorityRoute(t, readAuthority, { limit = 100, clock = testClock(NOW_MS), maxAgeMs = TP1_AUTHORITY_MAX_AGE_MS } = {}) {
  const app = express();
  app.use(createTp1AuthorityRouter({ config: { publicOrigin: PUBLIC_ORIGIN }, readAuthority, limiter: createRateLimiter({ limit, windowMs: 60_000, now: clock.now }),
    logger, maxAgeMs, now: clock.now }));
  return `${await serve(t, app)}${TP1_AUTHORITY_PATH}`;
}

/** A process reading at `observedAt` that counts its calls in `reads` (each call's argument count). */
function reading(observedAt, reads = []) {
  return async (...args) => {
    reads.push(args.length);
    return { network, chainIdentity, pinVersion, recordDigest: TP1_IDENTITY_RECORD_DIGEST, observedAt };
  };
}

const coded = (code) => Object.assign(new Error(code), { code });

test('the authority route answers the fixed shape unsigned and same-origin, is rate-limited, maps a failing binding to its tp1 code, creates no lease or effect, and the profile route announces testnet-tp1 only with the switch on', async (t) => {
  await t.test('the route answers the six members with no-store from the process reading alone', async (t) => {
    const reads = [];
    const url = await authorityRoute(t, reading(NOW_MS, reads));
    const answer = await getJson(url);
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { profile: 'testnet-tp1', network, chainIdentity, pinVersion, recordDigest: TP1_IDENTITY_RECORD_DIGEST, observedAt: NOW_MS });
    assert.deepEqual(Object.keys(answer.body).sort(), AUTHORITY_MEMBERS);
    assert.equal(answer.headers.get('cache-control'), 'no-store');
    assert.ok(Buffer.byteLength(answer.text) < 4096);
    assert.deepEqual(reads, [0], 'the reader is asked nothing about the request');
  });

  await t.test('a query, auth headers and a same-origin request get the same answer', async (t) => {
    const url = await authorityRoute(t, reading(NOW_MS));
    const plain = await getJson(url);
    const decorated = await getJson(`${url}?network=demos-mainnet&chainIdentity=${'0'.repeat(64)}`, {
      headers: { origin: PUBLIC_ORIGIN, identity: `ed25519:0x${'1'.repeat(64)}`, signature: '2'.repeat(128), timestamp: '1', authorization: 'Bearer test-value' } });
    assert.equal(decorated.status, 200);
    assert.deepEqual(decorated.body, plain.body);
  });

  await t.test('another origin is refused wrong_origin before any read', async (t) => {
    const reads = [];
    const answer = await getJson(await authorityRoute(t, reading(NOW_MS, reads)), { headers: { origin: 'https://other.example' } });
    assert.deepEqual([answer.status, answer.body], [403, { error: 'wrong_origin' }]);
    assert.deepEqual(reads, []);
  });

  await t.test('a request over the rate limit is refused rate_limited with no read', async (t) => {
    const reads = [];
    const url = await authorityRoute(t, reading(NOW_MS, reads), { limit: 2 });
    assert.equal((await getJson(url)).status, 200);
    assert.equal((await getJson(url)).status, 200);
    const over = await getJson(url);
    assert.deepEqual([over.status, over.body.error], [429, 'rate_limited']);
    assert.equal(reads.length, 2);
  });

  await t.test('a failing reader answers 409 with its tp1 code, never a 5xx', async (t) => {
    for (const [error, code] of [[coded('tp1_authority_timeout'), 'tp1_authority_timeout'], [coded('tp1_identity_unapproved'), 'tp1_identity_unapproved'],
      [new NetworkBindingError('identity_mismatch', 'another chain'), 'tp1_identity_unapproved'],
      [new NetworkBindingError('conflicting_identity', 'two chains'), 'tp1_identity_unapproved'],
      [new TypeError('the node could not be read'), 'tp1_authority_failed'], [coded('transport_mismatch'), 'tp1_authority_failed']]) {
      const answer = await getJson(await authorityRoute(t, async () => { throw error; }));
      assert.deepEqual([answer.status, answer.body], [409, { error: code }]);
    }
  });

  await t.test('a refusal code can fill the response byte budget but cannot exceed it', async (t) => {
    const full = 'tp1_'.padEnd(4096 - JSON.stringify({ error: '' }).length, 'x');
    for (const [code, expected] of [[full, full], [`${full}x`, 'tp1_authority_failed']]) {
      const answer = await getJson(await authorityRoute(t, async () => { throw coded(code); }));
      assert.equal(answer.status, 409);
      assert.ok(Buffer.byteLength(answer.text) <= 4096);
      assert.equal(answer.body.error, expected);
    }
  });

  const longCode = `tp1_${'a'.repeat(60)}`;
  const failures = [
    ['an array code', coded(['tp1_authority_stale']), 'tp1_authority_failed'],
    ['an empty code suffix', coded('tp1_'), 'tp1_authority_failed'],
    ['a long refusal code', coded(longCode), longCode],
  ];
  for (const code of ['identity_mismatch', 'conflicting_identity']) {
    failures.push([`an unrelated ${code}`, Object.assign(new TypeError('read failed'), { code }), 'tp1_authority_failed']);
  }
  for (const [name, cause, code] of failures) {
    const reject = async () => { throw cause; };
    await t.test(`the route classifies ${name}`, async (t) => {
      const answer = await getJson(await authorityRoute(t, reject));
      assert.deepEqual([answer.status, answer.body], [409, { error: code }]);
    });
    await t.test(`the process reader classifies ${name} and keeps the cause`, async () => {
      const readAuthority = createTp1ProcessReader({ observer: { observe: reject }, record: TP1_APPROVED_IDENTITY_RECORD,
        recordDigest: TP1_IDENTITY_RECORD_DIGEST, now: () => NOW_MS });
      await assert.rejects(readAuthority(), (error) => error.code === code && error.cause === cause);
    });
  }

  await t.test('the process reader answers the record, the observed chain identity, the digest and the time before its read', async () => {
    const clock = testClock(NOW_MS);
    const observer = { observe: async (...args) => { assert.deepEqual(args, []); clock.at += 700; return { local: {}, chainIdentity, provenance: 'test' }; } };
    const readAuthority = createTp1ProcessReader({ observer, record: TP1_APPROVED_IDENTITY_RECORD, recordDigest: TP1_IDENTITY_RECORD_DIGEST, now: clock.now });
    assert.deepEqual(await readAuthority(), { network, chainIdentity, pinVersion, recordDigest: TP1_IDENTITY_RECORD_DIGEST, observedAt: NOW_MS });
  });

  await t.test('the process reader maps each failure to its tp1 code and keeps the cause', async () => {
    const rows = [
      [new OperationError('tp1_authority_timeout', 'late'), 'tp1_authority_timeout'],
      [new NetworkBindingError('identity_mismatch', 'another chain'), 'tp1_identity_unapproved'],
      [new NetworkBindingError('conflicting_identity', 'two chains'), 'tp1_identity_unapproved'],
      [new NetworkBindingError('transport_mismatch', 'another connection'), 'tp1_authority_failed'],
      [new TypeError('fetch failed'), 'tp1_authority_failed'],
    ];
    for (const [cause, code] of rows) {
      const readAuthority = createTp1ProcessReader({ observer: { observe: async () => { throw cause; } }, record: TP1_APPROVED_IDENTITY_RECORD,
        recordDigest: TP1_IDENTITY_RECORD_DIGEST, now: () => NOW_MS });
      await assert.rejects(readAuthority(), (error) => error.code === code && error.cause === cause);
    }
  });

  await t.test('the profile route of the non-native router announces the eight members from the accepted config', async (t) => {
    const config = tp1Config(t);
    const app = express();
    app.use(createWalletRpcRouter({ config, logger }));
    const answer = await getJson(`${await serve(t, app)}${PROFILE_PATH}`, { method: 'POST' });
    assert.deepEqual(answer.body, { writes: 'testnet-tp1', profile: 'testnet-tp1', network, chainIdentity, pinVersion,
      rpcUrl: 'https://plugin.example/portal/api/devnet-native-wallet-rpc', bindingUrl: 'https://plugin.example/portal/api/devnet-native-wallet-binding',
      authorityUrl: 'https://plugin.example/portal/api/tp1/authority' });
    assert.deepEqual(answer.body, { ...tp1ProfileAnswer(config) });
  });

  await t.test('with the switch off the profile route never announces testnet-tp1', async (t) => {
    const config = { ...tp1Config(t), sdkPurchases: 'off' };
    assert.equal(tp1ProfileAnswer(config), null);
    const app = express();
    app.use(createWalletRpcRouter({ config, logger }));
    assert.deepEqual((await getJson(`${await serve(t, app)}${PROFILE_PATH}`, { method: 'POST' })).body, { writes: 'off' });
  });

  await t.test('the native relay router answers the same profile with testnet-tp1 and no profile route otherwise', async (t) => {
    const held = await openHeldTransport();
    t.after(() => held.close());
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const config = tp1Config(t, PUBLIC_ORIGIN);
    const announcing = await startRelay({ db, transport: held.transport, clock: testClock(), config });
    t.after(() => announcing.close());
    assert.deepEqual((await announcing.post(PROFILE_PATH, {})).body, { ...tp1ProfileAnswer(config) });
    const silent = await startRelay({ db, transport: held.transport, clock: testClock() });
    t.after(() => silent.close());
    assert.equal((await silent.post(PROFILE_PATH, {})).status, 404);
  });

  await t.test('the switch-on app reads the authority through its one node connection and answers the record digest', async (t) => {
    const config = tp1Config(t, 'http://127.0.0.1:9');
    assert.equal(config.chain.rpcUrl, NODE_ORIGIN);
    assert.equal(tp1EndpointFromConfig(config), `${NODE_ORIGIN}/`);
    const node = tp1Node();
    const origins = [];
    const fetchImpl = routedFetch(node, origins);
    const ownersBefore = calls.owners.length;
    const preparedOwner = prepareSwitchOnOwner({ config, fetchImpl });
    const observed = [];
    const nodeObserverFactory = (args) => { observed.push(args); return createNodeObserver(args); };
    const built = await createApp({ config, preparedOwner, recorderNamespace, nodeObserverFactory, fetchImpl, logger });
    t.after(() => built.close());
    const owners = calls.owners.slice(ownersBefore);
    assert.equal(owners.length, 1, 'one node connection');
    assert.equal(observed.length, 1, 'one observer for the process');
    assert.equal(observed[0].owner, built.services.switchOn.owner);
    assert.equal(observed[0].owner, owners[0].owner);
    assert.equal(observed[0].reviewedNodeReplies, true, 'the known testnet replies are accepted');
    assert.deepEqual([owners[0].options.endpoint, owners[0].options.transportAuthority], [`${NODE_ORIGIN}/`, config.tp1TransportAuthority]);
    const origin = await serve(t, built.app);
    const host = { headers: { host: '127.0.0.1:9' } };
    assert.deepEqual((await getJson(`${origin}/health`, host)).body.sdkPurchases.binding, { state: 'bound', recordId: TP1_APPROVED_IDENTITY_RECORD.recordId });
    const answer = await getJson(`${origin}${TP1_AUTHORITY_PATH}`, host);
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.body.recordDigest, TP1_IDENTITY_RECORD_DIGEST);
    assert.equal(answer.body.chainIdentity, chainIdentity);

    assert.deepEqual([...new Set(origins)], [NODE_ORIGIN], 'no seller request');
    assert.deepEqual([...new Set(node.reads)], ['getBlockByNumber'], 'only block reads');

    node.chainIdentity = FIXTURE_CHAIN;
    const another = await getJson(`${origin}${TP1_AUTHORITY_PATH}`, host);
    assert.deepEqual([another.status, another.body], [409, { error: 'tp1_identity_unapproved' }]);

    node.mode = 'unreachable';
    const failed = await getJson(`${origin}${TP1_AUTHORITY_PATH}`, host);
    assert.deepEqual([failed.status, failed.body], [409, { error: 'tp1_authority_failed' }]);
  });

  await t.test('the switch-on app answers the authority from the recorded testnet replies, whose block zero is an error', async (t) => {
    const config = tp1Config(t, 'http://127.0.0.1:9', `${RECORDED_RPC_ORIGIN}/`);
    // Each reply is the recorded body, unchanged. The app builds the installed client's own observer.
    const { fetchImpl, trace, markPhase } = startEnabledRpcFixture({ record: TP1_APPROVED_IDENTITY_RECORD });
    const preparedOwner = prepareSwitchOnOwner({ config, fetchImpl });
    const built = await createApp({ config, preparedOwner, recorderNamespace, fetchImpl, logger });
    t.after(() => built.close());
    const origin = await serve(t, built.app);
    markPhase('route');
    const answer = await getJson(`${origin}${TP1_AUTHORITY_PATH}`, { headers: { host: '127.0.0.1:9' } });
    assert.equal(answer.status, 200, answer.text);
    assert.deepEqual([answer.body.recordDigest, answer.body.chainIdentity], [TP1_IDENTITY_RECORD_DIGEST, chainIdentity]);
    assert.deepEqual(trace.filter(({ phase }) => phase === 'route').map(({ blockNumber }) => blockNumber), [0, '0', 1, 2]);
  });

  await t.test('after a bound start, recorded replies with another block one or another block two are refused', async (t) => {
    const config = tp1Config(t, 'http://127.0.0.1:9', `${RECORDED_RPC_ORIGIN}/`), other = 'c'.repeat(64);
    const recorded = startEnabledRpcFixture({ record: TP1_APPROVED_IDENTITY_RECORD });
    const changes = new Map();
    const fetchImpl = async (input, init) => {
      const response = await recorded.fetchImpl(input, init), change = changes.get(JSON.parse(init.body).params[0].data?.blockNumber);
      if (!change) return response;
      const reply = await response.json();
      change(reply.response);
      return Response.json(reply);
    };
    const built = await createApp({ config, preparedOwner: prepareSwitchOnOwner({ config, fetchImpl }), recorderNamespace, fetchImpl, logger });
    t.after(() => built.close());
    const url = `${await serve(t, built.app)}${TP1_AUTHORITY_PATH}`, host = { headers: { host: '127.0.0.1:9' } };
    // The first and last rows show that the refusals come from the changed member alone.
    for (const [number, change, status] of [[1, () => {}, 200], [1, (block) => { block.content.previousHash = other; }, 409], [2, (block) => { block.hash = other; }, 409], [2, () => {}, 200]]) {
      changes.clear();
      changes.set(number, change);
      const answer = await getJson(url, host);
      assert.equal(answer.status, status, `block ${number}: ${answer.text}`);
      // The client reports a block it refuses as a failed read, so the route's code is the general one.
      if (status === 409) assert.deepEqual(answer.body, { error: 'tp1_authority_failed' });
    }
  });

  await t.test('a refused start releases the prepared connection and builds no observer', async (t) => {
    const config = tp1Config(t, 'http://127.0.0.1:9');
    const preparedOwner = prepareSwitchOnOwner({ config, fetchImpl: routedFetch(tp1Node()) });
    const owner = calls.owners.at(-1).owner;
    const observed = [];
    await assert.rejects(createApp({ config, preparedOwner, recorderNamespace, logger, offlineAgreementBroker: {}, nodeObserverFactory: (args) => observed.push(args) }), TypeError);
    assert.throws(() => owner.currentLocal(), (error) => error.code === 'transport_closed');
    assert.deepEqual(observed, []);
  });
});

test('an authority observation older than the route\'s maxAgeMs, or from the future, is never answered: the route refuses tp1_authority_stale, and a cached observation inside maxAgeMs is answered with its own observedAt', async (t) => {
  await t.test('the boundary ages and a future observation', async (t) => {
    for (const [observedAt, status] of [[NOW_MS, 200], [NOW_MS - TP1_AUTHORITY_MAX_AGE_MS, 200], [NOW_MS - TP1_AUTHORITY_MAX_AGE_MS - 1, 409], [NOW_MS + 1, 409]]) {
      const answer = await getJson(await authorityRoute(t, reading(observedAt)));
      assert.equal(answer.status, status, `observedAt ${observedAt - NOW_MS}`);
      assert.deepEqual(answer.body, status === 200 ? { ...answer.body, observedAt } : { error: 'tp1_authority_stale' });
    }
  });

  await t.test('a reader that keeps one observation is answered until it is maxAgeMs old and refused after', async (t) => {
    const clock = testClock(NOW_MS);
    const url = await authorityRoute(t, reading(NOW_MS), { clock });
    assert.equal((await getJson(url)).body.observedAt, NOW_MS);
    clock.at = NOW_MS + TP1_AUTHORITY_MAX_AGE_MS;
    assert.equal((await getJson(url)).body.observedAt, NOW_MS);
    clock.at += 1;
    assert.deepEqual((await getJson(url)).body, { error: 'tp1_authority_stale' });
  });

  await t.test('the route needs its maxAgeMs', () => {
    assert.throws(() => createTp1AuthorityRouter({ config: { publicOrigin: PUBLIC_ORIGIN }, readAuthority: reading(NOW_MS), limiter: (_req, _res, next) => next(), logger }), TypeError);
  });
});
