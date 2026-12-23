// Opens the client's verified enrollment reader for one seller's Listing, over the node connection of the wallet and under the node key
// the buyer pinned. There is no other source, no default pin and no answer without a proof.
import {openVerifiedEnrollmentReader, parseTrustedNodePin} from '@kynesyslabs/dacs-client/host/verified-enrollment-reader';

/** `owner` is the client's node transport owner, `trustedNode` the buyer's pin `{chainIdentity, publicKey}`. The caller closes each reader it
 * opens. Throws TypeError('authority_source_invalid') with the `option`, or the client's refusal of the pin, before any read. */
export function openStdioEnrollmentSource({owner, trustedNode, clock} = {}) {
  const checks = {owner: ['getContext', 'fetchImpl'].every(name => typeof owner?.[name] === 'function'), clock: typeof clock?.now === 'function'};
  const code = 'authority_source_invalid', option = Object.keys(checks).find(name => !checks[name]);
  if (option) throw Object.assign(new TypeError(code), {code, option});
  parseTrustedNodePin(trustedNode);
  const pin = Object.freeze({chainIdentity: trustedNode.chainIdentity, publicKey: trustedNode.publicKey});
  return Object.freeze({async openEnrollmentReader(claim, listingPin) {
    const {endpoint, transportAuthority} = owner.getContext();
    return openVerifiedEnrollmentReader({endpoint, transportAuthority, fetchImpl: owner.fetchImpl, claim, listingPin, trustedNode: pin, clock});
  }});
}
