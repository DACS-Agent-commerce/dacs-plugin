import assert from 'node:assert/strict';
import test from 'node:test';
import { createDirectoryClient, parseDirectoryOrigin, selectSummaryFromSellerHistory } from '../../src/directory.mjs';
import { createBuyerServer } from '../../src/server.mjs';
import { connectTools, expectResult, expectSharedRegistration, watchRegistrations } from '../helpers/tool-client.mjs';

const origin = 'https://directory.invalid', secret = 'private https://seller.invalid/token', closed = { code: 'buyer_operation_refused' };
const json = { 'content-type': 'application/json' };
const reply = (body, { status = 200, headers = json } = {}) => async () => new Response(body, { status, headers });
/** A reply that Response cannot build: a foreign address or a status outside HTTP. */
const odd = fields => async () => ({ status: 200, ok: true, url: '', headers: new Headers(json), body: null, ...fields });
const stalled = (_, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(Error(secret)), { once: true }); });
const body = pull => async () => new Response(new ReadableStream({ pull }), { headers: json });
const seller = 'did:demos:agent:' + 'a'.repeat(64);

/** The error the Directory client itself throws. */
function thrown(run) {
  try { run(); } catch (error) { return error; }
  return assert.fail('no error');
}
const history = (listings, project = () => null) =>
  thrown(() => selectSummaryFromSellerHistory({ listings }, { listingId: 'report', version: 1, seller }, project));
const found = (contentHash) => ({ listingId: 'report', version: 1, seller: { primaryClaim: seller }, contentHash, anchor: { locator: 'a' }, status: 'active' });

async function searchTool(t, directoryClient) {
  const refused = name => () => assert.fail(name);
  return connectTools(t, createBuyerServer({ buyer: { buy: refused('buy'), resume: refused('resume'), status: refused('status') }, directoryClient,
    getListing: refused('reader'), projectListing: refused('projector') }));
}
async function expectDiagnostic(call, code, causeCode, status) {
  const result = await call('dacs_search', { query: 'report' });
  expectResult(result, { code, causeCode, ...(status !== undefined && { status }) }, true);
  assert.doesNotMatch(JSON.stringify(result), /private|seller\.invalid|token|message|stack|"cause"/);
}

test('registered search errors preserve only their closed code and cause with status for an HTTP refusal', async t => {
  const registrations = watchRegistrations(t), seen = [];
  const [unavailable, invalid, large, missing, refused, ambiguous, required, oversize] = ['directory_unavailable', 'directory_response_invalid',
    'directory_response_too_large', 'directory_not_found', 'directory_origin_refused', 'directory_listing_ambiguous', 'directory_origin_required', 'directory_list_oversize'];
  // Failures of a real search, from the real client over one local fetch.
  for (const [fetchImpl, code, cause, status] of [
    [stalled, unavailable, 'directory_timeout'],
    [async () => { throw Error(secret); }, unavailable, 'directory_network_failed'],
    [reply(secret, { status: 503 }), unavailable, 'directory_http_status', 503],
    [reply(secret, { status: 404 }), missing, 'directory_http_status', 404],
    [reply(null, { status: 302 }), invalid, 'directory_redirect_refused'],
    [odd({ url: 'https://other.invalid/' }), refused, 'directory_origin_mismatch'],
    [odd({ status: 600, ok: false }), invalid, invalid],
    [reply(secret, { headers: { 'content-type': 'text/html' } }), invalid, 'directory_content_type_invalid'],
    [reply(Uint8Array.of(0xff)), invalid, 'directory_encoding_invalid'],
    [reply(secret), invalid, 'directory_json_invalid'],
    [reply('x'.repeat(101)), large, large],
    [reply('{}'), invalid, invalid],
    [body(controller => controller.error(Error(secret))), invalid, 'directory_network_failed'],
  ]) {
    const call = await searchTool(t, createDirectoryClient({ origin, fetchImpl, timeoutMs: fetchImpl === stalled ? 5 : 8000, maxBytes: 100 }));
    await expectDiagnostic(call, code, cause, status);
    seen.push([code, cause]);
  }

  // Errors that a running search cannot meet: the client's own errors, unchanged, from the injected search.
  for (const [error, code, cause] of [
    [thrown(() => createDirectoryClient({ origin: '' })), required, required],
    [thrown(() => parseDirectoryOrigin(undefined)), required, required],
    [thrown(() => createDirectoryClient({ origin: 'http://seller.invalid/token' })), refused, 'directory_origin_invalid'],
    [history(Array(201).fill({})), oversize, oversize],
    [history([]), missing, 'directory_listing_not_found'],
    [history(['b', 'c'], found), ambiguous, ambiguous],
  ]) {
    await expectDiagnostic(await searchTool(t, { async search() { throw error; } }), code, cause);
    seen.push([code, cause]);
  }
  assert.equal(new Set(seen.map(([code]) => code)).size, 8, 'every outward code');
  assert.equal(new Set(seen.map(([, cause]) => cause)).size, 15, 'every cause');
  assert.equal(registrations.length % 4, 0);
  while (registrations.length) expectSharedRegistration(registrations.splice(0, 4));
});

test('a search error that is not a Directory refusal gives one closed code, and a status is shown only for an HTTP refusal', async t => {
  const call = async (message, fields) => (await searchTool(t, { async search() { throw Object.assign(Error(message, { cause: secret }), fields); } }))('dacs_search', {});
  const [unavailable, required, refused, http] = ['directory_unavailable', 'directory_origin_required', 'directory_origin_refused', 'directory_http_status'];
  for (const [message, fields] of [
    [unavailable, {}], [unavailable, { causeCode: 'private_cause' }], [unavailable, { causeCode: [http], status: 503 }], [secret, { causeCode: 'directory_timeout' }],
    [http, { causeCode: http, status: 503 }],
    // Only the three pairs of origin code and cause that the client makes are taken.
    [refused, { causeCode: required }], [required, { causeCode: 'directory_origin_invalid' }], [required, { causeCode: 'directory_timeout' }],
    [refused, { causeCode: 'directory_timeout' }], [unavailable, { causeCode: 'directory_origin_mismatch' }],
    ...[undefined, null, 99, 600, 503.5, '503', NaN].map(status => [unavailable, { causeCode: http, status }]),
  ]) expectResult(await call(message, fields), closed, true);
  for (const value of [undefined, null, unavailable, { get message() { throw Error(secret); } }]) {
    expectResult(await (await searchTool(t, { async search() { throw value; } }))('dacs_search', {}), closed, true);
  }
  for (const status of [100, 599]) expectResult(await call(unavailable, { causeCode: http, status }), { code: unavailable, causeCode: http, status }, true);
  expectResult(await call(unavailable, { causeCode: 'directory_timeout', status: 503, code: secret, url: secret }), { code: unavailable, causeCode: 'directory_timeout' }, true);
  // Input the published schema refuses never reaches the client and is no Directory refusal.
  expectResult(await (await searchTool(t, { search: () => assert.fail('searched') }))('dacs_search', { limit: 0 }), closed, true);
});
