// Puts test/fixtures/pay-driver.mjs in the place of the payment driver as buyer-adapter.mjs imports it. The real driver runs. In test processes only.
import { registerHooks } from 'node:module';

if (process.env.NODE_ENV !== 'test') throw new Error('test process required');
const url = new URL('../fixtures/pay-driver.mjs', import.meta.url).href, adapter = new URL('../../src/buyer-adapter.mjs', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  return specifier === './engine-pay.mjs' && context.parentURL === adapter ? { url, shortCircuit: true } : next(specifier, context);
} });
