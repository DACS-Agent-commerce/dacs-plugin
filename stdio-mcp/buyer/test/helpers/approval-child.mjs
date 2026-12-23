// Inputs for approval runs that stay on this machine: node and Directory replies, a signed test Listing and simulated
// actions. Only the hooks of pty-child.test.mjs use them. No tool or buyer setting can select them. The real Listing
// reader checks the test Listing. A pass here says nothing about a live node or Directory.
import assert from 'node:assert/strict';
import { DEC16_BLOCK_ONE_HASH, DEC16_TESTNET } from '../../src/admission.mjs';
import { captureOffer, fixtureVerifiedListing } from '../../src/engine.mjs';
import { LOCATOR, record, row, signedListing } from '../buyer/fixtures/listing.mjs';
import { recordWalletCalls } from '../buyer/fixtures/recording-wallet.mjs';
import { createOfflineWallet } from './simulated-wallet.mjs';

export const RPC = 'https://rpc.invalid/', DIRECTORY = 'https://directory.invalid';
const evidenceMode = 'simulated-fixture';
// Valid for the fixed clock and for the real one, which the server on a terminal uses.
const listing = signedListing({ validity: { notBefore: 1_700_000_000_000, notAfter: 4_000_000_000_000 } });
const claim = listing.seller.identity.presentedBy;
/** Coordinates of the test Listing that the Directory and chain replies carry. */
export const chainCoords = { listingId: listing.listingId, version: 1, seller: claim };

/** Return a fetch that answers the planned node and Directory reads and fails on any other. */
export function localReplies({ mismatch, requests = [], now = Date.now } = {}) {
  const answers = {
    getBlockByNumber({ blockNumber }) {
      assert.ok([0, 1].includes(blockNumber));
      return blockNumber === 0 ? { result: 400, response: 'error' } : { result: 200, response: { id: 2, number: 1,
        hash: DEC16_BLOCK_ONE_HASH, status: 'confirmed', content: { previousHash: mismatch ? '0'.repeat(64) : DEC16_TESTNET.chainIdentity } } };
    },
    getStorageProgram({ storageAddress }) {
      assert.equal(storageAddress, LOCATOR);
      return { result: 200, response: record(listing) };
    },
    getAddressNonce: () => ({ result: 200, response: { nonce: 0 } }),
  };
  return async (url, init) => {
    if (new URL(url).origin === DIRECTORY) {
      requests.push('directory');
      if (url !== DIRECTORY + '/api/dacs/sellers/' + encodeURIComponent(claim)) return Response.json({ listings: [] });
      const identity = { bundleVersion: 1, presentedBy: claim, claims: [{ ref: claim }], presentation: {} };
      return Response.json({ identity, reputation: {}, deals: [], listings: [row(listing, { catalogObservedAt: now() - 3_600_000 })] });
    }
    assert.equal(url, RPC);
    const { message, data } = JSON.parse(init.body).params[0];
    requests.push(message);
    const response = Response.json(answers[message](data));
    return { url, status: 200, redirected: false, headers: response.headers, body: response.body };
  };
}

/** Copy an admitted runtime and record each paid action. Without `held`, simulated actions replace the wallet's own. */
export function recordedRuntime(runtime, record, held) {
  // The server asks every wallet for a budget check. Simulated actions keep no budget.
  const actions = held ? runtime.actions : { ...createOfflineWallet(), checkBudget() {} };
  const observed = Object.fromEntries(['start', 'purchase'].map(name => [name, (...args) => { record(name); return actions[name](...args); }]));
  return { ...runtime, actions: recordWalletCalls({ ...actions, ...observed }).wallet };
}

/** Read the current offer of a test seller as an unverified Listing. */
export function sellerListing(seller, now) {
  return { async get({ listingId }) {
    const at = now();
    return fixtureVerifiedListing(captureOffer(await seller.quote(listingId), listingId, at));
  } };
}

/** The two discovery reads over a test seller. */
export function sellerDiscovery(seller, now) {
  return {
    directoryClient: { async search() {
      const listings = (await seller.list()).map(offer => captureOffer(offer, offer.listingId, now()));
      return { evidenceMode, discoveryOnly: true, verified: false, listings: listings.map(({ listingId, version, seller: name }) => ({ listingId, version, seller: name })) };
    } },
    async getListing({ listingId }) {
      captureOffer(await seller.quote(listingId), listingId, now());
      return { listingId, evidenceMode, verified: false };
    },
  };
}
