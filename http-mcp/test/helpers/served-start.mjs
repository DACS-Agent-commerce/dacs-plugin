// The purchase page's own Start module (public/portal-intent/start.mjs) with a real wallet session, over the app of a
// create-journal driver. The browser's absolute module URLs load the served files; only the wallet UI and the bridge that
// builds the session are this module's own. The server's Start and sign answers of a purchase whose Agreement is signed are
// given here, so that a click goes straight to the CREATE stage; every other request reaches the app.
//
// Import ./lift-purchase-hold.mjs before this module.
import { registerHooks } from 'node:module';
import { createSdkWalletSession, hookedProviderUrl } from './create-journal-driver.mjs';

const [{ createFakeIndexedDb }, { transport: tp1Transport }, { createFakeClock }, { validateMnemonic }] = await Promise.all([
  import('./indexeddb-double.mjs'),
  import('./portal-tp1.mjs'),
  import('./wallet-fence-doubles.mjs'),
  import('../../public/portal/embedded-wallet/demos-runtime.mjs'),
]);

const ASSETS = '/portal/assets/', OWN = ['embedded-wallet-bridge.mjs', 'embedded-wallet/ui.mjs'];
registerHooks({ resolve(specifier, context, next) {
  if (!specifier.startsWith(ASSETS)) return next(specifier, context);
  const name = specifier.slice(ASSETS.length);
  if (OWN.includes(name)) return { url: import.meta.url, shortCircuit: true };
  if (name === 'embedded-wallet/sdk-provider.mjs') return { url: hookedProviderUrl, shortCircuit: true };
  return next(new URL(`../../public/portal/${name}`, import.meta.url).href, context);
} });

let page = null;
export const sessionFactory = (args) => page.session(args);
export const createIndexedDbVaultStore = () => ({ get: async () => null });
export const createMemoryVaultStore = createIndexedDbVaultStore;
export const mountEmbeddedWallet = (_root, options) => { page.options = options; return {}; };

// The module keeps its signature journal in the database that the browser had when the page was opened.
globalThis.indexedDB = createFakeIndexedDb();
export const start = await import('../../public/portal-intent/start.mjs');

/** The server's Start answer for a seeded purchase `p` whose Agreement was signed before, and its answer to the sign step. */
export function signedAnswers(p, delivery) {
  const { view, start: { intent, listing, delegation: { payload }, wallet } } = p.input;
  const answer = { id: p.id, status: 'agreement_pending', terms: view.terms, termsHash: view.termsHash, delivery, expiresAt: view.expiresAt };
  return { sign: answer, start: { ...answer, paidWriteFeeCeilingOs: p.feeCeilingOs, start: { intent, listing, delegation: { payload, message: 'dacs-seller-http:v1:delegation' }, wallet,
    resume: { kind: 'signed', identity: { bundle: p.bundle }, challenge: { sessionNonce: p.bundle.sessionNonce }, challengeScope: { generatedAt: p.generatedAt },
      context: { vetRefs: p.vetRefs }, agreement: { draft: p.draft }, delivery: delivery && { id: delivery.id, state: delivery.state } } } } };
}

/**
 * Opens the page of driver `d` and unlocks its wallet. `onSession` may wrap the session that the page gets, `indexedDB` is this
 * browser's database, `module` another instance of the Start module, as a second tab has. Returns the page: `click(p, options)`
 * runs the Start of a seeded purchase (`answers: null` sends its requests to the app), `dialogs` are the approvals that were asked,
 * `posts` the paths that the page posted to, `lock()` is the wallet UI's lock, and `api` asks a route as the page does.
 */
export async function openServedPage(t, d, { onSession = (session) => session, indexedDB = d.indexedDB, sdk = true, module = start } = {}) {
  const w = { dialogs: [], posts: [], scripts: new Map(), session: null };
  globalThis.indexedDB = indexedDB;
  const pageFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input), globalThis.location);
    if (init?.method === 'POST') w.posts.push(pathname);
    const scripted = w.scripts.get(pathname);
    return scripted ? Response.json(scripted) : pageFetch(input, init);
  };
  page = { async session({ approve, fenceSdk }) {
    const session = createSdkWalletSession({ DemosCtor: fenceSdk(d.DriverDemos), validateMnemonic, approve, transactionTransport: tp1Transport(d.publicOrigin),
      indexedDB, locks: d.locks.tab(), clock: createFakeClock() });
    t.after(() => session.lock());
    await session.importMnemonic(d.mnemonic);
    return w.session = onSession(session);
  } };
  await module.openEmbeddedWallet({}, { sdk });
  await page.options.sessionFactory({ approve: async (request) => { w.dialogs.push(request); request.onShown?.(); return true; } });
  const { options } = page;
  w.lock = () => { w.session.lock(); options.onPublicState({ locked: true }); };
  w.drop = () => options.onPublicState({ locked: true });
  w.api = async (path, body) => {
    const response = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), json = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(json.message ?? 'refused'), { code: json.error, status: response.status });
    return json;
  };
  w.click = (p, options = {}) => {
    // The scripted answer is the one from before a claim, as a page has it whose Start was answered while another one claimed.
    // After a claim the server answers with a recovery Start instead: a test that needs it gives those answers itself.
    const beforeClaim = () => { const known = d.ports.delivery.forOperation(p.id); return signedAnswers(p, known && { ...known, state: 'issued' }); };
    const answers = options.answers === undefined ? beforeClaim() : options.answers, base = `/portal/api/purchase/${p.id}/intent`;
    if (answers) w.scripts.set(`${base}/start`, answers.start).set(`${base}/sign`, answers.sign);
    return module.run({ id: p.id, token: p.token, address: d.address, api: options.api ?? w.api, log: options.log ?? (() => {}), recheck: options.recheck });
  };
  return w;
}
