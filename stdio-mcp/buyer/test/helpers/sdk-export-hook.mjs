// Puts the client with a changeable fee limit in the place of the installed one, for every module loaded after this file.
import {registerHooks} from 'node:module';

const url = new URL('../fixtures/sdk-export-client.mjs', import.meta.url).href;
registerHooks({resolve(specifier, context, next) {
  // The fixture itself reads the installed client.
  return specifier === '@kynesyslabs/dacs-client' && context.parentURL !== url ? {url, shortCircuit: true} : next(specifier, context);
}});
