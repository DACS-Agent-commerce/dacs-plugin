import { randomUUID } from 'node:crypto';
import { answer, cli, directory, keyless, reset, session } from './pty-child.test.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createDirectoryClient } from '../../src/directory.mjs';

const names = ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status'];
const seller = 'did:demos:agent:' + 'a'.repeat(64);
const coords = { listingId: 'report', version: 1, seller };
const purchaseId = 'purchase-one';
const link = 'http://localhost/approval/private';

async function tools(t, deps) {
  const { createBuyerServer } = await import('../../src/server.mjs');
  const server = createBuyerServer({ clock: () => 123, terminal: { acquire: assert.fail }, ...deps });
  const [host, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'buyer-test', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(host);
  await client.connect(peer);
  const call = (name, args, params) => client.callTool({ name, arguments: args, ...params });
  return Object.assign(call, { list: () => client.listTools() });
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
  const server = createBuyerServer({ transport: { start: assert.fail } });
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

function untouched(t) {
  const touch = t.mock.fn();
  return { touch, deps: { directoryClient: { search: touch }, getListing: touch, buyer: { buy: touch, status: touch } } };
}
const refused = 'buyer_operation_refused', invalid = 'invalid_listing_coordinates';
for (const [name, error, wrong, message, missing] of [
  ['dacs_search', refused, { query: '', limit: 'private' }, 'query:wrong, limit:wrong'],
  ['dacs_get_listing', invalid, { ...coords, version: 'private' }, 'version:wrong',
    { error: invalid, message: 'listingId:missing, version:missing, seller:missing' }],
  ['dacs_buy', invalid, { ...coords, listingId: '..', seller: ['private'] }, 'listingId:wrong, seller:wrong',
    { error: 'listing_coordinates_required', message: 'Missing listingId, version, seller' }],
  ['dacs_purchase_status', refused, { purchaseId: { private: 1 } }, 'purchaseId:wrong', { error: refused, message: 'purchaseId:missing' }],
]) test(`malformed ${name} input is refused with closed codes in text and structured form`, async t => {
  const { touch, deps } = untouched(t), call = await tools(t, deps);
  for (const input of [[], ['private'], 'private', null, 1, false]) {
    expectResult(await call(name, input), { error, message: 'arguments:wrong' }, true);
  }
  expectResult(await call(name, wrong), { error, message }, true);
  const valid = { dacs_search: {}, dacs_purchase_status: { purchaseId } }[name] ?? coords;
  expectResult(await call(name, { ...valid, private: link }), { error, message: 'extra' }, true);
  if (missing) for (const input of [undefined, {}]) expectResult(await call(name, input), missing, true);
  expectResult(await call(name, valid, { task: 'private' }), { error: refused, message: 'task:wrong' }, true);
  assert.equal(touch.mock.callCount(), 0);
});

test('a call to an unknown tool is refused without repeating its name', async t => {
  const { touch, deps } = untouched(t), call = await tools(t, deps);
  for (const name of ['private', 'constructor', '__proto__']) expectResult(await call(name, coords), { error: refused }, true);
  assert.equal(touch.mock.callCount(), 0);
});

test('each tool still publishes its own strict input fields', async t => {
  const { tools: listed } = await (await tools(t, untouched(t).deps)).list();
  const published = listed.map(({ name, inputSchema }) => {
    assert.equal(inputSchema.additionalProperties, false, name);
    return [name, Object.keys(inputSchema.properties), inputSchema.required ?? []];
  });
  assert.deepEqual(published, [
    ['dacs_search', ['query', 'category', 'seller', 'limit', 'cursor'], []],
    ['dacs_get_listing', Object.keys(coords), Object.keys(coords)],
    ['dacs_buy', Object.keys(coords), []],
    ['dacs_purchase_status', ['purchaseId'], ['purchaseId']],
  ]);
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
const effects = events => events.filter(e => ['start', 'purchase'].includes(e));
function purchase(reply, id, status = 'simulated_complete') {
  assert.doesNotMatch(JSON.stringify(reply), /terms|title|request|receipt|intent|fee|stored seller|Synthetic report|fixed-text|https?:|bearer|\/a\//i);
  assert.match(id, /\S/);
  expectResult(reply, { purchaseId: id, status, outcome: status === 'simulated_complete' ? status : null });
}
test('official MCP client drives stdio fixture seller, two approvals, status and exactly two fake wallet calls', async () => {
  const h = await cli(), evidenceMode = 'simulated-fixture', listingId = 'fixture-report';
  assert.deepEqual(h.before, ['offline']);
  expectResult(h.search, { evidenceMode, discoveryOnly: true, verified: false, listings: [{ listingId, version: 1, seller: 'fixture-seller' }] });
  expectResult(h.quote, { listingId, evidenceMode, verified: false });
  assert.deepEqual(h.events.filter(e => ['yes', 'start', 'purchase'].includes(e)), ['yes', 'start', 'yes', 'purchase']);
  purchase(h.buy, h.buy.structuredContent.purchaseId);
  purchase(h.status, h.buy.structuredContent.purchaseId);
});
test('an invalid buyer wallet mode refuses startup', async t => {
  const s = reset(), connect = t.mock.method(McpServer.prototype, 'connect');
  for (const mode of ['', ' keystore', 'other', null]) await assert.rejects(compose({ DACS_BUYER_WALLET_MODE: mode }), /wallet_mode_refused/);
  assert.deepEqual(s.events, []);
  assert.equal(connect.mock.callCount(), 0);
});
test('the buyer refuses a non-testnet network before opening a runtime', async () => {
  const s = reset();
  await assert.rejects(compose({ DACS_BUYER_NETWORK: 'other' }), /non_testnet_refused/);
  assert.deepEqual(s.events, []);
});
test('the registered four-tool server is the server connected to stdio', async () => {
  const h = await cli();
  assert.deepEqual(h.names, names);
  assert.equal(h.search.structuredContent.listings.length, 1);
  purchase(h.status, h.buy.structuredContent.purchaseId);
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
test('the buyer factory hands no approval step, purchase or refusal to its caller', async t => {
  for (const approved of [true, false]) {
    const observe = t.mock.fn(), s = await session(t, { deps: { observe } });
    s.result = s.buy();
    await answer(await s.link(0), approved);
    if (approved) {
      await answer(await s.link(1));
      purchase(await s.result, s.saved.purchaseId);
    } else expectResult(await s.result, { error: refused }, true);
    assert.equal(observe.mock.callCount(), 0);
  }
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
  assert.deepEqual(s.events, ['offline']);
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
  assert.deepEqual(h.before, ['offline']);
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
  assert.deepEqual(h.events, ['offline', 'reserved', 'eof', 'abort', 'prior']);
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
    const block = Error('verifier unavailable'), s = reset({ block, modify(value) {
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
