import * as real from '../../../src/runtime.mjs';
export * from '../../../src/runtime.mjs';
export const createPurchaseFactory = (cfg, seams) => globalThis.__OBSERVE_FACTORY__(real.createPurchaseFactory, cfg, seams);
