// What the purchase hold tests share: a switched-on server on which nothing but the plugin's own refusals stops a
// purchase, the kinds of saved purchase, and the client service's member names.
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from '../fixtures/listings.mjs';
import { AGREEMENT_PROFILE, switchOnHarness, tp1Node } from './switch-on-world.mjs';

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
function noncedNode() {
  const node = tp1Node(), inner = node.fetch;
  node.fetch = async (input, init) => {
    if (JSON.parse(init.body).params?.[0]?.message !== 'getAddressNonce') return inner(input, init);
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
  const published = fixtureListing(seller, { listingId: 'accepted' }), locator = fixtureLocator(`${seller.address}:accepted:1`);
  world.h.chain.seedStorage(locator, { data: published, owner: seller.address });
  world.h.directory.add(summaryFor(published, locator), published);
  return { ...world, listing: { listingId: 'accepted', version: 1, seller: seller.claim } };
}

/** The member names of the purchase service `client` builds over the database `db`. Construction calls none of the parts given here. */
export function clientServiceMembers(client, db) {
  const uncalled = () => { throw new Error('not called at construction'); };
  return Object.keys(client.createPurchaseService({ admission: { binding: {}, currentLocal: () => ({}) }, db, config: {}, ops: {},
    feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, coordinates: {}, accounts: {}, verifier: {}, chain: { getTransactionFees: uncalled }, challenges: {},
    store: client.createSqlitePurchaseStore(), purposes: { APPROVE_PURCHASE: 'APPROVE_PURCHASE' }, now: () => 0 }));
}
