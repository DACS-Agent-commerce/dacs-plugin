// A node and a Directory on this machine with one fixed answer for each planned request. Each request is counted by name. One that no row
// names gets an error and is kept in `unexpected`, and the test fails on it. A pass here says nothing about a live node or Directory.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DEC16_TESTNET } from '../../../src/admission.mjs';
import { BLOCK_ONE_HASH } from '../block-one.mjs';
import { addressForClaim } from '../../../src/listing.mjs';
import { LOCATOR, record, row, signedListing } from '../../buyer/fixtures/listing.mjs';

const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5', MAX_BODY = 1024 * 1024;
const NODE_ERROR = { result: 400, response: 'error', require_reply: false, extra: '' };

/** The child runs on the real clock, so the Listing is valid today. */
const listing = signedListing({ validity: { notBefore: 1_700_000_000_000, notAfter: 4_000_000_000_000 } }), claim = listing.seller.identity.presentedBy;
export const coords = Object.freeze({ listingId: listing.listingId, version: listing.listingVersion, seller: claim });

function block(number) {
  if (number === 0) return { ...NODE_ERROR, extra: 'Block number not provided' };
  const hashes = [DEC16_TESTNET.chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
  return { result: 200, require_reply: false, extra: '', response: { id: number + 1, number, hash: hashes[number], status: 'confirmed', proposer: '', next_proposer: '',
    validation_data: {}, attrs: {}, content: { previousHash: hashes[number - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
      per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } } };
}

/** `[name, answer]` for a request to the node, or null. */
function nodeAnswer({ method, url, body }) {
  if (method === 'GET' && url.pathname === `/storage-program/${LOCATOR}`) return ['storage program', { success: true, data: listing, owner: addressForClaim(claim) }];
  if (method !== 'POST' || url.pathname !== '/') return null;
  const { method: kind, params } = JSON.parse(body), { message, data } = params?.[0] ?? {};
  if (kind !== 'nodeCall') return null;
  if (message === 'getBlockByNumber' && [0, 1, 2].includes(data.blockNumber)) return [`block ${data.blockNumber}`, block(data.blockNumber)];
  // The client's own reader asks for the first block by its text.
  if (message === 'getBlockByNumber' && data.blockNumber === '0') return ['block 0 as text', { result: 200, require_reply: false, extra: '', response: { number: 0, hash: DEC16_TESTNET.chainIdentity } }];
  if (message === 'getStorageProgram' && data.storageAddress === LOCATOR) return ['getStorageProgram', { result: 200, response: record(listing) }];
  return null;
}

/** The same for the Directory. */
function directoryAnswer({ method, url }) {
  if (method !== 'GET') return null;
  const summary = row(listing, { catalogObservedAt: Date.now() - 60_000 }), { pathname, searchParams: query } = url;
  if (pathname === `/api/dacs/sellers/${encodeURIComponent(claim)}`) {
    return ['seller', { identity: { bundleVersion: 1, presentedBy: claim, claims: [{ ref: claim }], presentation: {} }, reputation: {}, deals: [], listings: [summary] }];
  }
  if (pathname === '/api/dacs/listings' && query.get('primaryClaim') === claim && query.get('profile') === 'dacs-v0.1') {
    return ['listings', { listings: [{ ...summary, offering: listing.offering, pricing: listing.pricing }] }];
  }
  if (pathname === `/api/dacs/listings/${listing.listingId}/${listing.listingVersion}` && query.get('seller') === claim) return ['listing', listing];
  return null;
}

/** Starts both doubles for the length of the test. `counts` and `unexpected` are live. */
export async function startDoubles(t) {
  const counts = {}, unexpected = [];
  async function start(name, answerFor) {
    const server = createServer(async (request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      let body = '', found = null;
      for await (const chunk of request) if ((body += chunk).length > MAX_BODY) break;
      try { found = answerFor({ method: request.method, url, body }); } catch { found = null; }
      const label = found ? `${name}: ${found[0]}` : `${name}: ${request.method} ${url.pathname}${url.search} ${body.slice(0, 200)}`;
      if (found) counts[label] = (counts[label] ?? 0) + 1; else unexpected.push(label);
      response.writeHead(found || name === 'node' ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(found ? found[1] : name === 'node' ? NODE_ERROR : { error: 'not_found' }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return `http://127.0.0.1:${server.address().port}`;
  }
  return { node: await start('node', nodeAnswer), directory: await start('directory', directoryAnswer), counts, unexpected };
}
