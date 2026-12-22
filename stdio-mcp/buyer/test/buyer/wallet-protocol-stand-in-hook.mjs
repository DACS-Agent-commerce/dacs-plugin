import {registerHooks} from 'node:module';

/** Loads wallet.mjs with the stand-in for its own ./protocol.mjs import; every other module and import resolves normally. */
export async function loadWallet() {
  const wallet = new URL('../../src/wallet.mjs', import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === wallet && specifier === './protocol.mjs') {
        return {url: new URL('./wallet-protocol-stand-in.mjs', import.meta.url).href, shortCircuit: true};
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return await import(wallet);
  } finally {
    hook.deregister();
  }
}
