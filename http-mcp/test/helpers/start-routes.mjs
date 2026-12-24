// The three Start routes of a purchase (DACS_INTENT_APPROVAL=on), and a well-formed body for each.
const SIGNATURE = { plan: 'signature', sign: 'agreementSignature' };
export const START_ROUTES = Object.freeze(['start', 'plan', 'sign'].map((action) => `intent/${action}`));
export function startBody(route, { token, address, intent = 'intent' }) {
  const action = route.slice('intent/'.length);
  return { token, ...(action === 'start' ? { address } : { intent }), ...(SIGNATURE[action] ? { [SIGNATURE[action]]: 'signature' } : {}) };
}
