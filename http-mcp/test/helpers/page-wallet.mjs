// The page's wallet over the enabled app of a start-to-delivery world: the shipped wallet session with the runtime a page
// loads, signing with the key of the world's linked buyer. Its requests go to the mounted routes, with the sign-in of the
// buyer's page; every other request of the process passes unchanged. The world hands a purchase out, and `pay` gives its
// payload and capability to the wallet as the page does.
import { portalEffect } from './wallet-check.mjs';
import './tp1-messages.mjs';
import { createSdkWalletSession } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { TEST_FEE_LIMIT } from './fee-limits.mjs';
import { createFakeIndexedDb } from './indexeddb-double.mjs';
import { memoryAnchorJournal } from './dacs-storage-anchor-wallet-fixture.mjs';
import { publicFetch } from './oauth.mjs';
import { transport } from './portal-tp1.mjs';
import { createFakeClock, createFakeLocks } from './wallet-fence-doubles.mjs';

// Loaded after tp1-messages.mjs has given the runtime its page globals.
const { Demos, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');
const STOPS = { bind: 'bind', signature: 'signature' };

/**
 * Opens one unlocked wallet session for `world.buyer` and closes it with the test. Counters are cumulative over all sessions
 * and read as copies: `dialogs()` counts opened payment consents, `signatures()` the transactions the wallet's own signer
 * signed, `requests()` lists every request of the wallet as `[name, status, error]`, `bindings()` every binding request with its
 * real answer, and `nodeCalls()` counts what the node got.
 */
export async function pageWallet(world) {
  const { t, h, node, buyer } = world, page = h.config.publicOrigin, networkFetch = globalThis.fetch, savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  const sessions = new Set(), requests = [], bindings = [], counts = { dialogs: 0, signatures: 0 }, locks = createFakeLocks(), clock = createFakeClock();
  let indexedDB = createFakeIndexedDb(), consent = null, stop = null, closed = false;
  const baseline = { confirms: node.confirms.length, broadcasts: node.broadcasts.length };
  const mine = (list) => list.filter(({ content }) => content.from === buyer.wallet).length;

  class CountingDemos extends Demos {
    async sign(...args) {
      const signed = await super.sign(...args);
      counts.signatures += 1;
      return signed;
    }
  }
  // Only a request to the app's public origin is the page's. It carries the origin and the buyer's sign-in, as a browser adds them.
  async function pageFetch(input, init = {}) {
    const request = input instanceof Request ? input : null, url = new URL(request ? request.url : String(input), page);
    if (url.origin !== page) return networkFetch(input, init);
    const headers = new Headers(init.headers ?? request?.headers);
    headers.set('origin', page);
    headers.set('cookie', buyer.user.jar.header(url));
    const body = init.body ?? (request && request.method !== 'GET' ? await request.text() : undefined);
    const response = await publicFetch(h)(url, { method: init.method ?? request?.method ?? 'GET', headers, body, signal: init.signal });
    const sent = typeof body === 'string' ? JSON.parse(body) : {}, asked = url.pathname.endsWith('-wallet-binding') ? sent : null;
    const { error = null } = response.ok ? {} : await response.clone().json().catch(() => ({}));
    requests.push([asked?.phase || sent.params?.[0]?.message || sent.params?.[0]?.extra || url.pathname.split('/').at(-1), response.status, ...(error ? [error] : [])]);
    if (asked) bindings.push({ phase: asked.phase, status: response.status, error, transfer: asked.transfer ?? null });
    if (stop) {
      if (stop.reached) stop.later.push(asked?.phase ?? url.pathname);
      else if (asked?.phase === stop.phase && response.status === 200) {
        // The page is gone with the answer: the wallet locks and never reads it.
        stop.reached = true;
        stop.session.lock();
        throw new TypeError('the page was closed');
      }
    }
    return response;
  }

  async function openSession() {
    let session = null;
    const approve = async (request) => {
      counts.dialogs += 1;
      return consent ? consent(request, session) : true;
    };
    session = createSdkWalletSession({ DemosCtor: CountingDemos, validateMnemonic, transactionTransport: transport(page), anchorJournal: memoryAnchorJournal(),
      approve, indexedDB, locks, clock });
    sessions.add(session);
    await session.importMnemonic(buyer.mnemonic);
    return session;
  }
  function close() {
    if (closed) return;
    closed = true;
    for (const session of sessions) session.lock();
    globalThis.fetch = networkFetch;
    if (savedLocation) Object.defineProperty(globalThis, 'location', savedLocation); else delete globalThis.location;
  }

  t.after(close);
  globalThis.fetch = pageFetch;
  Object.defineProperty(globalThis, 'location', { value: new URL(page + '/'), configurable: true, writable: true });
  const p = {
    session: await openSession(),
    /** Another unlocked session over the same browser storage and locks, as a second tab. */
    openTab: () => openSession(),
    /** Locks the page's session and opens its replacement over the same storage, as a page loaded again. */
    async reload() {
      p.session.lock();
      indexedDB = indexedDB.restart();
      return (p.session = await openSession());
    },
    /**
     * Asks the wallet once for the payment of `order`, a purchase the world handed out, and returns the wallet's own answer.
     * `approve(request, session)` answers the payment dialog; only true approves, and without it the dialog is approved.
     * With `stopAfter`, `bind` or `signature`, the page closes on the real answer to that step.
     */
    async pay(order, { session = p.session, approve, stopAfter } = {}) {
      if (stopAfter !== undefined && !Object.hasOwn(STOPS, stopAfter)) throw new TypeError('stopAfter is bind or signature');
      let failure;
      consent = approve && (async (...args) => {
        try { return await approve(...args); } catch (error) { failure = { error }; return false; }
      });
      stop = stopAfter ? { phase: STOPS[stopAfter], session, reached: false, later: [] } : null;
      const wanted = stop;
      try {
        session.setRelayAccess(order.relay.capability);
        const effect = portalEffect(world.purchase(order).operation, 'payment', { payload: order.payload },
          body => world.route(order, 'wallet-check', body));
        const answer = await session.request({ method: 'sendTransaction', params: [order.payload], effect }, TEST_FEE_LIMIT);
        if (failure) throw failure.error;
        if (wanted && (!wanted.reached || wanted.later.length)) throw new Error(`the page did not stop after ${stopAfter}: ${JSON.stringify([wanted.later, answer])}`);
        return answer;
      } finally { consent = null; stop = null; }
    },
    /** Reports the wallet's `answer` for `order` as the page does and returns the route's JSON. */
    report: (order, answer) => (answer.success ? world.reportWallet(order, { txHash: answer.data.hash })
      : world.reportWallet(order, { walletError: answer.error.message, walletErrorCode: answer.error.code, ...(answer.data?.hash ? { txHash: answer.data.hash } : {}) })),
    /** The kinds of the wallet's own saved records of its payment of `order`. */
    records: (order) => indexedDB.committedRecords(JSON.stringify(['pay', order.id, order.content.nonce])).map(({ kind }) => kind),
    dialogs: () => counts.dialogs,
    signatures: () => counts.signatures,
    bindings: () => structuredClone(bindings),
    requests: () => structuredClone(requests),
    nodeCalls: () => ({ confirmTx: mine(node.confirms.slice(baseline.confirms)), broadcastTx: mine(node.broadcasts.slice(baseline.broadcasts)) }),
    close,
  };
  return p;
}
