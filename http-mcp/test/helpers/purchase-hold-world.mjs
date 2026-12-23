// What the purchase hold tests share: a switched-on server on which nothing but the plugin's own refusals stops a
// purchase, one whose own Listing check has to pass, the kinds of saved purchase, and the client service's member names.
import assert from 'node:assert/strict';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { AGREEMENT_PROFILE, publishListing, seedHandoffPurchase, switchOnHarness, tp1Node } from './switch-on-world.mjs';

/** The unsigned payment a saved purchase holds in these tests; `marker` appears in no other value. */
export const STORED_PAYMENT = Object.freeze({ marker: 'stored-unsigned-payment', to: `0x${'ee'.repeat(32)}`, amount: '1000000000' });

/** `[kind, terms.protocol, refusal code]` for each kind of saved purchase. */
export const SAVED_PURCHASES = Object.freeze([
  ['made in the Agreement mode', { profile: AGREEMENT_PROFILE, jobId: 'job-agreement' }, 'purchase_path_held'],
  ['made in the Agreement mode with native payment', { profile: AGREEMENT_PROFILE, jobId: 'job-native', nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment' }, 'purchase_path_held'],
  ['made without a protocol', null, 'agreement_mode_required'],
  ['made in an older protocol profile', { profile: 'dacs-chatgpt-plugin/fixed-price-pay-dem/v1', jobId: 'job-older' }, 'agreement_mode_required'],
]);

/** The portal steps whose first purchase call is a purchase action. */
export const PORTAL_STEPS = Object.freeze(['challenge', 'approve', 'handoff', 'native-payment/lane', 'report', 'agreement/identity', 'agreement/plan', 'agreement/sign',
  'completion/request', 'completion/countersign']);

const NONCE = 7;
/** The scripted node, which also answers an account's nonce. */
export function noncedNode() {
  const node = tp1Node(), inner = node.fetch;
  node.fetch = async (input, init) => {
    if (!init?.body || JSON.parse(init.body).params?.[0]?.message !== 'getAddressNonce') return inner(input, init);
    node.reads.push('getAddressNonce');
    return Response.json({ result: 200, response: NONCE });
  };
  return node;
}

/** The switch-on harness with a listing `listing` (its tool arguments) that the replaced verifier accepts. */
export async function acceptingWorld(t, { env = {} } = {}) {
  const seller = createEphemeralWallet(), origins = [];
  const verify = async ({ seller: claim }) => ({ transactable: true, disposition: 'verified', checks: [], evidence: { chainMode: 'fixture' }, seller: claim, payee: seller.address,
    contentHash: 'c'.repeat(64), anchor: 'stor-fixture', price: { amount: '1', currency: 'DEM', amountOs: '1000000000' }, listing: { seller: {} } });
  const world = await switchOnHarness(t, { node: noncedNode(), origins, env: { DACS_INTENT_APPROVAL: 'on', ...env }, appOptions: { listingVerifierFactory: () => ({ verify }) } });
  publishListing(world.h, world.node, seller, fixtureListing(seller, { listingId: 'accepted' }));
  return { ...world, listing: { listingId: 'accepted', version: 1, seller: seller.claim } };
}

/** The accepted rails of a Listing that takes DEM and a rail no client knows. */
export const DEM_AND_UNKNOWN_RAIL = Object.freeze([{ railId: 'demos-native:DEM', railVersion: 1 }, { railId: 'x402:default', railVersion: 1 }]);

/**
 * The switch-on harness with the server's own Listing verifier and two published testnet DEM Listings, given as tool arguments:
 * `listing` is correct and names a public seller origin, `unknownRail` also accepts an unknown rail. `savePurchase(purchase)` saves a purchase of `listing`.
 */
export async function verifiedListingWorld(t) {
  const world = await switchOnHarness(t, { node: noncedNode(), env: { DACS_INTENT_APPROVAL: 'on' } }), seller = createEphemeralWallet();
  const publish = (listingId, options) => {
    const published = fixtureListing(seller, { listingId, publicEndpoint: 'https://seller.example', ...options });
    publishListing(world.h, world.node, seller, published);
    return { published, listing: { listingId, version: 1, seller: seller.claim } };
  };
  const { published, listing } = publish('verified'), { listing: unknownRail } = publish('unknown-rail', { acceptedRails: DEM_AND_UNKNOWN_RAIL });
  const savePurchase = ({ state = {}, ...purchase }) => seedHandoffPurchase(world.h, { ...purchase, terms: { network: 'testnet', domain: { mode: 'public-chain-read' }, listing },
    state: { ...state, payment: STORED_PAYMENT, protocol: { ...state.protocol, listing: published } } });
  return { ...world, listing, unknownRail, savePurchase };
}

/** Fails unless the server's own Listing check calls the world's correct Listing payable. */
export async function assertListingPayable({ h, listing }) {
  const { transactable, checks } = await h.app.services.verifier.verify(listing);
  assert.deepEqual(checks.filter(({ ok }) => !ok), [], 'every check of the Listing passes');
  assert.equal(transactable, true);
}

/** The member names of the purchase service `client` builds over the database `db`. Construction calls none of the parts given here. */
export function clientServiceMembers(client, db) {
  const uncalled = () => { throw new Error('not called at construction'); };
  return Object.keys(client.createPurchaseService({ admission: { binding: {}, currentLocal: () => ({}) }, db, config: {}, ops: {},
    feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, coordinates: {}, accounts: {}, verifier: {}, chain: { getTransactionFees: uncalled }, challenges: {},
    store: client.createSqlitePurchaseStore(), purposes: { APPROVE_PURCHASE: 'APPROVE_PURCHASE' }, now: () => 0 }));
}
