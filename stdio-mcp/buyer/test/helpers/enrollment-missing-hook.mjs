// Loads the purchase runtime once more beside a client without the verified enrollment reader, in a test process only. The runtime that every
// other test uses keeps the installed client.
import { registerHooks } from 'node:module';

if (process.env.NODE_ENV !== 'test') throw new Error('test process required');

const runtime = `${new URL('../../src/runtime.mjs', import.meta.url).href}?without-enrollment-reader`;
registerHooks({ resolve(specifier, context, next) {
  return context.parentURL === runtime && specifier === '@kynesyslabs/dacs-client/host/verified-enrollment-reader'
    ? { url: new URL('../fixtures/no-enrollment-reader.mjs', import.meta.url).href, shortCircuit: true } : next(specifier, context);
} });

/** The real purchase factory of that second copy. */
export const { createPurchaseFactory } = await import(runtime);
