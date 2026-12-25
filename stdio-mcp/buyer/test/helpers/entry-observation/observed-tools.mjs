import * as real from '../../../src/buyer-adapter.mjs';
import { observation } from './state.mjs';

observation.redirects.tools = true;
export * from '../../../src/buyer-adapter.mjs';

/** Passes every call to the buyer of the entry and keeps the own code of a refused buy or resume, nothing else. */
export function createPurchaseTools(buyer, onError) {
  const noted = name => async (...args) => {
    try { return await buyer[name](...args); } catch (error) {
      observation.buyRefusals.push(Object.getOwnPropertyDescriptor(Object(error), 'code')?.value ?? null);
      throw error;
    }
  };
  return real.createPurchaseTools(Object.freeze({ buy: noted('buy'), resume: noted('resume'), status: (...args) => buyer.status(...args) }), onError);
}
