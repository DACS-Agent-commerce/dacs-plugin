// The shared boot of the tests that drive the composed app over HTTP with SDK purchases and intent approval on: the real app
// on a listening server, a node double and two loopback fixtures behind its one outbound fetch, a signed Listing its verifier
// accepts, and recorders around the router factories and around the selector a Start asks for its buyer session.
//
// It never lifts the purchase hold. The selector's recorder goes in while src/sdk/switch-on.mjs loads, so a test imports this
// file first and everything that loads the app (./flows.mjs and ./harness.mjs too) with `await import(...)` after its first
// boot. A boot whose selector was not recorded fails.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import * as recorderNamespace from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { startChainFixture } from '../fixtures/chain-server.mjs';
import { startDirectoryFixture } from '../fixtures/directory-server.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';

const SELLER_ORIGIN = 'https://seller.example';
const SWITCH_ON = new URL('../../src/sdk/switch-on.mjs', import.meta.url).href;
const RECORDED_STARTS = new URL('./recorded-start-intents.mjs', import.meta.url).href;
/** The node messages the double answers, by the class each is counted in. A storage program is read with a GET. */
const NODE_READS = new Map([['getBlockByNumber', 'identity'], ['getAddressInfo', 'balance'], ['getAddressNonce', 'nonce'], ['getNetworkParameters', 'fee'], ['getNetworkInfo', 'network']]);

/** What each open harness has recorded, by the harness. */
const worlds = new WeakMap();
/** The world whose app was started last. One world is open at a time. */
let booted = null;
/** The resolve hook: undefined before the first boot of this process, null once it is taken away again. */
let startsHook;

/** Registers the hook at the first boot only: later boots get the modules it already linked. */
function hookStarts() {
  if (startsHook !== undefined) return;
  startsHook = registerHooks({ resolve: (specifier, context, next) => (specifier === '../portal/start-intent.mjs' && context.parentURL === SWITCH_ON
    ? { url: RECORDED_STARTS, shortCircuit: true } : next(specifier, context)) });
}

function unhookStarts() {
  startsHook?.deregister();
  startsHook = null;
}

/** Builds the real Start service of the app that is starting, with a recorder that asks the selector in `options` once per call. */
export function recordStartIntents(createStartIntents, options) {
  const { latest } = booted, received = options.admittedBindingFor, calls = [];
  assert.equal(latest.selector, null, 'an app builds its Start service once');
  latest.selector = Object.freeze({ received, calls });
  function admittedBindingFor(operation) {
    const call = { operation, result: undefined }, answer = received(operation);
    calls.push(call);
    answer.then((result) => { call.result = result; }, () => {});
    return answer;
  }
  return createStartIntents({ ...options, admittedBindingFor });
}

/** The app's one outbound fetch: the node double, the directory fixture, and a counted refusal of everything else. */
function countedFetch({ node, nodeOrigin, chain, directory, calls }) {
  const directoryOrigin = new URL(directory.url).origin;
  /** The read class of a request to the node, 'write' for a call that is no read, or undefined. */
  const classOf = ({ pathname }, init) => {
    if (!init?.body) return (init?.method ?? 'GET') === 'GET' && pathname.startsWith('/storage-program/') ? 'storage' : undefined;
    const { method, params } = JSON.parse(init.body);
    return method === 'nodeCall' ? NODE_READS.get(params?.[0]?.message) : 'write';
  };
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === directoryOrigin) return fetch(input, init);
    const kind = url.origin === nodeOrigin ? classOf(url, init) : undefined;
    if (kind === 'write') calls.nodeWrites += 1;
    else if (kind) {
      calls.nodeReads[kind] += 1;
      if (kind === 'identity') return node.fetch(input, init);
      // The scripted blocks carry no simulation marker and the app refuses a node that marks only some answers, so the
      // fixture's answers go on without theirs.
      const { status, body } = await fetch(new URL(url.pathname + url.search, chain.url), init);
      return new Response(body, { status, headers: { 'content-type': 'application/json' } });
    } else {
      calls.unexpected += 1;
      if (url.origin === SELLER_ORIGIN) calls.sellerSends += 1;
    }
    throw new TypeError(`fetch failed: this test network does not answer ${url.origin}`);
  };
}

/**
 * Starts the app with SDK purchases and intent approval on, before any buyer, purchase or Start exists. `env` goes over those
 * settings, and undefined removes one. Resolves `{ h, listing, close }`: the startHarness result, whose `restart` boots again on
 * the same data, port, recorders and Listing; the signed Listing of a seller at https://seller.example; and `close()`, which
 * closes everything once, every call returning the same promise. A failed boot leaves nothing open and rejects with its own error.
 */
export async function openAdmittedStartHarness({ env = {} } = {}) {
  const seller = createEphemeralWallet(), listing = fixtureListing(seller, { publicEndpoint: SELLER_ORIGIN });
  const calls = { nodeReads: { identity: 0, storage: 0, balance: 0, nonce: 0, fee: 0, network: 0 }, nodeWrites: 0, sellerSends: 0, unexpected: 0 };
  const world = { boots: 0, latest: null, calls };
  let h, chain, directory, closing;
  async function closeOpened() {
    try { await h?.close({ keepFixtures: true }); } finally {
      unhookStarts();
      await chain?.close();
      await directory?.close();
    }
  }
  const close = () => (closing ??= closeOpened());
  const recorded = (name, factory) => (options) => {
    if (name === 'portal') world.boots += 1;
    world.latest[name] = options;
    return factory(options);
  };
  function assertSelectorRecorded() {
    if (h.config.sdkPurchases !== 'on') return;
    assert.ok(world.latest.selector?.received === h.app.services.switchOn.admittedBindingFor, "the app's selector is recorded: nothing loaded the app before the first boot");
  }
  try {
    hookStarts();
    const { startHarness } = await import('./harness.mjs');
    const { NODE_ORIGIN, TRANSPORT_AUTHORITY, tp1Node } = await import('./switch-on-world.mjs');
    const { verifiedOffer } = await import('./admitted-session.mjs');
    const { createPortalRouter } = await import('../../src/portal/routes.mjs');
    const { createAgreementCreateRouter } = await import('../../src/portal/agreement-create-routes.mjs');
    const { createAgreementCreateEvidenceRouter } = await import('../../src/portal/agreement-create-evidence.mjs');
    chain = await startChainFixture();
    directory = await startDirectoryFixture();
    const listingVerifierFactory = () => ({ async verify(asked) {
      if (asked.seller === seller.claim && asked.listingId === listing.listingId && asked.version === listing.listingVersion) return verifiedOffer({ listing, seller: seller.claim, payee: seller.address });
      calls.unexpected += 1;
      throw new Error('the verifier of this test answers for its own Listing only');
    } });
    h = await startHarness({ chain, directory, fetchImpl: countedFetch({ node: tp1Node(), nodeOrigin: NODE_ORIGIN, chain, directory, calls }),
      env: { DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_PORTAL_AUTO_ADVANCE: 'off', DACS_CHAIN_RPC_URL: NODE_ORIGIN, DACS_CHAIN_NETWORK: 'demos-testnet',
        DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY, ...env },
      // Runs at every boot, before the app is built.
      configure(config) {
        world.latest = { portal: null, agreementCreate: null, evidence: null, selector: null };
        booted = world;
        return config;
      },
      appOptions: { recorderNamespace, listingVerifierFactory, routerFactories: { portal: recorded('portal', createPortalRouter),
        agreementCreate: recorded('agreementCreate', createAgreementCreateRouter), evidence: recorded('evidence', createAgreementCreateEvidenceRouter) } } });
    assertSelectorRecorded();
    const { restart } = h;
    h.restart = async (options) => { await restart(options); assertSelectorRecorded(); };
    worlds.set(h, world);
    return { h, listing, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

/**
 * What the harness `h` of openAdmittedStartHarness has recorded: `{ boots, portal, agreementCreate, evidence, selector, calls }`.
 * `boots` counts the apps started so far. `portal`, `agreementCreate` and `evidence` are the options the latest app gave each
 * router factory, or null for one it did not call. `selector` is `{ received, calls }`, the selector the latest app gave its Start
 * service and a `{ operation, result }` for each time a Start asked it, or null with purchases off. `calls` counts the requests since
 * the harness was opened: `nodeReads` by class; `nodeWrites`, all refused; `sellerSends`, all refused; and `unexpected`, every seller
 * request and every other refused request or Listing question, node writes apart.
 */
export function observationsOf(h) {
  const { boots, latest, calls } = worlds.get(h);
  return { boots, ...latest, calls: Object.freeze({ ...calls, nodeReads: Object.freeze({ ...calls.nodeReads }) }) };
}
