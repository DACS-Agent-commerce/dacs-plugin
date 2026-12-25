// runtime.mjs as server.mjs imports it, in the test on the oldest Node. The real factory is made.
import { createPurchaseFactory as real } from '../../src/runtime.mjs';

export * from '../../src/runtime.mjs';
/** The purchase factories that the server made. Without one there is no `get()`. */
export const factories = [];
export const createPurchaseFactory = (...args) => { factories.push(real(...args)); return factories.at(-1); };
