// The embedded wallet's testnet pin (TP-1), through the real wallet session and the real Demos SDK runtime. The page's
// fetch is a double: it answers the unsigned authority route and the native binding route, and passes the SDK's RPC
// calls to a loopback relay in front of the simulated chain. Every authority read, binding call, approval prompt,
// RPC-authentication signature, message signature and transaction signature is logged in order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from '@kynesyslabs/dacs/wire';
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../../public/portal/tp1-identity-record.mjs';
import { DACS_STORAGE_ANCHOR_CHAIN_IDENTITY, DACS_STORAGE_ANCHOR_KIND, createSdkWalletSession } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { TP1_PIN_REFUSAL_MESSAGE, createTp1Pin, readTp1Transport } from '../../public/portal/embedded-wallet/tp1-pin.mjs';
import { PURPOSES } from '../../src/wallet/challenges.mjs';
import { portalAuthChallenge } from '../helpers/portal-auth-challenges.mjs';
import { startSdkChainFixture } from '../helpers/embedded-wallet-transaction-chain.mjs';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/');
const { Demos, Identities, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');

const RPC_PATH = '/portal/api/devnet-native-wallet-rpc';
const BINDING_PATH = '/portal/api/devnet-native-wallet-binding';
const AUTHORITY_PATH = '/portal/api/tp1/authority';
const { network, chainIdentity, pinVersion } = TP1_IDENTITY_RECORD;
const OTHER_CHAIN = 'e'.repeat(64);
const PAYEE = `0x${'71'.repeat(32)}`;
const AMOUNT_OS = '2500000000';
const MAX_AGE_MS = 10_000;
const BINDING = Object.freeze({ source: 'TEST-source', bindingVersion: 'dacs-demos-network-binding/v1', bindingId: 'b'.repeat(64), network, chainIdentity, pinVersion,
  endpoint: 'https://node.invalid/', transportAuthority: 'TEST-authority', connectionId: 'c'.repeat(64) });
const PUBLIC_METHODS = ['sign', 'getWeb2IdentityProofPayload', 'sendTransaction', 'readNativeTransfer', 'addGithubIdentity', 'addTwitterIdentity', 'removeWeb2Identity', 'signTransaction'];

const json = (value, status = 200) => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const authorityAnswer = (changes = {}) => ({ profile: 'testnet-tp1', network, chainIdentity, pinVersion, recordDigest: TP1_IDENTITY_RECORD_DIGEST, observedAt: Date.now(), ...changes });
const CLOCK_MESSAGE = 'this device\'s clock and the server\'s differ too much; check this device\'s date and time, then try again; nothing was signed or relayed';
const refused = (code, message = TP1_PIN_REFUSAL_MESSAGE) => ({ success: false, data: null, error: { code, message } });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The seven announced members for `origin`, with `changes` applied (an undefined value removes the member). */
function announced(origin, changes = {}) {
  const all = { profile: 'testnet-tp1', network, chainIdentity, pinVersion, rpcUrl: `${origin}${RPC_PATH}`, bindingUrl: `${origin}${BINDING_PATH}`, authorityUrl: `${origin}${AUTHORITY_PATH}`, ...changes };
  return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
}

/** A loopback relay that forwards the SDK's RPC path to the simulated chain, logging each call as `node`; the page origin becomes its origin. */
async function startRpcRelay(t, chainUrl, log, rpcHeaders) {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url !== RPC_PATH) { res.writeHead(404); return res.end(); }
    log.push('node');
    if (req.method === 'POST') rpcHeaders.push(req.headers['x-dacs-relay-access']);
    const headers = Object.fromEntries(['content-type', 'identity', 'signature', 'timestamp'].filter((k) => req.headers[k]).map((k) => [k, req.headers[k]]));
    const upstream = await fetch(chainUrl, { method: req.method, headers, ...(req.method === 'GET' ? {} : { body }) });
    res.writeHead(upstream.status, { 'content-type': 'application/json' });
    res.end(await upstream.text());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  globalThis.location = new URL(`${origin}/`);
  return origin;
}

/**
 * A wallet session over the TP-1 announcement `changes` (or `changes(origin)`) applied to the approved one, unlocked. `world.authority(init)`
 * answers each authority read and `world.binding[phase](body)` each binding call; `world.approve(request)` answers each
 * prompt. `world.log` lists every event in order; `world.inits` the authority reads' request options.
 */
async function tp1World(t, { changes = {}, beforeSession = () => {}, createSession = createSdkWalletSession } = {}) {
  const chain = await startSdkChainFixture();
  t.after(() => chain.close());
  const log = [], inits = [], rpcHeaders = [], bindingHeaders = [];
  const origin = await startRpcRelay(t, chain.url, log, rpcHeaders);
  const world = { chain, origin, log, inits, rpcHeaders, bindingHeaders, approve: async () => true, authority: () => json(authorityAnswer()),
    binding: { bind: () => ({ binding: BINDING }), signature: () => ({ leaseId: 'lease-1', binding: BINDING }), broadcast: () => ({ binding: BINDING }), release: () => ({}), readback: () => ({ disposition: 'pending' }) } };
  const pageFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    if (input === '/portal/api/stop-state' && init.method === 'POST' && world.stop) {
      log.push('stop');
      return world.stop();
    }
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === origin && url.pathname === AUTHORITY_PATH) {
      log.push('authority');
      inits.push(init);
      return world.authority(init);
    }
    if (url.origin === origin && url.pathname === BINDING_PATH) {
      const body = JSON.parse(init.body);
      log.push(body.phase);
      bindingHeaders.push(init.headers['x-dacs-relay-access']);
      const answer = await world.binding[body.phase](body);
      return answer instanceof Response ? answer : json(answer);
    }
    return pageFetch(input, init);
  };
  t.after(() => { globalThis.fetch = pageFetch; });
  class LoggedDemos extends Demos {
    async connectWallet(...args) { world.demos = this; return super.connectWallet(...args); }
    async signMessage(message, options) { log.push(options?.raw ? 'rpc-auth' : 'message'); return super.signMessage(message, options); }
    async sign(tx, options) { log.push('tx-sign'); return super.sign(tx, options); }
  }
  class LoggedIdentities extends Identities {
    async createWeb2ProofPayload(demos) { log.push('proof'); return super.createWeb2ProofPayload(demos); }
  }
  beforeSession(world);
  world.session = createSession({ DemosCtor: LoggedDemos, IdentitiesCtor: LoggedIdentities, validateMnemonic,
    transactionTransport: announced(origin, typeof changes === 'function' ? changes(origin) : changes),
    approve: async (request) => { log.push('approve'); return world.approve(request); } });
  world.address = (await world.session.create()).address;
  t.after(() => world.session.lock());
  world.count = (event) => log.filter((e) => e === event).length;
  world.send = () => world.session.request({ method: 'sendTransaction', params: [{ content: { type: 'native', from: world.address, to: PAYEE, amount: AMOUNT_OS,
    nonce: chain.nonceOf(world.address) + 1, data: ['native', { nativeOperation: 'send', args: [PAYEE, AMOUNT_OS] }] }, signature: null, hash: '', status: '', blockNumber: null }] });
  world.sign = (message = 'log in to the portal') => world.session.request({ method: 'sign', params: [message] });
  return world;
}

/** Logs each SHA-256 digest the page computes as `digest` (the RPC-authentication digest is one) and then runs `onDigest`. */
function logDigests(t, world, onDigest = () => {}) {
  const subtle = globalThis.crypto.subtle;
  const digest = subtle.digest;
  subtle.digest = (...args) => { world.log.push('digest'); onDigest(); return digest.apply(subtle, args); };
  t.after(() => { delete subtle.digest; });
}

/** An authority read the test answers by hand: `requested` resolves once it starts; `answer(response)` resolves it. */
function heldAuthority(world) {
  const held = {};
  held.requested = new Promise((resolve) => {
    world.authority = () => new Promise((answer) => { held.answer = answer; resolve(); });
  });
  return held;
}

/** Asserts that `world` made no approval, signature, node read or relay request (authority reads are allowed). */
function nothingSignedOrRelayed(world) {
  for (const event of ['approve', 'rpc-auth', 'message', 'proof', 'tx-sign', 'node', 'bind', 'signature', 'broadcast', 'release', 'readback']) assert.equal(world.count(event), 0, event);
}

/** Every public member of a refused session: nothing but connect answers, and nothing is approved, signed or read. */
async function assertRefusedSession(t, changes, code) {
  const world = await tp1World(t, { changes });
  const { session } = world;
  assert.deepEqual(await session.request({ method: 'connect' }), { success: true, data: world.address, error: null });
  for (const method of PUBLIC_METHODS) assert.deepEqual(await session.request({ method, params: [] }), refused(code), method);
  assert.deepEqual(session.getWriteProfile().methods, []);
  assert.equal(session.getWriteProfile().held, true);
  assert.equal(session.getPublicAccount().address, world.address);
  const phrase = session.exportMnemonicForUser();
  session.lock();
  assert.equal(session.isLocked(), true);
  await session.importMnemonic(phrase);
  assert.deepEqual(await session.request({ method: 'sign', params: ['again'] }), refused(code));
  nothingSignedOrRelayed(world);
  assert.equal(world.count('authority'), 0, 'a refused session reads no authority');
}

test('the TP-1 browser pin exports exactly the eleven public names', async () => {
  const pin = await import('../../public/portal/embedded-wallet/tp1-pin.mjs');
  assert.deepEqual(Object.keys(pin), [
    'RELAY_ACCESS_HEADER',
    'TP1_AUTHORITY_DEADLINE_MS', 'TP1_AUTHORITY_MAX_AGE_MS', 'TP1_AUTHORITY_MAX_BYTES', 'TP1_AUTHORITY_PATH',
    'TP1_EVIDENCE_MODE', 'TP1_PIN_REFUSAL_MESSAGE', 'TP1_TRANSPORT_PROFILE', 'Tp1PinError', 'createTp1Pin', 'readTp1Transport',
  ]);
  assert.equal(pin.RELAY_ACCESS_HEADER, 'x-dacs-relay-access');
});

test('a TP-1 transport whose binding carries the fixture chain identity makes zero signatures and zero relay transmissions', async (t) => {
  await t.test('an announcement with the fixture chain identity builds a refused session', async (t) => {
    await assertRefusedSession(t, { chainIdentity: DACS_STORAGE_ANCHOR_CHAIN_IDENTITY }, 'tp1_identity_fixture');
  });
  await t.test('an authority answer with the fixture chain identity refuses the signature', async (t) => {
    const world = await tp1World(t);
    world.authority = () => json(authorityAnswer({ chainIdentity: DACS_STORAGE_ANCHOR_CHAIN_IDENTITY }));
    assert.deepEqual(await world.sign(), refused('tp1_identity_fixture'));
    assert.equal((await world.send()).error.code, 'tp1_effect_context_required');
    assert.equal(world.count('authority'), 1);
    nothingSignedOrRelayed(world);
  });
  await t.test('a bind answer with the fixture chain identity is refused before the transaction signature', async () => {
    await checkPhase({ ...BINDING, chainIdentity: DACS_STORAGE_ANCHOR_CHAIN_IDENTITY });
  });
});

test('a mainnet-labelled record, an unapproved self-made record and a refused chain each give zero signatures and zero broadcasts on every browser path', async (t) => {
  const refusedChain = TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES.find((id) => id !== chainIdentity);
  const rows = [
    ['a mainnet-labelled record', { network: 'demos-mainnet' }, 'tp1_identity_unapproved'],
    ['one key named chainIdentity,network', { chainIdentity: undefined, network: undefined, 'chainIdentity,network': network }, 'tp1_profile_malformed'],
    ['a self-made record', { chainIdentity: OTHER_CHAIN, pinVersion: 'self-made/1' }, 'tp1_identity_unapproved'],
    ['a refused chain', { chainIdentity: refusedChain }, refusedChain === DACS_STORAGE_ANCHOR_CHAIN_IDENTITY ? 'tp1_identity_fixture' : 'tp1_identity_unapproved'],
  ];
  for (const key of ['network', 'chainIdentity', 'pinVersion', 'rpcUrl', 'bindingUrl', 'authorityUrl']) rows.push([`no ${key}`, { [key]: undefined }, 'tp1_profile_malformed']);
  for (const key of ['held', 'writes', 'devnetNative', 'tp1', 'extra']) rows.push([`an extra ${key}`, { [key]: key === 'writes' ? 'testnet-tp1' : true }, 'tp1_profile_malformed']);
  rows.push(['an authority URL on another origin', { authorityUrl: `https://other.example${AUTHORITY_PATH}` }, 'tp1_profile_malformed']);
  rows.push(['a binding URL on another path', (origin) => ({ bindingUrl: `${origin}/portal/api/other` }), 'tp1_profile_malformed']);
  rows.push(['an RPC URL with a query', (origin) => ({ rpcUrl: `${origin}${RPC_PATH}?node=1` }), 'tp1_profile_malformed']);
  for (const [name, changes, code] of rows) {
    await t.test(`${name} builds a refused session`, async (t) => {
      const world = await tp1World(t, { changes });
      for (const method of PUBLIC_METHODS) assert.deepEqual(await world.session.request({ method, params: [] }), refused(code), method);
      nothingSignedOrRelayed(world);
      assert.equal(world.count('authority'), 0);
    });
  }
  await t.test('every public member of a refused session signs nothing', async (t) => {
    await assertRefusedSession(t, { network: 'demos-mainnet' }, 'tp1_identity_unapproved');
  });
});

async function checkPhase(binding, accepted = false) {
  const origin = 'http://127.0.0.1:8080';
  const pin = createTp1Pin({ transport: readTp1Transport(announced(origin), origin, DACS_STORAGE_ANCHOR_CHAIN_IDENTITY),
    fetchImpl: async () => json(authorityAnswer()) });
  await pin.ensure();
  if (accepted) assert.equal(pin.check(binding), binding);
  else assert.throws(() => pin.check(binding), { code: 'tp1_local_binding_changed' });
}

test('the approved pin checks every phase, and a native send without an approved operation is refused', async (t) => {
  const world = await tp1World(t);
  assert.equal((await world.send()).error.code, 'tp1_effect_context_required');
  nothingSignedOrRelayed(world);
  for (const phase of ['bind', 'signature', 'broadcast']) {
    const { binding } = world.binding[phase]();
    await checkPhase(binding, true);
    await checkPhase({ ...binding, pinVersion: 'other-pin/1' });
  }
  await checkPhase({ ...BINDING, chainIdentity: OTHER_CHAIN });
});

test('a binding answer whose chain identity, network or pin version differs from the record refuses before signing', async (t) => {
  for (const member of ['chainIdentity', 'network', 'pinVersion']) {
    await t.test(`an authority answer with another ${member} is refused and nothing is cached`, async (t) => {
      const world = await tp1World(t);
      world.authority = () => json(authorityAnswer({ [member]: member === 'chainIdentity' ? OTHER_CHAIN : 'other/1' }));
      assert.deepEqual(await world.sign(), refused('tp1_identity_unapproved'));
      assert.deepEqual(await world.sign(), refused('tp1_identity_unapproved'));
      assert.equal(world.count('authority'), 2, 'the next call reads again');
      nothingSignedOrRelayed(world);
    });
  }
  await t.test('a signature-phase answer with another chain identity is refused before the transaction signature', async () => {
    await checkPhase({ ...BINDING, chainIdentity: OTHER_CHAIN });
  });
  await t.test('one session unlocked twice reads the authority again after the second unlock', async (t) => {
    const world = await tp1World(t);
    assert.equal((await world.sign()).error.code, 'tp1_effect_context_required');
    assert.equal((await world.sign()).error.code, 'tp1_effect_context_required');
    assert.equal(world.count('authority'), 1, 'a fresh answer is used again');
    const phrase = world.session.exportMnemonicForUser();
    world.session.lock();
    await world.session.importMnemonic(phrase);
    assert.equal((await world.sign()).error.code, 'tp1_effect_context_required');
    assert.equal(world.count('authority'), 2);
  });
});

test('the first binding comes from the unsigned authority read, and no RPC authentication is signed before a binding exists', async (t) => {
  await t.test('nothing is computed, prompted, signed or relayed while the first read is pending', async (t) => {
    const world = await tp1World(t);
    logDigests(t, world);
    const held = heldAuthority(world);
    const signing = world.sign();
    await held.requested;
    await settle();
    assert.deepEqual(world.log, ['authority']);
    held.answer(json(authorityAnswer()));
    const answer = await signing;
    assert.equal(answer.error.code, 'tp1_effect_context_required');
    assert.deepEqual(world.log, ['authority']);
    const init = world.inits[0];
    assert.deepEqual([init.method, init.credentials, init.redirect, init.headers], ['GET', 'same-origin', 'error', undefined], 'the read is unsigned');
  });
  await t.test('a refused first read returns its code with nothing signed or relayed', async (t) => {
    const world = await tp1World(t);
    world.authority = () => json({ error: 'tp1_authority_timeout' }, 409);
    assert.deepEqual(await world.sign(), refused('tp1_authority_timeout'));
    nothingSignedOrRelayed(world);
  });
  await t.test('a lock during the first read returns tp1_binding_required', async (t) => {
    const world = await tp1World(t);
    const held = heldAuthority(world);
    const signing = world.sign();
    await held.requested;
    world.session.lock();
    held.answer(json(authorityAnswer()));
    assert.deepEqual(await signing, refused('tp1_binding_required'));
    nothingSignedOrRelayed(world);
  });
  await t.test('a native readback waits for the first read and then reads once', async (t) => {
    const world = await tp1World(t);
    const held = heldAuthority(world);
    const reading = world.session.request({ method: 'readNativeTransfer', params: [{ hash: 'a'.repeat(64) }] });
    await held.requested;
    await settle();
    assert.equal(world.count('readback'), 0);
    held.answer(json(authorityAnswer()));
    assert.equal((await reading).success, true);
    assert.equal(world.count('readback'), 1);
  });
});

test('an authority answer that is late, oversized, not JSON, missing a member, unreachable or a tp1 refusal is refused with its code, nothing is signed or relayed, and the next call reads the route again', async (t) => {
  await t.test('a read that never answers is cut at 10,000 ms, its request aborted, and a late answer is ignored', async (t) => {
    const timers = new Set();
    let at = 0;
    const world = await tp1World(t, { beforeSession() {
      const [realSet, realClear] = [globalThis.setTimeout, globalThis.clearTimeout];
      globalThis.setTimeout = (fn, ms) => { const timer = { fn, due: at + ms }; timers.add(timer); return timer; };
      globalThis.clearTimeout = (timer) => timers.delete(timer);
      queueMicrotask(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; });
    } });
    const advance = (ms) => { at += ms; for (const timer of [...timers]) if (timer.due <= at) { timers.delete(timer); timer.fn(); } };
    const held = heldAuthority(world);
    const signing = world.sign();
    await held.requested;
    advance(9_999);
    await settle();
    assert.equal(world.inits[0].signal.aborted, false);
    advance(1);
    assert.deepEqual(await signing, refused('tp1_authority_timeout'));
    assert.equal(world.inits[0].signal.aborted, true);
    held.answer(json(authorityAnswer()));
    await settle();
    world.authority = () => json(authorityAnswer());
    assert.equal((await world.sign()).error.code, 'tp1_effect_context_required');
    assert.equal(world.count('authority'), 2, 'the late answer installed nothing');
    assert.equal(world.count('message'), 0);
  });
  const longCode = `tp1_${'a'.repeat(60)}`;
  for (const [name, answer, code] of [
    ['one key named chainIdentity,network', () => json(authorityAnswer({ chainIdentity: undefined, network: undefined, 'chainIdentity,network': network })), 'tp1_authority_failed'],
    ['a fixture identity with an invalid time', () => json(authorityAnswer({ chainIdentity: DACS_STORAGE_ANCHOR_CHAIN_IDENTITY, observedAt: null })), 'tp1_identity_fixture'],
    ['the approved identity with an invalid time', () => json(authorityAnswer({ observedAt: null })), 'tp1_authority_failed'],
    ['an array as the error code', () => json({ error: ['tp1_authority_stale'] }, 409), 'tp1_authority_failed'],
    ['an empty code suffix', () => json({ error: 'tp1_' }, 409), 'tp1_authority_failed'],
    ['a long server refusal code', () => json({ error: longCode }, 409), longCode],
  ]) {
    await t.test(`${name} refuses the signature and permits a fresh read`, async (t) => {
      const world = await tp1World(t);
      world.authority = answer;
      assert.deepEqual(await world.sign(), refused(code));
      assert.equal(world.count('authority'), 1);
      nothingSignedOrRelayed(world);

      world.authority = () => json(authorityAnswer());
      const retry = await world.sign();
      assert.equal(retry.success, false);
      assert.equal(retry.error.code, 'tp1_effect_context_required');
      assert.equal(world.count('authority'), 2);
      nothingSignedOrRelayed(world);

      world.stop = () => json({ stopped: false });
      const login = portalAuthChallenge({ purpose: PURPOSES.LOGIN, origin: world.origin, address: world.address });
      assert.equal((await world.sign(login)).success, true);
      assert.equal(world.count('authority'), 3);
      assert.deepEqual(world.inits.map(({ method }) => method), ['GET', 'GET', 'GET']);
      assert.deepEqual(world.log, ['authority', 'authority', 'stop', 'approve', 'message', 'authority', 'stop']);
    });
  }
  const rows = [
    ['4,097 bytes', () => json(JSON.stringify(authorityAnswer()).padEnd(4097)), 'tp1_authority_failed'],
    ['malformed JSON', () => json('{"profile":'), 'tp1_authority_failed'],
    ['an extra member', () => json({ ...authorityAnswer(), held: false }), 'tp1_authority_failed'],
    ['another record digest', () => json(authorityAnswer({ recordDigest: '0'.repeat(64) })), 'tp1_identity_unapproved'],
    ['a rejected fetch', () => { throw new TypeError('fetch failed: connect ECONNREFUSED'); }, 'tp1_authority_failed'],
    ['the server\'s stale refusal', () => json({ error: 'tp1_authority_stale' }, 409), 'tp1_authority_stale'],
    ['another profile', () => json(authorityAnswer({ profile: 'testnet-held' })), 'tp1_authority_failed'],
    ['an observation 10,001 ms old', () => json(authorityAnswer({ observedAt: Date.now() - MAX_AGE_MS - 1 })), 'tp1_authority_stale'],
    ['an observation from the future', () => json(authorityAnswer({ observedAt: Date.now() + 60_000 })), 'tp1_clock_mismatch', CLOCK_MESSAGE],
  ];
  for (const member of ['profile', 'network', 'chainIdentity', 'pinVersion', 'recordDigest', 'observedAt']) {
    rows.push([`no ${member}`, () => json(authorityAnswer({ [member]: undefined })), 'tp1_authority_failed']);
  }
  await t.test('each refused answer returns its code, signs nothing, and the next call reads again', async (t) => {
    const world = await tp1World(t);
    for (const [name, answer, code, message] of rows) {
      const before = world.count('authority');
      world.authority = answer;
      assert.deepEqual(await world.sign(), refused(code, message), name);
      assert.equal(world.count('authority'), before + 1, name);
    }
    nothingSignedOrRelayed(world);
    world.authority = () => json(JSON.stringify(authorityAnswer()).padEnd(4096));
    assert.equal((await world.sign()).error.code, 'tp1_effect_context_required', '4,096 bytes is admitted');
  });
  await t.test('the pin contract: refresh always reads, failures drop the binding and advance the generation, digest follows the generation', async () => {
    let at = 1_000_000;
    let answer = () => json(authorityAnswer({ observedAt: at }));
    const reads = [];
    const transport = readTp1Transport(announced('http://127.0.0.1:1'), 'http://127.0.0.1:1', DACS_STORAGE_ANCHOR_CHAIN_IDENTITY);
    const pin = createTp1Pin({ transport, fetchImpl: async (url) => { reads.push(url); return answer(); }, clock: { now: () => at } });
    assert.throws(() => pin.digest(), { code: 'tp1_binding_required' });
    assert.throws(() => pin.check(BINDING), { code: 'tp1_binding_required' });
    await pin.ensure();
    const first = pin.digest();
    assert.equal(first, JSON.stringify([network, chainIdentity, pinVersion, 0]));
    await pin.ensure();
    assert.equal(reads.length, 1, 'ensure answers from the cache');
    await pin.refresh();
    assert.equal(reads.length, 2, 'refresh reads despite the cache');
    answer = () => json({ error: 'tp1_authority_failed' }, 409);
    await assert.rejects(pin.refresh(), { code: 'tp1_authority_failed' });
    assert.equal(pin.generation(), 1);
    assert.throws(() => pin.digest(), { code: 'tp1_binding_required' });
    answer = () => json(authorityAnswer({ observedAt: at }));
    await pin.ensure();
    assert.notEqual(pin.digest(), first);
    assert.throws(() => pin.check({ ...BINDING, network: 'other' }), { code: 'tp1_local_binding_changed' });
    assert.equal(pin.generation(), 2);
    assert.throws(() => pin.check(BINDING), { code: 'tp1_binding_required' });
    await pin.ensure();
    assert.equal(pin.check(BINDING), BINDING);
    pin.reset();
    assert.equal(pin.generation(), 3);
    assert.throws(() => pin.digest(), { code: 'tp1_binding_required' });
  });
  await t.test('the cache is used for 10,000 ms from the read and from the server observation, and never after', async () => {
    let at = 1_000_000, observedAt = at;
    const reads = [];
    const transport = readTp1Transport(announced('http://127.0.0.1:1'), 'http://127.0.0.1:1', DACS_STORAGE_ANCHOR_CHAIN_IDENTITY);
    let answer = () => json(authorityAnswer({ observedAt }));
    const pin = createTp1Pin({ transport, fetchImpl: async () => { reads.push(at); return answer(); }, clock: { now: () => at } });
    await pin.ensure();
    at += MAX_AGE_MS;
    await pin.ensure();
    assert.equal(reads.length, 1, 'admitted at 10,000 ms');
    at += 1;
    observedAt = at - MAX_AGE_MS;
    await pin.ensure();
    assert.equal(reads.length, 2, 'read again at 10,001 ms; an observation exactly 10,000 ms old is admitted');
    at += 1;
    observedAt = at;
    await pin.ensure();
    assert.equal(reads.length, 3, 'a young read of an observation now 10,001 ms old is read again');
    at += MAX_AGE_MS + 1;
    observedAt = at - MAX_AGE_MS - 1;
    await assert.rejects(pin.ensure(), { code: 'tp1_authority_stale' });
    const generation = pin.generation();
    assert.throws(() => pin.digest(), { code: 'tp1_binding_required' }, 'a failed fresh read drops the old binding');
    observedAt = at + MAX_AGE_MS + 1;
    await assert.rejects(pin.ensure(), { code: 'tp1_clock_mismatch' });
    assert.equal(pin.generation(), generation + 1);
    answer = () => json(authorityAnswer({ observedAt: at }));
    await pin.ensure();
  });
  await t.test('an observation 10,000 ms ahead of this device\'s clock is admitted and does not lengthen the cache', async () => {
    let at = 1_000_000, reads = 0;
    const observedAt = at + MAX_AGE_MS;
    const transport = readTp1Transport(announced('http://127.0.0.1:1'), 'http://127.0.0.1:1', DACS_STORAGE_ANCHOR_CHAIN_IDENTITY);
    const pin = createTp1Pin({ transport, fetchImpl: async () => { reads += 1; return json(authorityAnswer({ observedAt })); }, clock: { now: () => at } });
    await pin.ensure();
    await pin.ensure();
    assert.equal(reads, 1, 'reused at once although the observation is ahead');
    at += MAX_AGE_MS;
    await pin.ensure();
    assert.equal(reads, 1, 'cached for 10,000 ms from the read');
    at += 1;
    await pin.ensure();
    assert.equal(reads, 2, 'read again at 10,001 ms');
    at -= 1;
    await pin.ensure();
    assert.equal(reads, 3, 'read again when this device\'s clock steps back');
  });
  await t.test('right before a signature, a small step back of this device\'s clock keeps the reading; its real age, a long sleep and another reading do not', async () => {
    const start = 1_000_000;
    let at = start, passed = 0;
    const transport = readTp1Transport(announced('http://127.0.0.1:1'), 'http://127.0.0.1:1', DACS_STORAGE_ANCHOR_CHAIN_IDENTITY);
    const pin = createTp1Pin({ transport, fetchImpl: async () => json(authorityAnswer({ observedAt: at })), clock: { now: () => at, elapsed: () => passed } });
    assert.equal(pin.current(null), false, 'nothing was read yet');
    const binding = await pin.refresh();
    at -= 50;
    assert.equal(pin.current(binding), true, 'a step back of 50 ms');
    at = start - MAX_AGE_MS - 1;
    assert.equal(pin.current(binding), false, 'more than 10,000 ms behind the observation');
    at = start;
    passed = MAX_AGE_MS;
    assert.equal(pin.current(binding), true, 'read 10,000 ms ago');
    passed += 1;
    assert.equal(pin.current(binding), false, 'read 10,001 ms ago while this device\'s clock stood still');
    passed = 0;
    at = start + MAX_AGE_MS + 1;
    assert.equal(pin.current(binding), false, 'this device\'s clock moved on 10,001 ms during a sleep');
    at = start;
    const next = await pin.refresh();
    assert.deepEqual([pin.current(binding), pin.current(next)], [false, true], 'only the latest reading counts');
    pin.reset();
    assert.equal(pin.current(next), false, 'a dropped reading never counts');
  });
});

test('a delayed login approval refreshes the authority before signing', async (t) => {
  const w = await messages(t);
  const login = () => w.call('sign', w.challenge('account-login'));
  w.authority = (read) => read === 2 ? json({ error: 'tp1_authority_failed' }, 409) : undefined;
  assert.deepEqual(await login(), refused('tp1_authority_failed'));
  assert.equal(w.signatures.length, 0);
  assert.equal((await login()).success, true);
  assert.equal(w.signatures.length, 1);
});

test('under an approved TP-1 transport the CREATE, a listing publication, a non-native sendTransaction and each identity write are refused before consent, with nothing signed and no binding or relay request', async (t) => {
  await t.test('each is refused with its native-only code', async (t) => {
    const world = await tp1World(t);
    const transactions = [{ kind: DACS_STORAGE_ANCHOR_KIND }, { content: { type: 'storageProgram' } }, { content: { type: 'identity' } }];
    for (const tx of transactions) assert.equal((await world.session.request({ method: 'sendTransaction', params: [tx] })).error.code, 'held_for_review');
    for (const method of ['addGithubIdentity', 'addTwitterIdentity', 'removeWeb2Identity']) assert.equal((await world.session.request({ method, params: ['test'] })).error.code, 'unsupported');
    nothingSignedOrRelayed(world);
  });
  await t.test('CREATE stays held without consulting a failing authority', async (t) => {
    const world = await tp1World(t);
    world.authority = () => json({ error: 'tp1_authority_failed' }, 409);
    const result = await world.session.request({ method: 'sendTransaction', params: [{ kind: DACS_STORAGE_ANCHOR_KIND }] });
    assert.equal(result.error.code, 'held_for_review');
    assert.deepEqual(world.log, []);
    nothingSignedOrRelayed(world);
  });
});

test('a bind answer that differs from the record is refused even when nothing was pending', async (t) => {
  const rows = [['pinVersion', { ...BINDING, pinVersion: 'other-pin/1' }], ['network', { ...BINDING, network: 'demos-mainnet' }],
    ['chainIdentity', { ...BINDING, chainIdentity: OTHER_CHAIN }], ['no binding', undefined]];
  for (const [name, binding] of rows) {
    await t.test(`${name}: refused before the answer is used`, async () => {
      await checkPhase(binding);
    });
  }
  await checkPhase(BINDING, true);
});

test('a refused testnet session ignores relay access without signing or sending', async (t) => {
  const world = await tp1World(t, { changes: { chainIdentity: OTHER_CHAIN } });
  assert.equal(world.session.setRelayAccess('unused'), undefined);
  for (const method of PUBLIC_METHODS) {
    assert.deepEqual(await world.session.request({ method, params: [] }), refused('tp1_identity_unapproved'));
  }
  assert.deepEqual(world.log, []);
  assert.equal(Object.hasOwn(world.demos, '_doPost'), false);
});

const readTransfer = (session) => session.request({ method: 'readNativeTransfer', params: [{ hash: 'ab'.repeat(32) }] });

test('reopening the wallet drops the cached authority and relay capability', async (t) => {
  const world = await tp1World(t);
  const { session } = world;
  session.setRelayAccess('before-lock');
  assert.equal((await readTransfer(session)).success, true);
  const phrase = session.exportMnemonicForUser();
  session.lock();
  await session.importMnemonic(phrase);
  assert.equal((await readTransfer(session)).success, true);
  assert.deepEqual(world.bindingHeaders, ['before-lock', undefined]);
  assert.deepEqual(world.log, ['authority', 'readback', 'authority', 'readback']);
});

test('replacing the wallet or starting a new session sends no previous capability', async (t) => {
  const first = await tp1World(t);
  first.session.setRelayAccess('before-replacement');
  await first.session.create();
  assert.deepEqual(first.log, []);
  await readTransfer(first.session);
  assert.deepEqual(first.bindingHeaders, [undefined]);
  first.session.setRelayAccess('before-reload');
  const next = await tp1World(t);
  assert.deepEqual(next.log, []);
  await readTransfer(next.session);
  assert.deepEqual(next.bindingHeaders, [undefined]);
  assert.deepEqual(next.log, ['authority', 'readback']);
});

async function sessionWithoutRpcWrapper() {
  const url = new URL('../../public/portal/embedded-wallet/sdk-provider.mjs', import.meta.url);
  const source = await readFile(url, 'utf8');
  const wrapper = /^ {6}installEffectTransport\(demos, .*\n/gm;
  assert.equal(source.match(wrapper)?.length, 1);
  const copy = source.replace(wrapper, '').replaceAll("from './", "from '" + new URL('.', url).href)
    .replaceAll("from '../", "from '" + new URL('..', url).href);
  return (await import('data:text/javascript;base64,' + Buffer.from(copy).toString('base64'))).createSdkWalletSession;
}

test('the wallet sends relay access only to its origin and reports a denied binding once', async (t) => {
  await t.test('the pin ignores empty values and clears the header on reset', () => {
    const origin = 'https://portal.example';
    const transport = readTp1Transport(announced(origin), origin, DACS_STORAGE_ANCHOR_CHAIN_IDENTITY);
    const pin = createTp1Pin({ transport });
    assert.deepEqual(pin.relayHeaders(), {});
    pin.setRelayAccess('first');
    for (const value of [undefined, '', 3]) {
      pin.setRelayAccess(value);
      assert.deepEqual(pin.relayHeaders(), { 'x-dacs-relay-access': 'first' });
    }
    pin.reset();
    assert.deepEqual(pin.relayHeaders(), {});
  });
  for (const wrapped of [true, false]) {
    await t.test(wrapped ? 'the first runtime POST carries access' : 'without the wrapper the runtime omits access', async (t) => {
      const world = await tp1World(t, { createSession: wrapped ? createSdkWalletSession : await sessionWithoutRpcWrapper() });
      world.session.setRelayAccess('current');
      assert.equal((await world.send()).error.code, 'tp1_effect_context_required');
      assert.deepEqual(world.bindingHeaders, []);
      await world.demos._doPost(world.origin + RPC_PATH, { method: 'nodeCall', params: [{ message: 'getNetworkInfo' }] }, {});
      assert.equal(world.rpcHeaders.length, 1);
      assert.equal(world.rpcHeaders[0], wrapped ? 'current' : undefined);
    });
  }
  await t.test('a different origin is refused before any request and receives no capability', async (t) => {
    const world = await tp1World(t);
    const received = [];
    const other = await startRpcRelay(t, world.chain.url, [], received);
    world.session.setRelayAccess('local');
    await assert.rejects(world.demos._doPost(other + RPC_PATH, { method: 'nodeCall', params: [{ message: 'getNetworkInfo' }] }, {}),
      { code: 'tp1_local_binding_invalid' });
    assert.deepEqual(received, []);
  });
  await t.test('a held session installs no header or RPC wrapper', async (t) => {
    const world = await tp1World(t, { changes: { profile: 'testnet-held' } });
    assert.equal(world.session.setRelayAccess('unused'), undefined);
    assert.equal(Object.hasOwn(world.demos, '_doPost'), false);
    assert.deepEqual(world.log, []);
  });
  await t.test('a denied readback reports the relay refusal once', async (t) => {
    const world = await tp1World(t);
    world.session.setRelayAccess('expired');
    world.binding.readback = () => json({ error: 'relay_access_denied' }, 403);
    assert.equal((await world.send()).error.code, 'tp1_effect_context_required');
    assert.equal((await world.session.request({ method: 'readNativeTransfer', params: [{ hash: OTHER_CHAIN }] })).error.code, 'relay_access_denied');
    assert.deepEqual(world.bindingHeaders, ['expired']);
    assert.equal(world.count('tx-sign'), 0);
    assert.deepEqual(world.rpcHeaders, []);
  });
});

import { messages } from '../helpers/tp1-messages.mjs';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { createGate } from '../helpers/wallet-fence-doubles.mjs';
import { createDurableRecordStore } from '../../public/portal/embedded-wallet/effect-records.mjs';

test('the wallet classifies every request and records only effect signatures', async (t) => {
  const w = await messages(t);
  const source = await readFile(new URL('../../public/portal/embedded-wallet/sdk-provider.mjs', import.meta.url), 'utf8');
  const methods = new Set([...source.matchAll(/method === '([^']+)'/g)].map((m) => m[1]));
  for (const [, list] of source.matchAll(/const (?:IDENTITY_WRITES|TRANSACTION_METHODS|WRITES) = (\[.*?\]);/g)) {
    for (const method of JSON.parse(list.replaceAll("'", '"'))) methods.add(method);
  }
  const unsupported = ['addGithubIdentity', 'addTwitterIdentity', 'addDiscordIdentity', 'addTelegramIdentity', 'removeWeb2Identity',
    'inferWeb2Identity', 'inferXmIdentity', 'removeXmIdentity', 'signTransaction', 'pay', 'transfer', 'broadcast', 'confirm', 'getWeb2IdentityProofPayload'];
  assert.deepEqual(methods, new Set([...unsupported, 'sign', 'connect', 'sendTransaction', 'readNativeTransfer', 'readEffectHistory', 'resumeEffect', 'readLease', 'giveBackLease']));
  for (const method of unsupported) assert.equal((await w.call(method)).error.code, 'unsupported');
  const kinds = ['devnet-agreement-storage-create', 'devnet-settlement-evidence-storage-create', 'devnet-deliverable-storage-create',
    'devnet-demo-artifact-storage-create', DACS_STORAGE_ANCHOR_KIND];
  assert.deepEqual(new Set([...source.matchAll(/export const \w+_KIND = '([^']+)'/g)].map((m) => m[1])), new Set(kinds));
  // A payment and an Agreement CREATE need an approved operation; every other kind is held.
  const passKinds = new Set(['native', 'devnet-agreement-storage-create']);
  for (const tx of [...kinds.map((kind) => ({ kind })), { content: { type: 'native' } }, { content: { type: 'storageProgram' } }]) {
    const code = passKinds.has(tx.kind ?? tx.content.type) ? 'tp1_effect_context_required' : 'held_for_review';
    assert.equal((await w.call('sendTransaction', tx)).error.code, code, JSON.stringify(tx));
  }
  assert.deepEqual(w.requests, []);
  const login = w.challenge('account-login');
  for (const message of ['plain', login.replace(location.origin, 'https://other.invalid'), login + '\npurpose: link-wallet']) {
    assert.equal((await w.call('sign', message)).error.code, 'tp1_effect_context_required');
  }
  for (const invalid of [{ approvalRefresh: undefined }, { purpose: 'delegation', approvalRefresh: 1 }, { approval: null },
    { purpose: 'unknown' }, { submit: null }, { operationId: '' }, { approvalRevision: '' }, { approvalRevision: 'x'.repeat(129) }]) {
    for (const request of [w.sign, w.resume]) assert.equal((await request(invalid)).error.code, 'invalid_params');
  }
  assert.equal(w.consents.length + w.signatures.length + w.sent.length + w.indexedDB.opens, 0);
  for (const purpose of ['account-login', 'link-wallet']) assert.equal((await w.call('sign', w.challenge(purpose))).success, true);
  assert.equal(w.indexedDB.opens, 0);
  for (const purpose of ['identity-presentation', 'delegation', 'agreement', 'approval', 'create-claim', 'completion']) {
    const result = await w.sign({ purpose });
    assert.equal(result.data?.submitted, 'accepted', JSON.stringify(result));
    assert.equal(w.indexedDB.committedRecords(w.lane.replace('"approval"', JSON.stringify(purpose))).at(-1).kind, 'dispatch-acknowledged');
  }
  assert.deepEqual([w.signatures.length, w.sent.length], [8, 6]);
  await assert.rejects(w.demos.crypto.sign('ed25519', new Uint8Array(32)), { code: 'eb_inner_unarmed' });
});

async function heldMessage(t) {
  const w = await messages(t);
  w.afterSign = () => { w.stop = () => json({ stopped: true }); };
  assert.equal((await w.sign()).error.code, 'writes_stopped');
  w.stop = undefined;
  await w.reload();
  return w;
}

test('a different pin or approval revision cannot resume a held signature', async (t) => {
  const w = await heldMessage(t);
  assert.equal((await w.resume({ approvalRevision: 'changed' })).error.code, 'eb_resume_not_allowed');
  const lane = w.lane.replace('purchase', 'earlier');
  await createDurableRecordStore(w).append(lane, 0, { ...w.rows()[0], lane, operationId: 'earlier', pinVersion: 'retired' });
  assert.equal((await w.resume({ operationId: 'earlier' }, lane)).error.code, 'eb_resume_not_allowed');
  assert.equal((await w.history(lane)).data.identity.pinVersion, 'retired');
  assert.equal(w.sent.length, 0);
});

test('a second purchase times out behind the wallet fence without signing', async (t) => {
  const w = await messages(t), entered = createGate(), release = createGate();
  const first = w.sign({ submit: () => { entered.open(); return release.promise; } });
  await Promise.race([entered.promise, first.then(() => assert.fail('no dispatch'))]);
  w.locks.ignoreAbort = true;
  const second = w.sign({ operationId: 'other' });
  while (w.locks.requests < 2) await settle();
  w.clock.advance(10_000);
  assert.equal((await second).error?.code, 'tp1_fence_timeout');
  // The first submission was still open at the same moment, past its own dispatch deadline: it ends unknown.
  const answer = await first;
  assert.deepEqual([answer.error.code, answer.data], ['outcome_unknown', { lane: w.lane }]);
  release.open();
  await settle();
  assert.equal(w.signatures.length, 1);
});

test('only the approved message bytes reach the inner signer', async (t) => {
  const w = await messages(t);
  const sign = w.demos.signMessage.bind(w.demos);
  w.demos.signMessage = (_, options) => sign('different', options);
  assert.equal((await w.sign()).error.code, 'eb_inner_bytes_mismatch');
  assert.equal(w.signatures.length, 0);
  w.demos.signMessage = sign;
  assert.equal((await w.sign()).success, true);
  assert.deepEqual(w.signatures[0][1], new TextEncoder().encode('approve the displayed terms'));
});

test('failed, late, malformed and oversized stop replies prevent signing', async (t) => {
  const { createStopStateReader } = await import('../../public/portal/embedded-wallet/stop-state.mjs');
  const w = await messages(t);
  for (const stage of ['fetch', 'body']) {
    let alarm, aborted, cancelled;
    const pending = new Promise(() => {});
    const read = createStopStateReader({ clock: w.clock.now, clearTimer() {}, setTimer(fn, ms) { assert.equal(ms, 10000); alarm = fn; },
      fetchImpl: (path, init) => {
        assert.deepEqual([path, init.method, init.redirect, init.credentials], ['/portal/api/stop-state', 'POST', 'error', 'same-origin']);
        init.signal.onabort = () => { aborted = true; };
        return stage === 'fetch' ? pending : new Response(new ReadableStream({ cancel() { cancelled = true; } }));
      } });
    const answer = read();
    await settle();
    w.clock.advance(10000);
    alarm();
    assert.equal(await answer, true);
    assert.ok(aborted && (stage === 'fetch' || cancelled));
    w.stop = () => json({ stopped: true });
    assert.equal((await w.sign()).error.code, 'writes_stopped');
  }
  const body = '{"stopped":false}'.padEnd(257);
  for (const response of [() => { throw Error(); }, () => json({ stopped: 'false' }), () => json({ stopped: false, extra: 0 }),
    () => json({ stopped: false }, 403), () => json({ stopped: false }, 429), () => new Response('{"stopped":true,"stopped":false}'),
    () => new Response(body), () => new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(body.slice(0, 256))); c.enqueue(Uint8Array.of(32)); c.close();
    } }))]) {
    w.stop = response;
    assert.equal((await w.sign()).error.code, 'writes_stopped');
  }
  assert.equal(w.signatures.length, 0);
});

test('stop and authority changes at the final read prevent signing', async (t) => {
  const w = await messages(t);
  w.authority = (read) => read === 4 ? json({ error: 'tp1_authority_failed' }, 409) : undefined;
  assert.equal((await w.sign()).error.code, 'tp1_authority_failed');
  w.authority = () => { if (w.reads === 8) w.stop = () => json({ stopped: true }); };
  assert.equal((await w.sign()).error.code, 'writes_stopped');
  assert.equal(w.signatures.length, 0);
});

test('a stop after signing holds the signature across reload', async (t) => {
  const w = await heldMessage(t);
  assert.deepEqual((await w.history()).data.records.map((r) => r.kind), ['signed', 'signed-held']);
  assert.deepEqual([w.sent.length, w.signatures.length], [0, 1]);
});

test('only a fresh matching approval can resume retained bytes once', async (t) => {
  const w = await heldMessage(t), before = w.rows();
  const reads = w.requests.length;
  assert.equal((await w.resume({ approval: () => 'approval_consumed' })).error.code, 'approval_consumed');
  assert.equal(w.requests[reads], w.profile.authorityUrl);
  assert.equal((await w.resume({ approvalRefresh: async () => 'approval_consumed' })).error.code, 'approval_consumed');
  assert.equal((await w.resume({ approvalRefresh: undefined })).error.code, 'invalid_params');
  assert.equal((await w.resume({ purpose: 'delegation', approvalRefresh: undefined })).error.code, 'eb_resume_not_allowed');
  assert.deepEqual(w.rows(), before);
  assert.equal((await w.resume()).success, true);
  assert.equal((await w.resume()).error.code, 'eb_resume_not_allowed');
  assert.deepEqual(w.sent, [Buffer.from(before[0].bytes).toString('hex')]);
  assert.equal(w.signatures.length, 1);
  assert.ok(w.consents.at(-1).message.includes(JSON.parse(w.lane)[3]));
});

test('a started or unknown dispatch is never sent again', async (t) => {
  const w = await messages(t);
  const result = await w.sign({ submit() { throw Error('private'); } });
  assert.equal(result.error.code, 'outcome_unknown');
  assert.deepEqual(result.data, { lane: w.lane });
  assert.equal(w.rows().at(-1).kind, 'dispatch-unknown');
  await w.reload();
  assert.equal((await w.resume()).error.code, 'eb_resume_not_allowed');
  w.indexedDB.cutAt((rows) => rows[0]?.kind === 'dispatch-started', 'after');
  const lane = w.lane.replace('purchase', 'cut');
  void w.sign({ operationId: 'cut' });
  while (!w.indexedDB.dead) await settle();
  await w.reload();
  assert.equal((await w.history(lane)).data.records.at(-1).kind, 'dispatch-started');
  assert.equal((await w.resume({ operationId: 'cut' }, lane)).error.code, 'eb_resume_not_allowed');
  assert.deepEqual(w.sent, []);
});

test('a payment or Agreement CREATE of the pinned wallet is approved once and then binds inside the transaction pass', async (t) => {
  const provider = await readFile(new URL('../../public/portal/embedded-wallet/sdk-provider.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(provider, /if \(pin && \(tx\?\.content\?\.type === 'native'/, 'no guard refuses the pinned wallet at entry');
  for (const kind of ['pay', 'create']) {
    const w = await transactionWallet(t, kind);
    let entered;
    // Only a running pass reads the stop state, and only it lets the bind be authenticated.
    w.phase = (phase) => { if (phase === 'bind') entered = [w.prompts.length, w.stopReads > 0, w.inputs.length, w.rows().length]; };
    const answer = await w.send();
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    assert.deepEqual(entered, [1, true, 0, 0]);
    assert.deepEqual(w.rows().slice(0, 2).map((row) => row.kind), ['signing-started', 'signed']);
    w.restore();
  }
});

test('an explicit resume of a signed payment makes no request at all, also after a restart', async (t) => {
  for (const [arrange, state] of [[(w) => { w.lost = true; }, 'unknown'], [(w) => { w.onStop = () => { w.stopped = w.rows().some((row) => row.kind === 'signed'); }; }, 'withheld']]) {
    const w = await transactionWallet(t, 'pay');
    arrange(w);
    assert.equal((await w.send()).data.state, state);
    const records = w.rows(), calls = globalThis.fetch.mock.callCount(), signed = w.inputs.length + w.auths.length;
    for (const restart of [false, true]) {
      if (restart) await w.reload();
      const answer = await w.resume();
      assert.deepEqual([answer.success, answer.error.code, answer.data?.hash, answer.data?.state], [false, 'signed_relay_recovery_unavailable', w.signed.hash, state]);
      assert.deepEqual([w.rows(), globalThis.fetch.mock.callCount(), w.inputs.length + w.auths.length], [records, calls, signed]);
    }
    w.restore();
  }
});
