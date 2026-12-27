import { createDemosChainReader } from '../../src/sdk/chain-reader.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { startHarness } from './harness.mjs';
import { noncedNode } from './purchase-hold-world.mjs';
import { publishListing, routedFetch, switchedOn } from './switch-on-world.mjs';

// The scripted node can verify a Listing for unsigned prepare. The loopback
// chain serves the Web2 associations seeded by each display test.
export async function startSignalsPurchase(env = {}) {
  const node = noncedNode();
  const h = await startHarness({
    env: { DACS_SELLER_IDENTITIES: 'on', DACS_IDENTITY_GITHUB_SIGNALS: 'on', DACS_INTENT_APPROVAL: 'on', ...env },
    configure: switchedOn(), fetchImpl: routedFetch(node),
  });
  const identityChain = createDemosChainReader({ ...h.config.chain, rpcUrl: h.chain.url });
  function publish(seller, listingId) {
    const listing = fixtureListing(seller, { listingId, publicEndpoint: 'https://seller.example' });
    publishListing(h, node, seller, listing);
  }
  return { h, identityChain, publish };
}
