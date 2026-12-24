// The six Start routes of a purchase (DACS_INTENT_APPROVAL=on), and a well-formed body for each: exactly the members it takes.
const SIGNATURE = { begin: 'buyerProofSignature', delegation: 'delegationSignature', presentation: 'signature', sign: 'agreementSignature' };
export const START_ROUTES = Object.freeze(['start', 'begin', 'delegation', 'presentation', 'context', 'sign'].map((action) => `intent/${action}`));
export function startBody(route, { token, address, intent = 'intent' }) {
  const action = route.slice('intent/'.length);
  return { token, ...(action === 'start' ? { address } : { intent }), ...(SIGNATURE[action] ? { [SIGNATURE[action]]: 'signature' } : {}) };
}
