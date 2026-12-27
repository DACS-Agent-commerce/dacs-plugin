// Non-browser contract test: the scripted `/view` and `/challenge` answers
// that browser tests put before the page carry, at every level, the exact
// field keys of the real server's answers for the same status, so a server
// response shape change fails this test immediately. The scripted answers are
// read from the routes that the browser helpers register, without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { linkedUser, tokenFrom, tool } from './helpers/flows.mjs';
import { startHarness } from './helpers/harness.mjs';
import { linkAccount } from './helpers/oauth.mjs';
import { linkSession } from './helpers/wallet-link.mjs';
import { openPortal, routeSimulatedPurchaseView, seededPurchaseTerms, simulatedPurchase } from './helpers/portal-tp1.mjs';
import { AGREEMENT_PROFILE, accountOf, postJson, seedHandoffPurchase, switchOnHarness } from './helpers/switch-on-world.mjs';
import { PURPOSES } from '../src/wallet/challenges.mjs';
import { approvedPayment } from '../public/portal/approved-payment.mjs';

const PAGE = 'http://127.0.0.1:8080', PURCHASE = PAGE + '/portal/api/purchase/example/';
const SOURCE = 'devnet-agreement-transport/v1';

/** The keys at every level: those of an object and of each different element of a list. */
function shape(value) {
  if (Array.isArray(value)) return [...new Map(value.map((item) => [JSON.stringify(shape(item)), shape(item)])).values()];
  if (value === null || typeof value !== 'object') return 'value';
  return Object.fromEntries(Object.keys(value).sort().map((name) => [name, shape(value[name])]));
}
const assertSameKeys = (scripted, real, label) => assert.deepEqual(shape(scripted), shape(real), `${label}: keys at every level`);

/**
 * A browser stand-in that loads no page. `ask` returns the answer of the routes that were registered on it, as the page would
 * read it, and `stored` holds what was saved in the page's storage. Its wallet has the given address.
 */
function silentBrowser(address) {
  const routes = [], stored = new Map();
  const element = new Proxy({ page: () => page, count: async () => 1, innerText: async () => address }, {
    get: (known, name) => (name === 'then' ? undefined : known[name] ?? (() => element)),
  });
  const page = {
    on() {}, setDefaultTimeout() {}, async exposeFunction() {}, async addInitScript() {}, async goto() {}, async waitForFunction() {},
    async evaluate(_work, entry) { if (Array.isArray(entry)) stored.set(...entry); },
    async route(url, handler) { routes.push({ url, handler }); },
    locator: () => element,
    getByRole: () => element,
  };
  const context = { newPage: async () => page, close: async () => {} };
  return { browser: { newContext: async () => context }, page, stored,
    async ask(url) {
      let answer;
      await routes.findLast((route) => route.url === '**/*' || route.url === url).handler({
        request: () => ({ url: () => url, method: () => 'POST', headers: () => ({}) }),
        fulfill: async ({ json }) => { answer = JSON.stringify(json); },
      });
      return JSON.parse(answer);
    } };
}

/** What `openPortal` with these options answers to the page's request for `url`. */
async function opened(t, address, options, url) {
  const { browser, ask } = silentBrowser(address);
  await openPortal(t, browser, options);
  return ask(url);
}

test('scripted purchase /view answers match the real server keys for each status', async (t) => {
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const buyer = await linkedUser(h);
  const seller = createEphemeralWallet();
  const accountId = accountOf(h, buyer);
  const wallet = buyer.wallet.address;
  const baseTerms = seededPurchaseTerms(h, { seller, listingId: 'key-check', price: '4', amountOs: '4000000000' });
  const realView = async (key, purchase) => {
    const { id, token } = seedHandoffPurchase(h, { accountId, wallet, key, terms: baseTerms, ...purchase });
    if (purchase.protocol) {
      const { terms } = h.app.services.ops.get(accountId, id);
      h.app.db.prepare('UPDATE operations SET terms_hash=? WHERE id=?').run(contentHash(terms), id);
    }
    const res = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
    assert.equal(res.status, 200, `${key}: real /view status`);
    assert.equal(res.body.status, purchase.status);
    return res.body;
  };

  const realByStatus = new Map();
  const sessionCommandCapability = { expiresAt: Date.parse(baseTerms.approvalExpiresAt) };
  for (const status of ['awaiting_approval', 'approved', 'cancelled']) {
    realByStatus.set(status, await realView(`view-${status}`, { status, protocol: null,
      ...(status === 'approved' ? { state: { protocol: { sessionCommandCapability } } } : {}) }));
  }

  for (const status of ['awaiting_approval', 'approved']) {
    assertSameKeys(await opened(t, wallet, { status }, PURCHASE + 'view'), realByStatus.get(status), `openPortal ${status}`);
  }

  // The route of the simulated-profile wording test, before and after its status changes.
  let status = 'awaiting_approval';
  const simulated = silentBrowser(wallet), id = 'op_simulated_wording';
  await routeSimulatedPurchaseView(simulated.page, { origin: h.origin, id, status: () => status, wallet, seller, listingId: 'oc-wording', price: '3', amountOs: '3000000000' });
  for (status of ['awaiting_approval', 'cancelled']) {
    const view = await simulated.ask(`${h.origin}/portal/api/purchase/${id}/view`);
    assert.equal(view.status, status);
    assertSameKeys(view, realByStatus.get(status), `simulated profile ${status}`);
  }

  // The page of the OAuth test, whose wallet is an extension.
  assertSameKeys(await opened(t, wallet, { status: 'awaiting_approval', extension: buyer.wallet,
    ...simulatedPurchase({ seller, listingId: 'browser-report', price: '4', amountOs: '4000000000', commitment: 'c'.repeat(64) }) }, PURCHASE + 'view'),
  realByStatus.get('awaiting_approval'), 'OAuth awaiting_approval');

  // An Agreement purchase with a transport source. The server repeats its saved protocol terms and builds `evidence.protocol` from its saved progress.
  const agreement = await realView('view-protocol', { status: 'approved', protocol: { profile: AGREEMENT_PROFILE, jobId: null, transportBinding: { source: SOURCE } },
    state: { protocol: { stage: 'identity', attempts: [], sessionCommandCapability } } });
  assert.equal(agreement.evidence.protocol.stage, 'identity');
  assertSameKeys(await opened(t, wallet, { source: SOURCE }, PURCHASE + 'view'), agreement, 'openPortal with a transport source');
});

test('scripted sign-in and identity /view answers match the real server keys', async (t) => {
  const h = await startHarness({ env: { DACS_IDENTITY_WRITES: 'simulated-fixture-only' } });
  t.after(() => h.close());
  const wallet = createEphemeralWallet(), { address } = wallet;
  const { callback } = await linkAccount({ harness: h, wallet });
  const signIn = { flow: 'authorize' }, signInApi = PAGE + '/portal/authorize/example/api/';
  assertSameKeys(await opened(t, address, signIn, signInApi + 'view'), callback.view, 'sign-in');
  assertSameKeys(await opened(t, address, signIn, signInApi + 'challenge'), callback.challenge, 'sign-in /challenge');

  const user = await linkedUser(h, 'dacs.account.read dacs.identities.write');
  const start = await tool(h, user, 'start_identity_action', { idempotencyKey: 'scripted-identity-keys', action: 'add', kind: 'github' });
  const token = tokenFrom(start.portalUrl), api = `/portal/api/identity/${start.operationId}/`;
  await postJson(h, api + 'view', { token });
  assert.equal((await postJson(h, api + 'connected', { token, address: user.wallet.address })).status, 200);
  const real = await postJson(h, api + 'view', { token });
  const scripted = await opened(t, address, { flow: 'identity', status: 'awaiting_public_proof' }, PAGE + '/portal/api/identity/example/view');
  assert.deepEqual([real.status, real.body.status], [200, scripted.status]);
  assertSameKeys(scripted, real.body, 'identity awaiting_public_proof');
});

test('the approval that openPortal saves is the record the page makes of the scripted answers', async (t) => {
  const { address } = createEphemeralWallet();
  const { browser, ask, stored } = silentBrowser(address);
  await openPortal(t, browser, { status: 'awaiting_approval', approval: true });
  const { id, terms, termsHash } = await ask(PURCHASE + 'view'), { message } = await ask(PURCHASE + 'challenge');
  // The page compares an earlier approval with the new one as JSON text, so the order of the keys counts too.
  assert.equal(stored.get('dacs:approved:example'), JSON.stringify(approvedPayment({ id, terms, termsHash, address, message })));
});

test('scripted purchase /challenge answer matches the real server challenge keys', async (t) => {
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const buyer = await linkedUser(h);
  const wallet = buyer.wallet.address;
  const scripted = await opened(t, wallet, { status: 'awaiting_approval' }, PURCHASE + 'challenge');

  // The purchase route itself refuses while it is held. Its answer is what the server's challenge service issues here.
  const realApproval = h.app.services.challenges.issue({
    purpose: PURPOSES.APPROVE_PURCHASE,
    address: wallet,
    accountId: accountOf(h, buyer),
    binding: { operation: 'op_key_check', 'terms-hash': 'terms' },
  });
  assertSameKeys(scripted, realApproval, 'scripted /challenge and challenges.issue');

  // Real HTTP JSON answer from a live challenge route on the same server.
  const link = await tool(h, buyer, 'start_wallet_link');
  const { post } = await linkSession(h.origin, link);
  const extra = createEphemeralWallet();
  const httpChallenge = await post('/portal/api/link/challenge', { address: extra.address });
  assert.equal(httpChallenge.status, 200, JSON.stringify(httpChallenge.body));
  assertSameKeys(scripted, httpChallenge.body, 'scripted /challenge and the live wallet-link challenge');
});

test('seeded awaiting_approval purchase with protocol null answers /view and get_purchase_status on switchOnHarness', async (t) => {
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const buyer = await linkedUser(h);
  const seller = createEphemeralWallet();
  const { id, token } = seedHandoffPurchase(h, {
    accountId: accountOf(h, buyer),
    wallet: buyer.wallet.address,
    key: 'seeded-passive',
    status: 'awaiting_approval',
    protocol: null,
    terms: seededPurchaseTerms(h, { seller, listingId: 'seeded-passive', price: '3', amountOs: '3000000000' }),
  });
  const profile = await postJson(h, '/portal/api/embedded-wallet/profile', {});
  assert.equal(profile.status, 200);
  assert.equal(profile.body.writes, 'off');
  const viewRes = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.body.status, 'awaiting_approval');
  assert.equal(viewRes.body.terms.listing.listingId, 'seeded-passive');
  const status = await tool(h, buyer, 'get_purchase_status', { operationId: id });
  assert.equal(status.status, 'awaiting_approval');
});
