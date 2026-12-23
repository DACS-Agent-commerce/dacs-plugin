import { randomUUID } from 'node:crypto';
import { answer, cli, directory, keyless, reset, session } from './pty-child.test.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CLAIM, LISTING_ID, createDirectoryClient } from '../../src/directory.mjs';
import { EXPIRED } from '../../src/page.mjs';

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
  const { tools: published } = await (await tools(t, {})).list();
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
test('a real wallet with the demo observer refuses startup before any chain or Directory read', async t => {
  const s = reset(), { env, clock, admission, runtimeDeps } = keyless(directory(t));
  const deps = { clock, runtimeDeps: { ...runtimeDeps, fetchImpl: assert.fail } };
  await assert.rejects(compose(env, { ...deps, observe: assert.fail }), /^Error: wallet_mode_refused$/);
  assert.deepEqual([s.events, admission], [[], []]);
});
test('the demo observer is told steps, call counts, the simulated receipt and two reasons, and nothing else', async t => {
  const observed = async run => {
    const seen = [], s = await session(t, { deps: { observe: event => seen.push(structuredClone(event)) } });
    s.result = s.buy();
    await run(s);
    await s.result;
    return { seen, s };
  };
  const start = { step: 'Start', walletCalls: 0 }, pay = { step: 'Pay', walletCalls: 1 };
  const bought = await observed(async s => { for (const i of [0, 1]) await answer(await s.link(i)); });
  const { receipt } = bought.s.saved;
  assert.equal(receipt.kind, 'simulated-receipt');
  assert.deepEqual(bought.seen, [start, pay, { receipt, walletCalls: 2 }]);
  const expired = await observed(async s => { const url = await s.link(0); s.clock += 300_000; await answer(url); });
  assert.deepEqual(expired.seen, [start, { failure: EXPIRED, walletCalls: 0 }]);
  const declined = await observed(async s => answer(await s.link(0), false));
  assert.equal(declined.s.reason, 'first_approval_declined');
  assert.deepEqual(declined.seen, [start, { failure: undefined, walletCalls: 0 }]);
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
