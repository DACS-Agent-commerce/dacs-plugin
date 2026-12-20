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
const refused = (code) => ({ success: false, data: null, error: { code, message: TP1_PIN_REFUSAL_MESSAGE } });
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
  world.sign = () => world.session.request({ method: 'sign', params: ['log in to the portal'] });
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
    assert.deepEqual(await world.send(), refused('tp1_identity_fixture'));
    nothingSignedOrRelayed(world);
  });
  await t.test('a bind answer with the fixture chain identity is refused before the transaction signature', async (t) => {
    const world = await tp1World(t);
    world.binding.bind = () => ({ binding: { ...BINDING, chainIdentity: DACS_STORAGE_ANCHOR_CHAIN_IDENTITY } });
    assert.deepEqual(await world.send(), refused('tp1_local_binding_changed'));
    assert.deepEqual([world.count('tx-sign'), world.count('approve'), world.count('signature'), world.count('release')], [0, 0, 0, 0]);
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

test('the approved record gives signatures and transmissions on every browser path', async (t) => {
  await t.test('a message is signed after one matching authority read', async (t) => {
    const world = await tp1World(t);
    const answer = await world.sign();
    assert.equal(answer.success, true, JSON.stringify(answer));
    assert.match(answer.data.signature, /^[0-9a-f]{128}$/);
    assert.deepEqual(world.log, ['authority', 'approve', 'message']);
    assert.deepEqual(world.session.getWriteProfile(), { profile: 'testnet-tp1', network, chainIdentity, pinVersion, evidenceMode: 'testnet-tp1-pinned',
      methods: ['sendTransaction', 'readNativeTransfer'], transactionKinds: ['native-send'], nativeOnly: true });
    assert.equal(world.session.getPublicAccount().evidenceMode, 'testnet-tp1-pinned');
  });
  await t.test('a native send whose three binding answers match passes the pin at every phase', async (t) => {
    const world = await tp1World(t);
    const answer = await world.send();
    assert.equal(answer.success, true, JSON.stringify(answer));
    assert.equal(world.chain.broadcasts.length, 1);
    assert.deepEqual(world.log.filter((e) => ['authority', 'bind', 'signature', 'broadcast', 'release'].includes(e)), ['authority', 'bind', 'signature', 'broadcast', 'release']);
    assert.ok(world.log.indexOf('rpc-auth') < world.log.indexOf('bind'));
  });
  for (const [phase, lease] of [['bind', false], ['signature', true], ['broadcast', true]]) {
    await t.test(`a ${phase} answer that differs from the record is refused before the next step`, async (t) => {
      const world = await tp1World(t);
      const answerOf = world.binding[phase];
      world.binding[phase] = (body) => ({ ...answerOf(body), binding: { ...BINDING, pinVersion: 'other-pin/1' } });
      assert.deepEqual(await world.send(), refused('tp1_local_binding_changed'));
      assert.equal(world.count('tx-sign'), phase === 'broadcast' ? 1 : 0);
      assert.equal(world.chain.broadcasts.length, 0);
      assert.equal(world.count('release'), lease ? 1 : 0);
      assert.equal(world.count('rpc-auth'), phase === 'bind' ? 1 : 2, 'only the bind and signature requests are authenticated');
    });
  }
  await t.test('a pending bind answer is checked before its hash and nonce are reported', async (t) => {
    const pending = { hash: 'f'.repeat(64), nonce: 3 };
    const differing = await tp1World(t);
    differing.binding.bind = () => ({ pending, binding: { ...BINDING, chainIdentity: OTHER_CHAIN } });
    assert.deepEqual(await differing.send(), refused('tp1_local_binding_changed'));
    const matching = await tp1World(t);
    matching.binding.bind = () => ({ pending, binding: BINDING });
    const kept = await matching.send();
    assert.deepEqual([kept.error.code, kept.data], ['outcome_unknown', pending]);
    for (const world of [differing, matching]) assert.deepEqual([world.count('tx-sign'), world.count('approve'), world.count('signature'), world.count('release')], [0, 0, 0, 0]);
  });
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
  await t.test('a signature-phase answer with another chain identity is refused before the transaction signature', async (t) => {
    const world = await tp1World(t);
    world.binding.signature = () => ({ leaseId: 'lease-1', binding: { ...BINDING, chainIdentity: OTHER_CHAIN } });
    assert.deepEqual(await world.send(), refused('tp1_local_binding_changed'));
    assert.deepEqual([world.count('tx-sign'), world.count('release')], [0, 1]);
  });
  await t.test('one session unlocked twice reads the authority again after the second unlock', async (t) => {
    const world = await tp1World(t);
    assert.equal((await world.sign()).success, true);
    assert.equal((await world.sign()).success, true);
    assert.equal(world.count('authority'), 1, 'a fresh answer is used again');
    const phrase = world.session.exportMnemonicForUser();
    world.session.lock();
    await world.session.importMnemonic(phrase);
    assert.equal((await world.sign()).success, true);
    assert.equal(world.count('authority'), 2);
  });
});

test('the first binding comes from the unsigned authority read, and no RPC authentication is signed before a binding exists', async (t) => {
  await t.test('nothing is computed, prompted, signed or relayed while the first read is pending', async (t) => {
    const world = await tp1World(t);
    logDigests(t, world);
    const held = heldAuthority(world);
    const sending = world.send();
    await held.requested;
    await settle();
    assert.deepEqual(world.log, ['authority']);
    held.answer(json(authorityAnswer()));
    const answer = await sending;
    assert.equal(answer.success, true, JSON.stringify(answer));
    assert.deepEqual(world.log.slice(0, 4), ['authority', 'digest', 'rpc-auth', 'bind']);
    const init = world.inits[0];
    assert.deepEqual([init.method, init.credentials, init.redirect, init.headers], ['GET', 'same-origin', 'error', undefined], 'the read is unsigned');
  });
  await t.test('a refused first read returns its code with nothing signed or relayed', async (t) => {
    const world = await tp1World(t);
    world.authority = () => json({ error: 'tp1_authority_timeout' }, 409);
    assert.deepEqual(await world.send(), refused('tp1_authority_timeout'));
    nothingSignedOrRelayed(world);
  });
  await t.test('a lock during the first read returns tp1_binding_required', async (t) => {
    const world = await tp1World(t);
    const held = heldAuthority(world);
    const sending = world.send();
    await held.requested;
    world.session.lock();
    held.answer(json(authorityAnswer()));
    assert.deepEqual(await sending, refused('tp1_binding_required'));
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
    assert.equal((await world.sign()).success, true);
    assert.equal(world.count('authority'), 2, 'the late answer installed nothing');
    assert.equal(world.count('message'), 1);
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
      nothingSignedOrRelayed(world);
      world.authority = () => json(authorityAnswer());
      assert.equal((await world.sign()).success, true);
      assert.equal(world.count('authority'), 2);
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
    ['an observation from the future', () => json(authorityAnswer({ observedAt: Date.now() + 60_000 })), 'tp1_authority_stale'],
  ];
  for (const member of ['profile', 'network', 'chainIdentity', 'pinVersion', 'recordDigest', 'observedAt']) {
    rows.push([`no ${member}`, () => json(authorityAnswer({ [member]: undefined })), 'tp1_authority_failed']);
  }
  await t.test('each refused answer returns its code, signs nothing, and the next call reads again', async (t) => {
    const world = await tp1World(t);
    for (const [name, answer, code] of rows) {
      const before = world.count('authority');
      world.authority = answer;
      assert.deepEqual(await world.sign(), refused(code), name);
      assert.equal(world.count('authority'), before + 1, name);
    }
    nothingSignedOrRelayed(world);
    world.authority = () => json(JSON.stringify(authorityAnswer()).padEnd(4096));
    assert.equal((await world.sign()).success, true, '4,096 bytes is admitted');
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
    observedAt = at + 1;
    await assert.rejects(pin.ensure(), { code: 'tp1_authority_stale' });
    assert.equal(pin.generation(), generation + 1);
    answer = () => json(authorityAnswer({ observedAt: at }));
    await pin.ensure();
  });
});

test('a delayed approval re-reads authority before each signature and native send signer', async (t) => {
  let at;
  const fakeClock = (world) => {
    const realNow = Date.now;
    at = realNow();
    Date.now = () => at;
    t.after(() => { Date.now = realNow; });
    return world;
  };
  for (const [method, signer] of [['sign', 'message'], ['getWeb2IdentityProofPayload', 'proof']]) {
    await t.test(`${method}: a failed fresh read after a long approval signs nothing, and a matching one signs once`, async (t) => {
      const world = fakeClock(await tp1World(t));
      const request = () => world.session.request({ method, params: method === 'sign' ? ['log in'] : [] });
      world.approve = async () => { at += MAX_AGE_MS + 1; world.authority = () => json({ error: 'tp1_authority_failed' }, 409); return true; };
      assert.deepEqual(await request(), refused('tp1_authority_failed'));
      assert.equal(world.count(signer), 0);
      world.authority = () => json(authorityAnswer());
      world.approve = async () => { at += MAX_AGE_MS + 1; return true; };
      assert.equal((await request()).success, true);
      assert.equal(world.count(signer), 1);
      assert.equal(world.count('authority'), 4, 'one read at entry and one after each approval');
    });
  }
  await t.test('sendTransaction: a failed fresh read after a long approval stops before the signature phase', async (t) => {
    const world = fakeClock(await tp1World(t));
    logDigests(t, world);
    world.approve = async () => { at += MAX_AGE_MS + 1; world.authority = () => json({ error: 'tp1_authority_failed' }, 409); return true; };
    assert.deepEqual(await world.send(), refused('tp1_authority_failed'));
    assert.deepEqual([world.count('rpc-auth'), world.count('signature'), world.count('tx-sign'), world.chain.broadcasts.length], [1, 0, 0, 0]);
    assert.deepEqual(world.log.slice(world.log.indexOf('approve')), ['approve', 'authority'], 'nothing is prepared for the signature phase after the approval');
  });
  await t.test('sendTransaction: a long wait inside the RPC-authentication digest re-reads before that signature', async (t) => {
    const world = fakeClock(await tp1World(t));
    logDigests(t, world, () => { at += MAX_AGE_MS + 1; world.authority = () => json({ error: 'tp1_authority_failed' }, 409); });
    assert.deepEqual(await world.send(), refused('tp1_authority_failed'));
    assert.deepEqual([world.count('rpc-auth'), world.count('bind'), world.count('approve'), world.count('tx-sign')], [0, 0, 0, 0]);
  });
  await t.test('sendTransaction: a long lease wait and a failed read before the transaction signer stop before signing', async (t) => {
    const world = fakeClock(await tp1World(t));
    const lease = world.binding.signature;
    world.binding.signature = (body) => { at += MAX_AGE_MS + 1; world.authority = () => json({ error: 'tp1_authority_failed' }, 409); return lease(body); };
    assert.deepEqual(await world.send(), refused('tp1_authority_failed'));
    assert.deepEqual([world.count('rpc-auth'), world.count('tx-sign'), world.chain.broadcasts.length, world.count('release')], [2, 0, 0, 1]);
  });
});

test('under an approved TP-1 transport the CREATE, a listing publication, a non-native sendTransaction and each identity write are refused before consent, with nothing signed and no binding or relay request', async (t) => {
  await t.test('each is refused with its native-only code', async (t) => {
    const world = await tp1World(t);
    const transactions = [{ kind: DACS_STORAGE_ANCHOR_KIND }, { content: { type: 'storageProgram' } }, { content: { type: 'identity' } }];
    for (const tx of transactions) assert.equal((await world.session.request({ method: 'sendTransaction', params: [tx] })).error.code, 'held_for_review');
    for (const method of ['addGithubIdentity', 'addTwitterIdentity', 'removeWeb2Identity']) assert.equal((await world.session.request({ method, params: ['test'] })).error.code, 'unsupported');
    nothingSignedOrRelayed(world);
  });
  await t.test('with a failing authority read the CREATE returns the read\'s code', async (t) => {
    const world = await tp1World(t);
    world.authority = () => json({ error: 'tp1_authority_failed' }, 409);
    assert.deepEqual(await world.session.request({ method: 'sendTransaction', params: [{ kind: DACS_STORAGE_ANCHOR_KIND }] }), refused('tp1_authority_failed'));
    nothingSignedOrRelayed(world);
  });
});

test('a bind answer that differs from the record is refused even when nothing was pending', async (t) => {
  const rows = [['pinVersion', { ...BINDING, pinVersion: 'other-pin/1' }], ['network', { ...BINDING, network: 'demos-mainnet' }],
    ['chainIdentity', { ...BINDING, chainIdentity: OTHER_CHAIN }], ['no binding', undefined]];
  for (const [name, binding] of rows) {
    await t.test(`${name}: refused before the answer is used`, async (t) => {
      const world = await tp1World(t);
      world.binding.bind = () => (binding === undefined ? {} : { binding });
      assert.deepEqual(await world.send(), refused('tp1_local_binding_changed'));
      assert.deepEqual(world.log, ['authority', 'rpc-auth', 'bind']);
      assert.equal((await world.sign()).success, true);
      assert.equal(world.count('authority'), 2, 'the next signing call reads the authority again');
    });
  }
  await t.test('the same answer equal to the record proceeds to the signature phase', async (t) => {
    const world = await tp1World(t);
    assert.equal((await world.send()).success, true);
    assert.deepEqual(world.log.slice(0, 3), ['authority', 'rpc-auth', 'bind']);
    assert.equal(world.count('signature'), 1);
  });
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
  const wrapper = /^ {4}if \(pin && typeof demos\._doPost.*?^ {4}}\n/gms;
  assert.equal(source.match(wrapper)?.length, 1);
  const copy = source.replace(wrapper, '').replaceAll("from './", "from '" + new URL('.', url).href);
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
      assert.equal((await world.send()).success, true);
      assert.deepEqual(world.bindingHeaders, Array(4).fill('current'));
      assert.ok(world.rpcHeaders.length > 0);
      assert.equal(world.rpcHeaders[0], wrapped ? 'current' : undefined);
    });
  }
  await t.test('a different origin receives no capability', async (t) => {
    const world = await tp1World(t);
    const received = [];
    const other = await startRpcRelay(t, world.chain.url, [], received);
    world.session.setRelayAccess('local');
    await world.demos._doPost(other + RPC_PATH, { method: 'nodeCall', params: [{ message: 'getNetworkInfo' }] }, {});
    assert.deepEqual(received, [undefined]);
  });
  await t.test('a held session installs no header or RPC wrapper', async (t) => {
    const world = await tp1World(t, { changes: { profile: 'testnet-held' } });
    assert.equal(world.session.setRelayAccess('unused'), undefined);
    assert.equal(Object.hasOwn(world.demos, '_doPost'), false);
    assert.deepEqual(world.log, []);
  });
  await t.test('a denied bind stops the send before the transaction signature', async (t) => {
    const world = await tp1World(t);
    world.session.setRelayAccess('expired');
    world.binding.bind = () => json({ error: 'relay_access_denied' }, 403);
    assert.equal((await world.send()).error.code, 'relay_access_denied');
    assert.deepEqual(world.bindingHeaders, ['expired']);
    assert.equal(world.count('tx-sign'), 0);
    assert.deepEqual(world.rpcHeaders, []);
  });
});
