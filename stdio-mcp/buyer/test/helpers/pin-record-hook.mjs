// Gives the buyer's two readers of the approved network record the record that DACS_TEST_PIN_RECORD names. Every other module keeps the client's own.
import {registerHooks} from 'node:module';

const record = process.env.DACS_TEST_PIN_RECORD;
if (process.env.NODE_ENV !== 'test' || !['mainnet', 'self-made'].includes(record)) throw new Error('test record refused');
const url = new URL(`../fixtures/pin-${record}.mjs`, import.meta.url).href;
const readers = ['../../src/admission.mjs', '../../src/guards.mjs'].map(path => new URL(path, import.meta.url).href);
registerHooks({resolve(specifier, context, next) {
  return specifier === '@kynesyslabs/dacs/wire' && readers.includes(context.parentURL) ? {url, shortCircuit: true} : next(specifier, context);
}});
