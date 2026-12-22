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
  return (name, args) => client.callTool({ name, arguments: args });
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
