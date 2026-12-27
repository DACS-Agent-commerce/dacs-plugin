import { createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, fixedPriceAgreementSignedBytes } from '@kynesyslabs/dacs';
import { fixtureIdentityBundle, fixtureListing } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { agreementInput } from './answering-seller.mjs';

// Save the fixture buyer's contribution to the plan for this job before reading the purchase.
export function signedPageAgreement(wallet, { terms, state }) {
  const generatedAt = Date.parse(terms.preparedAt), jobId = terms.protocol.jobId;
  const listing = state.protocol.listing ?? fixtureListing(createEphemeralWallet(), {
    listingId: terms.listing.listingId, version: terms.listing.version, price: terms.price.amount, now: generatedAt,
  });
  const buyerBundle = fixtureIdentityBundle(wallet, generatedAt);
  const draft = deriveFixedPriceAgreement(agreementInput({ listing, buyerBundle, jobId, generatedAt }));
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const agreementMessage = Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString();
  return { planned: { draft, plan, agreementMessage }, signatures: { agreement: wallet.signHex(agreementMessage) } };
}
