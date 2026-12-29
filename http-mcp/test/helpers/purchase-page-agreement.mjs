import { deriveFixedPriceAgreement } from '@kynesyslabs/dacs';
import { fixtureIdentityBundle, fixtureListing } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { agreementInput } from './answering-seller.mjs';
import { signingProtocol } from './saved-agreement.mjs';

// Sign the shared plan with the buyer of this purchase.
export function signedPageAgreement(wallet, { terms, state }) {
  const generatedAt = Date.parse(terms.preparedAt), jobId = terms.protocol.jobId;
  const listing = state.protocol.listing ?? fixtureListing(createEphemeralWallet(), {
    listingId: terms.listing.listingId, version: terms.listing.version, price: terms.price.amount, now: generatedAt,
  });
  const buyerBundle = fixtureIdentityBundle(wallet, generatedAt);
  const draft = deriveFixedPriceAgreement(agreementInput({ listing, buyerBundle, jobId, generatedAt }));
  return signingProtocol({ draft, wallet });
}
