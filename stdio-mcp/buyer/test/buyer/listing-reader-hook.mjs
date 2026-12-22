import {registerHooks} from 'node:module';

export async function loadListingReader() {
  const reader = new URL('../../src/listing.mjs', import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === reader && specifier === './protocol.mjs') {
        return {url: new URL('./protocol-stand-in.mjs', import.meta.url).href, shortCircuit: true};
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return await import(reader);
  } finally {
    hook.deregister();
  }
}
