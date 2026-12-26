// Runs one purchase start in a world of factory-world.mjs and notes, in order, what it asked of the seller, the node, the person and the wallet's
// key, each with the wallet pass that ran at that moment. It changes nothing. A test file imports its hooks first, as runtime-seller.test.mjs does.
import { readFileSync } from 'node:fs';
import { entry } from './keystore-entry-hook.mjs';

const { construction } = await import('./construction-observer-hook.mjs');
const { createFactoryWorld, settle } = await import('./factory-world.mjs'), { isPaymentFeeRead } = await import('./world-effects.mjs');
/** The client's own number: the fee limit that it bound to a request before it asked for the permit. */
const { requestFeeCeilingOf } = await import(new URL('./wallet/signed-write-fees.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);

/**
 * Calls `note(name, given, answer)` for each request to the world's newest seller, which the factory has met. `name` is short: the session route, `description`, or the route inside a
 * command. When `note` resolves to an answer, the seller gives that one instead of its own, which `answer()` makes.
 */
export function noteSellerRequests(world, note) {
  const { routes } = world.sellers.at(-1);
  for (const [route, own] of Object.entries(routes)) routes[route] = async given => {
    const inner = route.endsWith('/commands') ? JSON.parse(Buffer.from(given.body).toString('utf8')).body.route : route.split(' ')[1];
    const name = route.startsWith('GET ') ? 'description' : inner.replace(/^\/dacs\/v1\//, '').replace(/^sessions\//, ''), answer = () => own(given);
    return await note(name, given, answer) ?? answer();
  };
}

/**
 * Run one start to its end in a fresh world, which `onWorld(world)` gets before the start. It ends before the page of the payment. It resolves plain data, and the world is closed by then.
 * - `events` has `{what, name, pass}` in order. `what` is seller, node, page, key (the wallet asks its authority for a signature or a send), preview,
 *   permit or request, and `pass` the number of the running wallet pass, or 0 outside of one. `isSaved` says whether the purchase existed already.
 * - `previews`, `permits` and `sends` have what the bridge's wallet view was given and gave, and `limits` the fee limit that the client named for each send.
 */
export async function observeStart(t, options = {}) {
  const events = [], pages = [], previews = [], permits = [], sends = [], journals = new Set();
  let isSaved = () => false, w = null;
  const note = (what, name) => { events.push({ what, name, pass: entry.running, isSaved: isSaved() }); };
  w = await createFactoryWorld(t, { connector: 'real', ...options,
    chain(message, ...rest) { note('node', message); if (isPaymentFeeRead(message, w)) throw new TypeError('fetch failed'); return options.chain?.(message, ...rest); },
    answer({ number, html }) { const kind = ['start', 'anchor'][number - 1] ?? 'payment'; note('page', kind); pages.push({ kind, html }); return 'approve'; } });
  options.onWorld?.(w);
  Object.assign(entry, { calls: [], compositions: [], passes: [], closed: [], asking: phase => note('key', phase), view(view, { anchorJournal } = {}) {
    journals.add(anchorJournal);
    return { ...view,
      async preparePaidWrite(...given) { note('preview'); const made = await view.preparePaidWrite(...given); previews.push(made); return made; },
      async authorizePaidWrite(...given) { note('permit'); const permit = await view.authorizePaidWrite(...given); permits.push(permit); return permit; },
      async request(...given) { note('request', given[0]?.method); sends.push(given); return view.request(...given); } };
  } });
  construction.clear();
  try {
    const { adapter, readers } = await w.factory.get(), [{ args: [options_] }] = construction.named('buildPurchaseService'), { dacsProtocol: { walletAgreement: { journal } } } = options_;
    isSaved = () => options_.db.prepare("SELECT count(*) AS saved FROM operations WHERE kind = 'purchase'").get().saved > 0;
    noteSellerRequests(w, name => { note('seller', name); });
    events.length = 0;
    const { value: view, error } = await settle(adapter.buy(w.request)), operation = view && readers.operation(view.purchaseId);
    await Promise.allSettled(w.visits);
    return { view, error, operation, events, pages, previews, permits, sends, limits: sends.map(([request]) => requestFeeCeilingOf(request)), history: view && readers.history(view.purchaseId), walletRows: (await journal.entries()).map(([, row]) => row), journals: journals.size,
      isWalletJournal: entry.calls.every(call => call.journal === journal), sessions: entry.calls.map(({ feeCeilingOs }) => feeCeilingOs), passes: entry.passes.map(({ feeCeilingOs }) => feeCeilingOs),
      saved: JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')), debits: w.reserved(), signatures: { ...w.sigs }, confirms: w.node.confirms, broadcasts: w.node.broadcasts };
  } finally {
    isSaved = () => false;
    Object.assign(entry, { asking: null, view: null });
    await w.factory.close();
  }
}
