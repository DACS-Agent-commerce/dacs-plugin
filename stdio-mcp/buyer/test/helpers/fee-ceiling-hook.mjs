import {registerHooks} from 'node:module';

if (process.env.NODE_ENV !== 'test') throw new Error('test process required');
const url = new URL('../fixtures/fee-ceiling-client.mjs', import.meta.url).href;
registerHooks({resolve(specifier, context, next) {
  // The fixture itself reads the installed client.
  return specifier === '@kynesyslabs/dacs-client' && context.parentURL !== url ? {url, shortCircuit: true} : next(specifier, context);
}});
