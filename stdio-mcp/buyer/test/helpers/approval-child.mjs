// Inputs for approval runs that stay on this machine: node and Directory replies, a signed test Listing and simulated
// actions. Only the hooks of pty-child.test.mjs use them. No tool or buyer setting can select them. The real Listing
// reader checks the test Listing. A pass here says nothing about a live node or Directory.
import assert from 'node:assert/strict';
import { DEC16_TESTNET } from '../../src/admission.mjs';
import { BLOCK_ONE_HASH } from './block-one.mjs';
import { addressForClaim } from '../../src/listing.mjs';
import { LOCATOR, record, row, signedListing } from '../buyer/fixtures/listing.mjs';
import { createOfflineWallet } from './simulated-wallet.mjs';

export const RPC = 'https://rpc.invalid/', DIRECTORY = 'https://directory.invalid';
// Valid for the fixed clock and for the real one, which the server on a terminal uses.
const listing = signedListing({ validity: { notBefore: 1_700_000_000_000, notAfter: 4_000_000_000_000 } });
const claim = listing.seller.identity.presentedBy;
/** Coordinates of the test Listing that the Directory and chain replies carry. */
export const chainCoords = { listingId: listing.listingId, version: 1, seller: claim };

const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
/** Return a fetch that answers the planned node and Directory reads and fails on any other. */
export function localReplies({ mismatch, requests = [], now = Date.now } = {}) {
  const prev = mismatch ? '0'.repeat(64) : DEC16_TESTNET.chainIdentity;
  const answers = {
    getBlockByNumber({ blockNumber }) {
      assert.ok([0, '0', 1, 2].includes(blockNumber));
      if (blockNumber === 0) return { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false };
      if (blockNumber === '0') return { result: 200, require_reply: false, extra: '', response: { number: 0, hash: prev } };
      const hashes = [prev, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
      return { result: 200, require_reply: false, extra: '', response: { id: blockNumber + 1, number: blockNumber,
        hash: hashes[blockNumber], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
        content: { previousHash: hashes[blockNumber - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
          per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } } };
    },
    getLastBlockNumber: () => ({ result: 200, response: 2, require_reply: false, extra: '' }),
    getStorageProgram({ storageAddress }) {
      assert.equal(storageAddress, LOCATOR);
      return { result: 200, response: record(listing) };
    },
    getAddressNonce: () => ({ result: 200, response: { nonce: 0 } }),
  };
  return async (rawUrl, init) => {
    const url = String(rawUrl);
    if (new URL(url).origin === DIRECTORY) {
      requests.push('directory');
      const summary = row(listing, { catalogObservedAt: now() - 3_600_000 });
      if (url === DIRECTORY + '/api/dacs/sellers/' + encodeURIComponent(claim)) {
        const identity = { bundleVersion: 1, presentedBy: claim, claims: [{ ref: claim }], presentation: {} };
        return Object.defineProperty(Response.json({ identity, reputation: {}, deals: [], listings: [summary] }), 'url', { value: url });
      }
      if (url.startsWith(DIRECTORY + '/api/dacs/listings?')) return Object.defineProperty(Response.json({ listings: [{ ...summary, offering: listing.offering, pricing: listing.pricing }] }), 'url', { value: url });
      if (url.startsWith(DIRECTORY + '/api/dacs/listings/')) return Object.defineProperty(Response.json(listing), 'url', { value: url });
      return Object.defineProperty(Response.json({ listings: [] }), 'url', { value: url });
    }
    if (url === `${RPC}storage-program/${LOCATOR}`) {
      requests.push('storage-program');
      return Object.defineProperty(Response.json({ success: true, data: listing, owner: addressForClaim(claim) }), 'url', { value: url });
    }
    assert.equal(url, RPC);
    const { message, data } = JSON.parse(init.body).params[0];
    requests.push(message);
    return Object.defineProperty(Response.json(answers[message](data)), 'url', { value: url });
  };
}

/** Copy an admitted runtime and record each paid action. The actions are the wallet's own, or simulated ones when `isSimulated`. */
export function recordedRuntime(runtime, record, isSimulated) {
  if (!isSimulated && !runtime.actions) return runtime;
  const actions = isSimulated ? createOfflineWallet() : runtime.actions;
  const observed = Object.fromEntries(['start', 'purchase'].map(name => [name, (...args) => { record(name); return actions[name](...args); }]));
  return { ...runtime, actions: { ...actions, ...observed } };
}
