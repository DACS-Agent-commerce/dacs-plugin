// The app behind a loopback TLS proxy that is its public origin, and a purchase page there whose buyer wallet is signed in.
// A file that needs the purchase hold lifted imports ./lift-purchase-hold.mjs first and loads this module after it.
import assert from 'node:assert/strict';
import { pageFetch, startLoopbackHttpsProxy } from './loopback-https-proxy.mjs';
import { prepareArgs, prepareRefused, switchOnHarness } from './switch-on-world.mjs';
import { signInWallet } from './wallet-link.mjs';

/**
 * Starts the app with its own routers, SDK purchases, intent approval and the testnet-tp1 wallet over `node`, behind a loopback
 * TLS proxy whose origin is the app's public origin. `exchange` is the proxy's, `appOptions` are further options of the app.
 * Returns `{ h, proxy, settings }`, closed after the test; `settings` are the app's own ones, read again at each start.
 */
export async function startHttpsApp(t, { node, now, exchange, appOptions = {} }) {
  let h = null;
  const settings = { embeddedWallet: { writes: 'testnet-tp1' } };
  const proxy = await startLoopbackHttpsProxy(() => h.origin, { exchange });
  t.after(() => proxy.close());
  ({ h } = await switchOnHarness(t, { node, settings, appOptions: { now, ...appOptions },
    env: { DACS_PUBLIC_ORIGIN: proxy.origin, DACS_INTENT_APPROVAL: 'on', DACS_TRUST_PROXY: '1' } }));
  return { h, proxy, settings };
}

/**
 * Signs the connected wallet `demos` in at the app and opens its buyer session. Until the test ends, globalThis.fetch and
 * globalThis.location are those of a purchase page at the app's public origin with that sign-in. Returns `{ accountId, address }`.
 */
export async function openSignedInPage(t, { h, proxy }, demos) {
  const address = demos.getAddress().toLowerCase();
  const signHex = async (message) => (await demos.signMessage(message, { algorithm: 'ed25519' })).data;
  const { accountId, jar } = await signInWallet(h, { address, signHex });
  // The relay reads for a buyer whose session is open. Preparing opens it, and refuses a Listing that no directory holds.
  const buyer = { wallet: { address, claim: `did:demos:agent:${address.slice(2)}` } };
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, buyer)), prepareRefused);
  const { fetch: savedFetch, location: savedLocation } = globalThis;
  globalThis.fetch = pageFetch(proxy, jar, savedFetch);
  globalThis.location = new URL(`${proxy.origin}/portal/purchase/pur_test`);
  t.after(() => {
    globalThis.fetch = savedFetch;
    if (savedLocation === undefined) delete globalThis.location; else globalThis.location = savedLocation;
  });
  return { accountId, address };
}
