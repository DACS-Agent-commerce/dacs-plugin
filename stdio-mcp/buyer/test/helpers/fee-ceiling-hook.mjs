import {registerHooks} from 'node:module';

if (process.env.NODE_ENV !== 'test') throw new Error('test process required');
const url = new URL('../fixtures/fee-ceiling-client.mjs', import.meta.url).href;
registerHooks({resolve(specifier, context, next) {
  return specifier === '@kynesyslabs/dacs-client' ? {url, shortCircuit: true} : next(specifier, context);
}});
