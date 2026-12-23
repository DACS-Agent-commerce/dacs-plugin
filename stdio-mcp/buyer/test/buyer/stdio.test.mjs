import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Server } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answer, cli, directory, keyless, reset, session } from './pty-child.test.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CLAIM, LISTING_ID, createDirectoryClient } from '../../src/directory.mjs';
import { projectBuyerListing } from '../../src/listing.mjs';
import { createPageDouble } from '../helpers/page-double.mjs';
import { record, row, signedListing } from './fixtures/listing.mjs';

const names = ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status'];
const seller = 'did:demos:agent:' + 'a'.repeat(64);
const coords = { listingId: 'report', version: 1, seller };
const purchaseId = 'purchase-one';
const link = 'http://localhost/approval/private';

/** Show a Listing through the real projection, held, with a check that no Listing of these cases may reach. */
const projectListing = (result, request) => projectBuyerListing(result, { request, verifier: { verify: assert.fail }, activation: 'held', mode: 'keystore' });
async function tools(t, deps) {
  const { createBuyerServer } = await import('../../src/server.mjs');
  const server = createBuyerServer({ clock: () => 123, terminal: { acquire: assert.fail }, projectListing, ...deps });
  const [host, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'buyer-test', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(host);
  await client.connect(peer);
  return Object.assign((name, args) => client.callTool({ name, arguments: args }), { list: () => client.listTools() });
}

function expectResult(result, expected, isError = false) {
  assert.equal(result.isError ?? false, isError);
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(expected) }]);
}

test('the buyer server registers exactly the four tool names and no demos_dacs_* tool', async t => {
  const registrations = t.mock.method(McpServer.prototype, 'registerTool');
  const connect = t.mock.method(McpServer.prototype, 'connect', assert.fail);
  const { TOOL_NAMES, createBuyerServer } = await import('../../src/server.mjs');
  const server = createBuyerServer({ buyer: {}, projectListing, transport: { start: assert.fail } });
  assert.ok(server instanceof McpServer);
  assert.equal(server.server.transport, undefined);
  assert.equal(connect.mock.callCount(), 0);
  assert.deepEqual(TOOL_NAMES, names);
  assert.deepEqual(registrations.mock.calls.map(call => call.arguments[0]), names);
  for (const { this: receiver, arguments: [name, config] } of registrations.mock.calls) {
    assert.equal(receiver, server);
    assert.equal(config.annotations.readOnlyHint, name !== 'dacs_buy');
    if (name === 'dacs_buy') {
      for (const word of [...Object.keys(coords), 'dacs_get_listing']) assert.ok(config.description.includes(word));
    }
  }
  await server.close();
});

test('buy and status handlers pass the agreed arguments to the buyer and return only the agreed result fields', async t => {
  const calls = [];
  let refusal;
  const view = { purchaseId, status: 'pending', outcome: null };
  function record(method, ...args) {
    calls.push([method, ...args]);
    if (refusal) throw Error(refusal);
    return { ...view, url: link, sellerText: 'private' };
  }
  const call = await tools(t, { buyer: { buy: record.bind(null, 'buy'), status: record.bind(null, 'status') } });
  expectResult(await call('dacs_buy', coords), view);
  view.outcome = 'refused';
  expectResult(await call('dacs_purchase_status', { purchaseId }), view);
  for (const args of [{ request: 'custom' }, { approve: true }, { resume: true }, { purchaseId }]) {
    assert.equal((await call('dacs_buy', { ...coords, ...args })).isError, true);
  }
  for (const args of [{}, { purchaseId: '' }, { purchaseId, request: 'custom' }]) {
    assert.equal((await call('dacs_purchase_status', args)).isError, true);
  }
  assert.deepEqual(calls, [['buy', coords], ['status', purchaseId]]);
  for (refusal of ['funded_purchase_unavailable', 'approval_expiry_invalid', 'directory_origin_required',
    'testnet_admission_refused', 'approval_terminal_unavailable']) {
    expectResult(await call('dacs_buy', coords), { error: refusal }, true);
  }
  assert.equal(calls.length, 7);
});

test('buy names every missing coordinate without calling the buyer', async t => {
  let calls = 0;
  const call = await tools(t, { buyer: { buy() { calls++; } }, getListing: () => ({ coordinates: coords }) });
  await call('dacs_get_listing', coords);
  for (const fields of [['listingId'], ['version'], ['seller'], Object.keys(coords)]) {
    const args = { ...coords };
    for (const field of fields) delete args[field];
    const result = await call('dacs_buy', args);
    assert.equal(calls, 0);
    expectResult(result, { error: 'listing_coordinates_required', message: 'Missing ' + fields.join(', ') }, true);
  }
});

test('buy reports only recognized coordinate problems from the engine', async t => {
  const fields = ['listingId:missing', 'version:wrong', 'seller:wrong', 'extra',
    'unknown:wrong', 'seller:' + link, 'version:wrong\nprivate', 'private', null, { field: link }];
  const buy = () => { throw Object.assign(Error('invalid_listing_coordinates'), { fields }); };
  const call = await tools(t, { buyer: { buy } });
  expectResult(await call('dacs_buy', coords), {
    error: 'invalid_listing_coordinates', message: 'listingId:missing, version:wrong, seller:wrong, extra',
  }, true);
});

test('every tool refuses malformed input with a closed code and repeats nothing the caller sent', async t => {
  const handled = [], sent = 'private_token';
  const record = name => { handled.push(name); return { purchaseId, status: 'pending', outcome: null }; };
  const [search, get, buy, status] = names;
  const call = await tools(t, { directoryClient: { search: () => record(search) }, getListing: () => record(get),
    buyer: { buy: () => record(buy), status: () => record(status) } });
  const refused = { error: 'buyer_operation_refused' };
  const wrong = message => ({ error: 'invalid_listing_coordinates', message });
  const without = name => Object.fromEntries(Object.entries(coords).filter(([key]) => key !== name));
  const [withoutId, withoutVersion, withoutSeller] = ['listingId', 'version', 'seller'].map(without);
  const cases = [
    ...[{ query: 7 }, { category: [sent] }, { seller: sent }, { limit: sent }, { cursor: { [sent]: sent } }, { [sent]: sent }]
      .map(args => [search, args, refused]),
    ...[{ listingId: 7 }, { listingId: '.' }, { listingId: '..' }, { version: sent }, { version: null }, { seller: [sent] },
      { [sent]: sent }].map(change => [get, { ...coords, ...change }, refused]),
    ...[withoutId, withoutVersion, withoutSeller, {}, undefined].map(args => [get, args, refused]),
    ...[[{ listingId: 7 }, 'listingId:wrong'], [{ listingId: '.' }, 'listingId:wrong'], [{ listingId: '..' }, 'listingId:wrong'],
      [{ version: sent }, 'version:wrong'], [{ version: null }, 'version:wrong'], [{ seller: [sent] }, 'seller:wrong'],
      [{ [sent]: sent }, 'extra'], [{ version: sent, [sent]: sent, [link]: link }, 'version:wrong, extra']]
      .map(([change, message]) => [buy, { ...coords, ...change }, wrong(message)]),
    ...[withoutId, withoutVersion, withoutSeller].map((args, i) => [buy, args,
      { error: 'listing_coordinates_required', message: 'Missing ' + Object.keys(coords)[i] }]),
    ...[{}, undefined, { purchaseId: '' }, { purchaseId: 7 }, { purchaseId: { [sent]: sent } }, { purchaseId, [sent]: sent }]
      .map(args => [status, args, refused]),
  ];
  for (const [name, args, expected] of cases) expectResult(await call(name, args), expected, true);
  assert.deepEqual(handled, []);
  // dacs_search has no required field, so an empty call is valid.
  for (const [i, args] of [undefined, coords, coords, { purchaseId }].entries()) await call(names[i], args);
  assert.deepEqual(handled, names);
});

test('the published input schemas stay strict', async t => {
  const { tools: published } = await (await tools(t, { buyer: {} })).list();
  const shapes = published.map(({ name, inputSchema: { type, additionalProperties, required = [], properties } }) =>
    [name, type, additionalProperties, required, properties]);
  const text = (minLength, maxLength) => ({ type: 'string', minLength, ...(maxLength && { maxLength }) });
  const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
  const listing = { listingId: { type: 'string', pattern: LISTING_ID.source },
    version: integer(1, Number.MAX_SAFE_INTEGER), seller: text(1, 200) };
  assert.deepEqual(shapes, [
    [names[0], 'object', false, [], { query: text(1, 200), category: text(1, 64),
      seller: { type: 'string', pattern: CLAIM.source }, limit: integer(1, 50), cursor: { type: 'string' } }],
    [names[1], 'object', false, Object.keys(coords), listing],
    [names[2], 'object', false, [], listing],
    [names[3], 'object', false, ['purchaseId'], { purchaseId: text(1) }],
  ]);
});

test('unknown buyer errors map to buyer_operation_refused without raw text or approval links', async t => {
  let message;
  const fail = async () => { throw Error(message); };
  const call = await tools(t, { buyer: { buy: fail, status: fail }, directoryClient: { search: fail }, getListing: fail });
  for (message of ['private_token', 'seller refused ' + link, 'listing_coordinates_required']) {
    for (const [i, args] of [{}, coords, coords, { purchaseId }].entries()) {
      expectResult(await call(names[i], args), { error: 'buyer_operation_refused' }, true);
    }
  }
});

test('discovery handlers bound inputs and preserve closed Listing causes without wallet access', async t => {
  let reads = 0, effects = 0, listing;
  const touch = () => { effects++; };
  const row = { ...coords, seller: { primaryClaim: seller }, contentHash: 'b'.repeat(64), status: 'active',
    anchor: { kind: 'storage', locator: 'example' }, offering: { title: 'Report' }, raw: link };
  const directoryClient = createDirectoryClient({ origin: 'https://directory.invalid', fetchImpl: async url => {
    reads++;
    const params = new URL(url).searchParams;
    assert.equal(params.get('primaryClaim'), seller);
    assert.equal(params.get('limit'), '20');
    return Response.json({ listings: [row, { ...row, revocation: {} }, ...Array(200).fill(row)], raw: link });
  } });
  const getListing = (...args) => { reads++; assert.deepEqual(args, [coords]); return listing; };
  const call = await tools(t, { directoryClient, getListing, buyer: { buy: touch, status: touch },
    wallet: { start: touch, purchase: touch }, journal: { update: touch } });
  for (const args of [{ query: 'x'.repeat(201) }, { category: 'x'.repeat(65) }, { seller: 'wrong' },
    { limit: 0 }, { limit: 51 }, { cursor: '01' }, { origin: link }]) {
    assert.equal((await call('dacs_search', args)).isError, true);
  }
  for (const args of [{ listingId: '..' }, { version: '1' }, { version: 0 }, { seller: '' }, { approve: true }]) {
    assert.equal((await call('dacs_get_listing', { ...coords, ...args })).isError, true);
  }
  assert.equal(reads, 0);
  const search = await call('dacs_search', { seller });
  assert.equal(search.structuredContent.listings.length, 200);
  assert.equal(search.structuredContent.listings[0].title, 'Report');
  assert.equal(search.structuredContent.listings[1].contractProblem, 'revocation_on_active_row');
  assert.equal(search.structuredContent.verified, false);
  assert.ok(!JSON.stringify(search).includes(link));
  for (const details of [{ directoryCause: 'directory_http_status', directoryStatus: 503 },
    { directoryCause: 'directory_listing_ambiguous' }, { reason: 'revocation_on_active_row' }]) {
    listing = { reason: 'directory_unavailable', purchaseReason: 'directory_unavailable', purchasable: false,
      fundedPurchaseAvailable: false, checks: [{ check: 'directory_summary', decision: 'fail' }], ...details };
    expectResult(await call('dacs_get_listing', coords), listing);
  }
  assert.equal(reads, 4);
  assert.equal(effects, 0);
});

const compose = async (...args) => (await import('../../src/server.mjs')).createBuyerServerFromEnv(...args);
const composed = ['keystore', 'reader'];
const effects = events => events.filter(e => ['start', 'purchase'].includes(e));
function purchase(reply, id, status = 'simulated_complete') {
  // The random ID can contain any of these words by chance, so it is checked by its form and only it is taken out.
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const parts = JSON.stringify(reply).split(id);
  assert.equal(parts.length, 3, 'the ID appears once in each result format');
  assert.doesNotMatch(parts.join('<id>'), /terms|title|request|receipt|intent|fee|stored seller|Synthetic report|fixed-text|https?:|bearer|\/a\//i);
  expectResult(reply, { purchaseId: id, status, outcome: status === 'simulated_complete' ? status : null });
}
test('official MCP client drives stdio fixture seller, two approvals, status and exactly two fake wallet calls', async () => {
  const h = await cli(), evidenceMode = 'simulated-fixture', listingId = 'fixture-report';
  assert.deepEqual(h.before, composed);
  expectResult(h.search, { evidenceMode, discoveryOnly: true, verified: false, listings: [{ listingId, version: 1, seller: 'fixture-seller' }] });
  expectResult(h.quote, { listingId, evidenceMode, verified: false });
  assert.deepEqual(h.events.filter(e => ['yes', 'start', 'purchase'].includes(e)), ['yes', 'start', 'yes', 'purchase']);
  purchase(h.buy, h.buy.structuredContent.purchaseId);
  purchase(h.status, h.buy.structuredContent.purchaseId);
});
test('an invalid buyer wallet mode refuses startup', async t => {
  const s = reset(), connect = t.mock.method(McpServer.prototype, 'connect');
  for (const mode of [' keystore', 'other', null]) await assert.rejects(compose({ DACS_BUYER_WALLET_MODE: mode }), { message: 'wallet_mode_invalid' });
  assert.deepEqual(s.events, []);
  assert.equal(connect.mock.callCount(), 0);
});
test('the buyer refuses a non-testnet network before opening a runtime', async () => {
  const s = reset();
  for (const mode of [undefined, '', 'keystore']) {
    await assert.rejects(compose({ ...bare, DACS_BUYER_WALLET_MODE: mode, DACS_BUYER_NETWORK: 'other' }, untouched), { message: 'non_testnet_refused' });
  }
  assert.deepEqual(s.events, []);
});
test('nobody outside is told about approvals or receipts: an observer that a caller passes is never called', async t => {
  const s = await session(t, { deps: { observe: assert.fail } });
  s.result = s.buy();
  for (const i of [0, 1]) await answer(await s.link(i));
  purchase(await s.result, s.saved.purchaseId);
});
test('the registered four-tool server is the server connected to stdio', async t => {
  const fetchFixture = `globalThis.fetch = async url => { console.error(new URL(url).origin); return Response.json({ listings: [] }); };`;
  const h = await shipped(t, bare, 'data:text/javascript,' + encodeURIComponent(fetchFixture));
  assert.deepEqual(h.names, names);
  const search = await h.call('dacs_search', {});
  assert.equal(search.isError, false);
  assert.deepEqual(search.structuredContent.listings, []);
  expectResult(await h.call('dacs_purchase_status', { purchaseId }), walletRequired, true);
  assert.equal(h.diagnostics(), bare.DACS_DIRECTORY_ORIGIN + '\n');
});

const entry = fileURLToPath(new URL('../../src/server.mjs', import.meta.url));
const bare = { DACS_DIRECTORY_ORIGIN: 'https://directory.invalid' };
const walletRequired = { code: 'wallet_mode_required' };
/** Options no refused or wallet-less start may read. */
const trap = name => ({ get() { throw Error('read ' + name); }, enumerable: true });
const untouched = Object.defineProperties({}, Object.fromEntries(['terminal', 'runtimeDeps', 'transport', 'clock'].map(name => [name, trap(name)])));

/** Connect to the shipped entry over pipes with no setting but the given ones. */
async function shipped(t, env, preload) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...preload ? ['--import', preload] : [], entry], env, stderr: 'pipe' });
  const client = new Client({ name: 'pipe', version: '1' });
  let diagnostics = '';
  transport.stderr.on('data', chunk => { diagnostics += chunk; });
  t.after(() => client.close());
  await client.connect(transport);
  return { names: (await client.listTools()).tools.map(tool => tool.name), diagnostics: () => diagnostics,
    call: (name, args) => client.callTool({ name, arguments: args }) };
}

// Runs in its own process, so its list holds every module the server loads and nothing a test loaded before.
const probe = `
  import { registerHooks } from 'node:module';
  const loaded = [], fetched = [];
  registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
  const { createBuyerServerFromEnv } = await import(process.argv[3]);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const refuse = name => ({ get() { throw Error('read ' + name); } });
  const runtimeDeps = Object.defineProperties({ fetchImpl: async url => { fetched.push(new URL(url).origin); return Response.json({ listings: [] }); } },
    { loadKeystore: refuse('loadKeystore'), openWallet: refuse('openWallet'), observe: refuse('observe'), now: refuse('now') });
  const options = Object.defineProperties({ runtimeDeps }, { terminal: refuse('terminal'), transport: refuse('transport'), clock: refuse('clock') });
  const server = await createBuyerServerFromEnv(JSON.parse(process.argv[1]), options);
  const [host, peer] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 'probe', version: '1' });
  await server.connect(host);
  await client.connect(peer);
  const replies = [], before = fetched.length;
  for (const [name, args] of JSON.parse(process.argv[2])) replies.push(await client.callTool({ name, arguments: args }));
  await client.close();
  const own = loaded.filter(url => url.includes('/buyer/src/')).map(url => url.split('/').at(-1)).sort();
  console.log(JSON.stringify({ own, before, fetched, replies }));
`;

async function withoutWallet(t, setting) {
  const state = join(directory(t), 'state'), env = { ...bare, ...setting, DEMOS_STATE_DIR: state, DEMOS_KEYSTORE: join(state, 'wallet.json') };
  const h = await shipped(t, env);
  assert.deepEqual(h.names, names);
  expectResult(await h.call('dacs_get_listing', coords), { error: 'buyer_operation_refused' }, true);
  expectResult(await h.call('dacs_buy', coords), walletRequired, true);
  expectResult(await h.call('dacs_purchase_status', { purchaseId }), walletRequired, true);
  assert.equal(h.diagnostics(), '');

  const calls = [['dacs_get_listing', coords], ['dacs_buy', coords], ['dacs_purchase_status', { purchaseId }], ['dacs_search', {}]];
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify(env), JSON.stringify(calls), entry],
    { cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  const { own, before, fetched, replies: [listing, buy, status, search] } = JSON.parse(child.stdout);
  // Neither the engine nor the runtime, a page, a wallet or a journal is ever loaded.
  assert.deepEqual(own, ['approval-terminal.mjs', 'directory.mjs', 'server.mjs', 'tools-discovery.mjs']);
  expectResult(listing, { error: 'buyer_operation_refused' }, true);
  for (const reply of [buy, status]) expectResult(reply, walletRequired, true);
  assert.deepEqual([search.isError, search.structuredContent.listings], [false, []]);
  assert.deepEqual([before, fetched], [0, [bare.DACS_DIRECTORY_ORIGIN]]);
  assert.equal(existsSync(state), false);

  let reads = 0;
  const runtimeDeps = { fetchImpl() { reads++; } };
  for (const [origin, code] of [[undefined, 'directory_origin_required'], ['', 'directory_origin_required'], ['http://private.invalid', 'directory_origin_refused']]) {
    await assert.rejects(compose({ ...setting, DACS_DIRECTORY_ORIGIN: origin }, { runtimeDeps }), { message: code });
  }
  assert.equal(reads, 0);
}
test('wallet mode absent', t => withoutWallet(t, {}));
test('wallet mode empty', t => withoutWallet(t, { DACS_BUYER_WALLET_MODE: '' }));

test('direct server without buyer', async t => {
  const { createBuyerServer } = await import('../../src/server.mjs');
  const register = t.mock.method(McpServer.prototype, 'registerTool');
  const deps = Object.defineProperties({}, Object.fromEntries(['wallet', 'terminal', 'directoryClient', 'getListing', 'projectListing', 'clock'].map(name => [name, trap(name)])));
  for (const missing of [undefined, {}, { buyer: null }, deps]) {
    assert.throws(() => createBuyerServer(missing), error => error instanceof TypeError && error.message === 'buyer_required');
  }
  assert.equal(register.mock.callCount(), 0);
  // The fixed refusal belongs to two handlers. The same value from any other handler is an ordinary result.
  const same = async () => walletRequired;
  const call = await tools(t, { buyer: { buy: same, status: same }, getListing: same, projectListing: async result => result });
  expectResult(await call('dacs_get_listing', coords), walletRequired, false);
  expectResult(await call('dacs_buy', coords), { error: 'buyer_operation_refused' }, true);
  expectResult(await call('dacs_purchase_status', { purchaseId }), { error: 'buyer_operation_refused' }, true);
});

const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pipe', version: '1' } } }) + '\n';
async function startupRefused(t, setting, code) {
  const s = reset(), register = t.mock.method(McpServer.prototype, 'registerTool');
  await assert.rejects(compose({ ...bare, ...setting }, untouched), { message: code });
  assert.deepEqual([s.events, register.mock.callCount()], [[], 0]);
  register.mock.restore();

  const child = spawn(process.execPath, [entry], { env: { ...bare, ...setting } }), output = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => { output[name] += chunk; });
  child.stdin.on('error', () => {}); // the process may leave before it reads
  child.stdin.write(initialize);
  try {
    const [status] = await once(child, 'close', { signal: AbortSignal.timeout(15_000) });
    assert.deepEqual([status, output], [1, { stdout: '', stderr: 'Buyer startup refused\n' }]);
  } finally { child.kill('SIGKILL'); }
}
test('invalid and old offline wallet modes', async t => {
  for (const mode of ['other', ' keystore', 'offline']) await startupRefused(t, { DACS_BUYER_WALLET_MODE: mode }, 'wallet_mode_invalid');
});
test('fixture origin present empty and nonempty', async t => {
  for (const [origin, mode] of [['', {}], ['http://127.0.0.1:9', {}], ['', { DACS_BUYER_WALLET_MODE: 'other' }], ['', { DACS_BUYER_WALLET_MODE: 'keystore' }]]) {
    await startupRefused(t, { DACS_BUYER_FIXTURE_ORIGIN: origin, ...mode }, 'fixture_origin_refused');
  }
});

test('over the verified Listing reader each wallet call waits for its own page decision', async t => {
  let next = 0;
  const s = await session(t, { chain: true }), pages = createPageDouble({ readLink: () => s.link(next++) });
  s.result = s.buy();
  for (const made of [[], ['start']]) {
    pages.hold();
    const decision = pages.approve();
    await s.link(made.length);
    assert.deepEqual(effects(s.events), made);
    pages.release();
    await decision;
  }
  const { purchaseId: id } = (await s.result).structuredContent;
  purchase(await s.result, id);
  purchase(await s.call('dacs_purchase_status', { purchaseId: id }), id);
  assert.deepEqual([pages.cardsShown(), ...effects(s.events)], [2, 'start', 'purchase']);
  for (const read of ['getStorageProgram', 'getAddressNonce']) assert.ok(s.requests.includes(read), read);
  assert.ok(!s.events.includes('elicit'));
});
test('a denied page or a lost terminal at either approval makes no further wallet call', async t => {
  for (const step of [1, 2]) for (const refusal of ['denied', 'terminal']) {
    let next = 0, s;
    const pages = createPageDouble({ readLink: () => s.link(next++), unavailableAt: refusal === 'terminal' ? step : null });
    s = await session(t, { chain: true, deps: refusal === 'terminal' ? { terminal: pages.terminal } : {} });
    s.result = s.buy();
    if (step === 2) await pages.approve();
    if (refusal === 'denied') await pages.deny();
    // A further page would mean that the purchase went on. Without a terminal the refused approval has no page itself.
    const reply = await Promise.race([s.result, s.active[refusal === 'terminal' ? step - 1 : step]?.promise ?? s.result]);
    expectResult(reply, { error: refusal === 'denied' ? ['first', 'second'][step - 1] + '_approval_declined' : 'approval_terminal_unavailable' }, true);
    if (refusal === 'denied') assert.equal(s.reason, ['first', 'second'][step - 1] + '_approval_declined');
    assert.deepEqual(effects(s.events), step === 1 ? [] : ['start']);
    assert.ok(!s.events.includes('elicit'));
  }
});
test('the wallet keeps funded purchases on hold before any page opens', async t => {
  const s = await session(t, { held: true });
  const opened = s.active[0].promise.then(() => assert.fail('a page opened'));
  expectResult(await Promise.race([s.buy(), opened]), { error: 'funded_purchase_unavailable' }, true);
  assert.deepEqual([s.events, s.links], [composed, []]);
  const h = await cli({ held: true, elicit: true });
  expectResult(h.buy, { error: 'funded_purchase_unavailable' }, true);
  assert.deepEqual([h.pages, h.elicited, h.before, effects(h.events)], [0, 0, composed, []]);
});

// Expected failures, listed in expected-failures.json: the funded hold answers before the first approval.
const early = code => `buyer/src/server.mjs answered ${code} before the first approval page`;
test('page unavailable with elicitation-capable client', async t => {
  const s = await session(t, { held: true, deps: { terminal: createPageDouble({ unavailableAt: 1 }).terminal } });
  const { error } = (await s.buy()).structuredContent;
  assert.ok(error === 'approval_terminal_unavailable', early(error));
  assert.deepEqual([s.links, effects(s.events), s.events.includes('elicit')], [[], [], false]);
});
test('keystore local-page Approval 1 and 2 success', async t => {
  let next = 0;
  const s = await session(t, { held: true }), pages = createPageDouble({ readLink: () => s.link(next++) });
  s.result = s.buy();
  const first = await Promise.race([s.result, s.active[0].promise]);
  assert.ok(typeof first === 'string', early(first.structuredContent?.error));
  for (const made of [[], ['start']]) {
    await s.link(made.length);
    assert.deepEqual(effects(s.events), made);
    await pages.approve();
  }
  assert.equal((await s.result).isError, false);
  assert.deepEqual([pages.cardsShown(), effects(s.events), s.events.includes('elicit')], [2, ['start', 'purchase'], false]);
});
test('default-clock approval lasts five minutes and refuses at its deadline', async t => {
  assert.deepEqual(effects((await cli()).events), ['start', 'purchase']);
  for (const invalid of [NaN, -1, 0.1, Number.MAX_SAFE_INTEGER]) {
    const s = await session(t, { invalid });
    expectResult(await s.buy(), { error: 'approval_expiry_invalid' }, true);
    assert.deepEqual([s.links.length, ...effects(s.events)], [0]);
  }
  for (const step of [0, 1]) for (const delta of [0, -1]) for (const method of ['GET', 'POST']) {
    const s = await session(t);
    s.result = s.buy();
    if (step) { const first = await s.link(0); s.clock++; await answer(first); }
    const url = await s.link(step);
    s.clock += 300_000 + delta;
    const status = method === 'POST' ? await answer(url) : await fetch(url).then(r => r.status, () => 0);
    assert.equal(status === 200, delta === -1);
    if (delta && method === 'GET') assert.equal(await answer(url), 200);
    if (delta && !step) await answer(await s.link(1));
    await s.result;
    assert.equal(effects(s.events).length, delta ? (step ? 1 : 2) : step);
  }
});
test('the purchase status tool reads an existing purchase through the real engine', async t => {
  const s = await session(t);
  s.result = s.buy();
  const first = await s.link(0), id = s.saved.purchaseId;
  assert.equal(s.saved.request, 'fixed-text (no service input)');
  assert.equal(s.saved.terms.listingId, 'fixture-report');
  const status = () => s.call('dacs_purchase_status', { purchaseId: id });
  purchase(await status(), id, 'awaiting_first_approval');
  assert.deepEqual(effects(s.events), []);
  await answer(first);
  await answer(await s.link(1));
  purchase(await s.result, id);
  purchase(await status(), id);
  assert.deepEqual([s.links.length, ...effects(s.events)], [2, 'start', 'purchase']);
});
test('unknown and interrupted purchases stay read-only after restart', async t => {
  const original = await session(t);
  original.result = original.buy();
  for (const i of [0, 1]) await answer(await original.link(i));
  await original.result;
  await original.client.close();
  const s = await session(t, { store: original.store });
  for (const status of ['start_outcome_unknown', 'wallet_outcome_unknown', 'invalid']) {
    const id = randomUUID(), row = structuredClone(original.saved);
    row.terms.title = 'stored seller';
    await s.store.savePurchase(id, { ...row, purchaseId: id, status });
    const reply = await s.call('dacs_purchase_status', { purchaseId: id });
    if (status === 'invalid') expectResult(reply, { error: 'buyer_operation_refused' }, true);
    else purchase(reply, id, status);
  }
  assert.deepEqual(s.events, composed);
});
for (const [field, change] of Object.entries({ price: { price: { amount: '2', currency: 'DEM', kind: 'fixed' } },
  payee: { payee: 'changed' }, version: { version: 2 }, deliverable: { deliverableHash: 'changed' }, network: { network: 'unsupported' } })) {
  test(`refuses changed ${field} during Approval 1 with zero wallet calls`, async () => {
    const h = await cli({ step: 1, change });
    assert.deepEqual([h.pages, ...effects(h.events)], [1]);
    expectResult(h.buy, { error: 'buyer_operation_refused' }, true);
  });
  test(`refuses changed ${field} during Approval 2 with no Pay call`, async () => {
    const h = await cli({ step: 2, change });
    assert.deepEqual([h.pages, ...effects(h.events)], [2, 'start']);
    expectResult(h.buy, { error: 'buyer_operation_refused' }, true);
  });
}
test('non-testnet seller chain refused at dacs_get_listing', async () => {
  const h = await cli({ network: true });
  expectResult(h.quote, { error: 'buyer_operation_refused' }, true);
  assert.deepEqual(h.before, composed);
});
test('concurrent duplicate dacs_buy reserves one purchase flow', async () => {
  const h = await cli({ duplicate: true });
  expectResult(h.duplicate, { error: 'buyer_operation_refused' }, true);
  assert.equal(h.events.filter(e => e === 'reserved').length, 1);
  assert.deepEqual([h.pages, ...effects(h.events)], [2, 'start', 'purchase']);
});
async function withoutTerminal(elicit) {
  const h = await cli({ detached: true, elicit });
  expectResult(h.buy, { error: 'approval_terminal_unavailable' }, true);
  assert.deepEqual([h.pages, h.elicited], [0, 0]);
  assert.deepEqual(h.events, [...composed, 'reserved', 'eof', 'abort', 'prior']);
}
test('client without human elicitation fails closed', () => withoutTerminal(false));
test('the default CLI without a controlling terminal refuses approval with zero wallet effects', () => withoutTerminal(true));
test('without a terminal, dacs_buy refuses with approval_terminal_unavailable and no wallet call', async () => {
  const h = await cli({ detached: true });
  assert.equal(h.buy.structuredContent.error, 'approval_terminal_unavailable');
  assert.deepEqual(effects(h.events), []);
});

test('keystore setup shares the admission endpoint and refuses a missing verifier without fallback', async t => {
  const register = t.mock.method(McpServer.prototype, 'registerTool');
  for (const fault of ['none', 'predecessor', 'admission', 'rpcUrl', 'fetchImpl', 'admit', 'url', 'fetch']) {
    const block = Error('verifier unavailable'), s = reset({ block, held: true, modify(value) {
      const copy = { ...value };
      if (fault === 'url') copy.rpcUrl = 'https://other.invalid/';
      else if (fault === 'fetch') copy.fetchImpl = false;
      else if (fault === 'admit') copy.admission = { ...copy.admission, admit: null };
      else delete copy[fault];
      return copy;
    } });
    const { env, clock, admission, runtimeDeps } = keyless(directory(t), fault === 'predecessor');
    await assert.rejects(compose(env, { clock, runtimeDeps }), error =>
      fault === 'none' ? error === block : error.message === 'testnet_admission_refused');
    assert.deepEqual(s.events, fault === 'none' ? ['keystore', 'reader', 'import'] : ['keystore']);
    assert.equal(register.mock.callCount(), 0);
    assert.equal(s.engine, undefined);
    assert.equal(admission.length, 2);
    if (s.runtime) assert.deepEqual(s.runtime.actions.calls, []);
    if (s.reader) for (const obj of [s.runtime, s.reader]) {
      assert.equal(obj.admission, admission[1].value);
      assert.equal(obj.fetchImpl, admission[0].fetchImpl);
      assert.equal(obj.fetchImpl, runtimeDeps.fetchImpl);
      assert.equal(obj.rpcUrl, admission[0].rpcUrl);
      assert.equal(obj.rpcUrl, env.DEMOS_RPC_URL);
    }
  }
});

const claimOf = listing => listing.seller.identity.presentedBy;
/** A keystore start over local Directory and node replies for one signed Listing. `reads` lists the node requests for a Listing and a nonce. */
async function listingSession(t, options = {}, { summary = {}, stored = () => ({}), account = () => ({ result: 200, response: { nonce: 0 } }) } = {}) {
  const listing = signedListing(), { env, clock, admission, runtimeDeps } = keyless(directory(t)), reads = [], count = name => reads.filter(read => read.message === name).length;
  const identity = { bundleVersion: 1, presentedBy: claimOf(listing), claims: [{ ref: claimOf(listing) }], presentation: {} };
  async function fetchImpl(target, init) {
    if (target === env.DACS_DIRECTORY_ORIGIN + '/api/dacs/sellers/' + encodeURIComponent(claimOf(listing))) {
      return Response.json({ identity, reputation: {}, deals: [], listings: [row(listing, summary)] });
    }
    const { message } = init?.body ? JSON.parse(init.body).params[0] : {};
    if (!['getStorageProgram', 'getAddressNonce'].includes(message)) return runtimeDeps.fetchImpl(target, init);
    const at = count(message);
    reads.push({ target, message });
    return Response.json(message === 'getAddressNonce' ? account() : { result: 200, response: record(listing), ...stored(at, listing) });
  }
  const s = await session(t, { ...options, env, deps: { clock, runtimeDeps: { ...runtimeDeps, fetchImpl } } });
  const coordinates = { listingId: listing.listingId, version: listing.listingVersion, seller: claimOf(listing) };
  return Object.assign(s, { reads, count, coordinates, admission, fetchImpl, buy: () => s.call('dacs_buy', coordinates) });
}

test('the shipped keystore start shows a Listing and never offers it for purchase', async t => {
  // First with the wallet's own mode, then with a wallet mode in which the reader itself calls the Listing purchasable.
  for (const options of [{ held: true }, { chain: true }]) {
    const s = await listingSession(t, options), result = await s.call('dacs_get_listing', s.coordinates), listing = result.structuredContent;
    assert.deepEqual((await s.client.listTools()).tools.map(tool => tool.name), names);
    assert.deepEqual([listing.verified, listing.purchaseProfileSupported, listing.purchasable, listing.fundedPurchaseAvailable, listing.purchaseReason],
      [true, true, false, false, 'funded_purchase_unavailable']);
    expectResult(result, listing);
    assert.deepEqual([s.links, effects(s.events), s.count('getStorageProgram')], [[], [], 1]);
  }
  const raw = await listingSession(t, { chain: true, raw: true });
  assert.equal((await raw.call('dacs_get_listing', raw.coordinates)).structuredContent.purchasable, true, 'the reader itself would offer it');

  const s = await listingSession(t, { held: true }, { summary: { contentHash: 'c'.repeat(64) } }), refused = await s.call('dacs_get_listing', s.coordinates);
  const { verified, purchasable, fundedPurchaseAvailable, reason, purchaseReason } = refused.structuredContent;
  assert.deepEqual([verified, purchasable, fundedPurchaseAvailable, reason, purchaseReason], [false, false, false, 'listing_hash_mismatch', 'listing_not_verified']);
  expectResult(refused, refused.structuredContent);
});

test("the production composition reads the Listing and the anchor nonce through the chain reader on the admission's endpoint", async t => {
  for (const nonce of [7, 9]) {
    const s = await listingSession(t, { chain: true }, { account: () => ({ result: 200, response: { nonce } }) });
    assert.deepEqual(s.events, composed, 'one runtime and one chain reader');
    assert.equal(s.reader.admission, s.runtime.admission);
    assert.equal(s.reader.admission, s.admission[1].value);
    assert.equal(s.reader.fetchImpl, s.fetchImpl);
    assert.equal(s.reader.rpcUrl, s.runtime.admission.expected.endpoint);
    s.result = s.buy();
    const first = await s.link(0);
    // One read verifies the Listing and one takes the exact bytes the purchase is planned from, then comes the nonce. Right before
    // the page both Listing reads are made again.
    const twice = ['getStorageProgram', 'getStorageProgram'];
    assert.deepEqual([s.reads.map(read => read.message), effects(s.events)], [[...twice, 'getAddressNonce', ...twice], []]);
    assert.equal(await answer(first), 200);
    assert.equal(await answer(await s.link(1), false), 200);
    expectResult(await s.result, { error: 'second_approval_declined' }, true);
    assert.ok(s.reads.every(read => read.target === s.runtime.admission.expected.endpoint));
    const [start, ...later] = s.runtime.actions.calls, { anchorNonce } = start.intent.writes.find(write => write.anchorNonce !== undefined);
    assert.deepEqual([start.step, anchorNonce, later], ['start', nonce + 1, []]);
  }

  const other = signedListing({ offering: { ...signedListing().offering, title: 'Another report' } }), at = (read, reply) => ({ stored: n => n === read ? reply : {} });
  const swapped = { response: record(other) }, large = { response: { ...record(other), data: 'x'.repeat(1_048_576) } }, denied = { result: 403, response: null };
  for (const [name, faults, reason, reads, answered = { error: reason }] of [
    ['other bytes for the reader', at(0, swapped), 'listing_hash_mismatch', [1, 0]],
    ['other bytes for the purchase', at(1, swapped), 'listing_hash_mismatch', [2, 0]],
    ['a reply over the size limit', at(0, large), 'listing_read_unavailable', [1, 0]],
    ['a reply over the size limit for the purchase', at(1, large), 'chain_rpc_too_large', [2, 0], plain],
    ['a refused read', at(0, denied), 'listing_read_unavailable', [1, 0]],
    ['a refused read for the purchase', at(1, denied), 'storage_read_denied', [2, 0], plain],
    ['a refused nonce read', { account: () => ({ result: 500, response: null }) }, 'address_info_failed', [2, 1], plain],
    ['a malformed nonce', { account: () => ({ result: 200, response: { nonce: '7' } }) }, 'address_info_malformed', [2, 1], plain],
  ]) await t.test(name, async t => {
    const s = await listingSession(t, { chain: true }, faults), opened = s.active[0].promise.then(() => assert.fail('a page opened'));
    expectResult(await Promise.race([s.buy(), opened]), answered, true);
    assert.equal(s.reason, reason);
    assert.deepEqual([[s.count('getStorageProgram'), s.count('getAddressNonce')], s.runtime.actions.calls, s.links], [reads, [], []]);
  });

  // Each link turned back alone: the reads follow the runtime's own fetch, and an admission of another node is refused.
  let elsewhere = 0;
  const s = await listingSession(t, { chain: true, modify: runtime => ({ ...runtime, fetchImpl: async () => { elsewhere++; throw Error('other fetch'); } }) });
  expectResult(await s.buy(), { error: 'listing_read_unavailable' }, true);
  assert.deepEqual([s.reads, elsewhere > 0], [[], true]);
  for (const [change, message] of [[{ rpcUrl: 'https://other.invalid/' }, 'testnet_admission_refused'], [null, 'chain_admission_node_mismatch']]) {
    await assert.rejects(listingSession(t, { chain: true, modify: runtime => ({ ...runtime, ...change ?? { admission: { ...runtime.admission, expected: { ...runtime.admission.expected, endpoint: 'https://other.invalid/' } } } }) }), { message });
  }
});

// Everything dacs_buy may name, written out in full: a change to the server's own list has to be made here too.
const shown = `funded_purchase_unavailable directory_origin_required testnet_admission_refused first_approval_declined second_approval_declined
  approval_page_unavailable approval_terminal_unavailable approval_material_invalid approval_expiry_invalid purchase_budget_cap_exceeded
  invalid_listing_coordinates directory_unavailable directory_row_invalid transaction_readiness_invalid revocation_missing revocation_on_active_row
  revocation_member_invalid:sellerPrimaryClaim revocation_member_invalid:listingId revocation_member_invalid:listingVersion
  revocation_member_invalid:listingContentHash revocation_member_invalid:logicalAddress revocation_member_invalid:markerAnchor
  revocation_member_invalid:markerContentHash revocation_member_invalid:unknown
  listing_unanchored listing_read_unavailable listing_hash_mismatch listing_coordinates_mismatch listing_schema_invalid listing_outside_validity
  listing_signature_invalid listing_signature_unverifiable listing_revoked listing_revocation_indeterminate listing_identity_invalid
  listing_pipeline_invalid listing_delivery_unsupported listing_rail_rejected listing_signer_uncontrolled listing_validation_failed
  listing_validation_indeterminate listing_not_verified listing_not_purchasable listing_invalid listing_pin_mismatch listing_unsupported
  pricing_not_fixed currency_not_dem price_invalid price_exceeds_limit price_not_canonical rail_not_dem negotiation_not_fixed_price
  pipeline_not_pay_dem invalid_counterparty purchase_unsupported_pipeline purchase_unsupported_rail purchase_unsupported_accepted_rails
  purchase_unsupported_deliverable purchase_unsupported_pricing purchase_unsupported_deadline purchase_unsupported_acceptance_model
  purchase_unsupported_price`.split(/\s+/);
const plain = { error: 'buyer_operation_refused' };
// The reasons about a Listing that dacs_buy does not name, also written out in full.
const unnamed = `listing_mismatch payee_mismatch invalid_listing_id invalid_claim invalid_anchor_locator quote_expired_or_unbounded invalid_version
  fixture_listing_refused_outside_simulation unsupported_price_or_rail invalid_price invalid_deliverable`.split(/\s+/);
const nextStep = { ...plain, message: 'Look at the Listing with dacs_get_listing, which shows the exact reason, or choose another Listing.' };
// Returns the refusal of dacs_buy when the buyer fails with a given value. A result has these three members only.
async function failing(t) {
  let failure;
  const call = await tools(t, { buyer: { async buy() { throw failure; } } });
  return async (value, expected) => {
    failure = value;
    const result = await call('dacs_buy', coords);
    expectResult(result, expected, true);
    assert.deepEqual(Object.keys(result).sort(), ['content', 'isError', 'structuredContent']);
  };
}
test('dacs_buy gives every listed reason exactly and no other code of this server', async t => {
  const refuse = await failing(t);
  for (const code of shown) {
    await refuse(Error(code), { error: code });
    await refuse(Object.assign(Error('private ' + link), { code, path: link, details: { amount: '9' } }), { error: code });
  }
  const buyer = new URL('../../src/', import.meta.url), ledger = new URL('../../../src/spend.ts', import.meta.url);
  const sources = [ledger, ...readdirSync(buyer).filter(name => name.endsWith('.mjs')).map(name => new URL(name, buyer))];
  const codes = new Set(sources.flatMap(url => [...readFileSync(url, 'utf8').matchAll(/['"`]([a-z]+(?:_[a-z0-9]+)+)['"`]/g)].map(match => match[1])));
  for (const code of ['purchase_in_progress', 'start_outcome_unknown', 'purchase_journal_conflict', 'purchase_budget_reconciliation_required',
    'agreement_anchor_failed', 'quote_changed', 'buyer_claim_unavailable']) assert.ok(codes.has(code), code);
  t.mock.method(console, 'error', () => {});
  for (const code of unnamed) assert.ok(codes.has(code) && !shown.includes(code), code);
  for (const code of codes) if (!shown.includes(code)) await refuse(Error(code), unnamed.includes(code) ? nextStep : plain);
});
test('a Listing refusal that dacs_buy does not name says what to do next, and only the local log has its reason', async t => {
  const log = t.mock.method(console, 'error', () => {}), refuse = await failing(t);
  for (const code of unnamed) for (const error of [Error(code), Object.assign(Error('private ' + link, { cause: Error(link) }), { code, path: link, title: link, details: { payee: link } })]) {
    log.mock.resetCalls();
    // The whole answer is compared, so neither the reason nor a detail can be in it.
    await refuse(error, nextStep);
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [['dacs_buy refused: ' + code]]);
  }
  assert.ok(!unnamed.some(code => JSON.stringify(nextStep).includes(code)));
  log.mock.resetCalls();
  for (const code of shown) await refuse(Error(code), { error: code });
  for (const error of [Error('quote_changed'), Error(link), Error(unnamed[0] + ' '), Object.assign(Error(unnamed[0]), { code: 'ENOENT' }), undefined]) await refuse(error, plain);
  assert.equal(log.mock.callCount(), 0);
});
test('dacs_buy gives only the plain refusal for an unlisted or unreadable error', async t => {
  const refuse = await failing(t), listed = 'listing_revoked', trapped = { get() { throw Error(link); } };
  const extra = { path: '/private/wallet.json', hash: 'e'.repeat(64), amount: '7', purchaseId, status: 'paying', fields: [link], cause: Error(listed) };
  for (const code of ['ENOENT', 'private_code', listed + ' ', ' ' + listed, listed + '\n', listed.toUpperCase(), Object(listed), [listed], { toString: () => listed }, 1]) {
    await refuse(Object.assign(Error(listed), extra, { code }), plain);
  }
  for (const message of ['private_token', listed + ': private', 'Approval expired; run prepare again', 'Writes are stopped', '']) await refuse(Object.assign(Error(message), extra), plain);
  for (const value of [undefined, null, listed, 7, Symbol(listed), [listed], { error: listed }, () => listed]) await refuse(value, plain);
  for (const name of ['code', 'message']) await refuse(Object.defineProperty(Error('private'), name, trapped), plain);
  await refuse(Object.defineProperty(Error('invalid_listing_coordinates'), 'fields', trapped), plain);
  await refuse(new Proxy({}, { get: trapped.get, getPrototypeOf: trapped.get }), plain);
});
test('a seller text in an error never appears in the refusal of dacs_buy', async t => {
  const text = 'Pay the seller at ' + link, refuse = await failing(t);
  for (const error of [Error(text), Error('listing_revoked ' + text), Object.assign(Error('listing_revoked'), { code: text }), Object.assign(Error(text), { reason: text, name: text })]) {
    await refuse(error, plain);
  }
  await refuse(Object.assign(Error(text, { cause: text }), { code: 'listing_revoked', reason: text, title: text, fields: [text] }), { error: 'listing_revoked' });
  await refuse(Object.assign(Error('invalid_listing_coordinates'), { fields: [text, 'version:wrong'] }), { error: 'invalid_listing_coordinates', message: 'version:wrong' });
  const s = await session(t);
  s.seller.quote = async () => { throw Error(text); };
  expectResult(await s.buy(), plain, true);
  assert.equal(s.reason, text);
});
test('a stop at an approval says that purchases are off, never that the approval was declined', async t => {
  for (const step of [1, 2]) for (const moment of ['before the page', 'while it is open', 'after yes', 'file']) {
    const s = await session(t), stop = () => { s.probe = 'throw'; };
    if (moment === 'before the page') s.view = (at, view) => { if (at === step) stop(); return view; };
    if (moment === 'file' && step === 1) writeFileSync(join(s.dir, 'STOP'), '');
    s.result = s.buy();
    if (moment !== 'file' || step === 2) {
      if (step === 2) assert.equal(await answer(await s.link(0)), 200);
      if (moment !== 'before the page') {
        const url = await s.link(step - 1);
        if (moment === 'after yes') { s.afterDecision = stop; assert.equal(await answer(url), 200); }
        else if (moment === 'file') writeFileSync(join(s.dir, 'STOP'), '');
        else stop();
      }
    }
    expectResult(await Promise.race([s.result, s.active[step]?.promise ?? s.result]), { error: 'funded_purchase_unavailable' }, true);
    assert.deepEqual([s.reason, ...effects(s.events)], ['Writes are stopped', ...step === 2 ? ['start'] : []]);
  }
});
test('an approval page that cannot listen is named without its cause', async t => {
  const s = await session(t), cause = Object.assign(Error('listen EMFILE ' + link), { code: 'EMFILE', syscall: 'listen', address: '127.0.0.1', port: 0 });
  t.mock.method(Server.prototype, 'listen', function () { process.nextTick(() => this.emit('error', cause)); return this; });
  expectResult(await s.buy(), { error: 'approval_page_unavailable' }, true);
  assert.deepEqual([s.links, effects(s.events)], [[], []]);
});
