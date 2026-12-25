// A Directory and a node that hold one signed Listing, and the settings of a buyer server over them. Everything is a local function. It uses
// nothing that Node 20.19 does not have.
import { addressForClaim } from '../../src/listing.mjs';
import { DEC16_TESTNET } from '../../src/admission.mjs';
import { BLOCK_ONE_HASH } from './block-one.mjs';
import { trustedNode } from './enrollment-proof-fixture.mjs';
import { NOW, record, row, signedListing } from '../buyer/fixtures/listing.mjs';

const DIRECTORY = 'https://directory.invalid', NODE = 'https://rpc.invalid/', APPROVALS = 'https://buyer.invalid';
const HASHES = [DEC16_TESTNET.chainIdentity, BLOCK_ONE_HASH, 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5'];
const accepted = response => ({ result: 200, response, require_reply: false, extra: '' });

function blockAnswer(number) {
  if (number === 0) return { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false };
  if (number === '0') return accepted({ number: 0, hash: HASHES[0] });
  return accepted({ id: number + 1, number, hash: HASHES[number], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
    content: { previousHash: HASHES[number - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {},
      web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } });
}

/** What a request asks for: `seller`, `detail` or `search` of the Directory, `program` for a stored program by its address, or the name of a node call. */
function askedFor(url, init) {
  if (url.origin === DIRECTORY) return /\/sellers\//.test(url.pathname) ? 'seller' : /\/listings\/./.test(url.pathname) ? 'detail' : 'search';
  return url.pathname.includes('/storage-program/') ? 'program' : JSON.parse(init.body).params[0].message;
}

/**
 * Create the market. `instead(what, signal)` may answer a request in its place, with a `Response`. `requests` has every request in order, as
 * `{what, origin, limitMs}`, where `limitMs` is what `limitNow()` says at that moment. `coordinates` name the Listing, `env(dir)` and `options`
 * are what the buyer server takes.
 */
export function createListingMarket({ instead = () => undefined, limitNow = () => null } = {}) {
  const listing = signedListing(), claim = listing.seller.identity.presentedBy, requests = [];
  const identity = { bundleVersion: 1, presentedBy: claim, claims: [{ ref: claim }], presentation: {} };
  const bodies = {
    seller: () => ({ identity, reputation: {}, deals: [], listings: [row(listing)] }), detail: () => listing,
    search: () => ({ listings: [row(listing, { offering: listing.offering, pricing: listing.pricing })] }),
    program: () => ({ success: true, data: listing, owner: addressForClaim(claim) }), getStorageProgram: () => ({ result: 200, response: record(listing) }),
    getBlockByNumber: ({ blockNumber }) => blockAnswer(blockNumber), getLastBlockNumber: () => accepted(2),
  };
  async function fetchImpl(input, init) {
    const url = new URL(input), what = askedFor(url, init);
    requests.push({ what, origin: url.origin, limitMs: limitNow() });
    if (!bodies[what]) throw new Error(`this market has no answer for ${what}`);
    const answer = instead(what, init.signal) ??Response.json(bodies[what](init.body && JSON.parse(init.body).params[0].data));
    return Object.defineProperty(answer, 'url', { value: url.href });
  }
  return {
    fetchImpl, requests, coordinates: { listingId: listing.listingId, version: listing.listingVersion, seller: claim },
    env: dir => ({ DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100',
      DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: `${dir}/buyer.keystore`, DEMOS_RPC_URL: NODE, DACS_DIRECTORY_ORIGIN: DIRECTORY }),
    options: { clock: () => NOW, runtimeDeps: { fetchImpl, now: () => NOW, purchaseConfig: { trustedNode, approvalOrigin: APPROVALS } } },
  };
}
