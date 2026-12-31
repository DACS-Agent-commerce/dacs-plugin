// The package ships with purchases on. A process that loads this file before any module of the buyer runs with them switched off.
import {registerHooks} from 'node:module';

const activation = new URL('../../src/activation.mjs', import.meta.url).href, held = new URL('../fixtures/activation-held.mjs', import.meta.url).href;
registerHooks({resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  return resolved.url === activation ? {...resolved, url: held} : resolved;
}});
