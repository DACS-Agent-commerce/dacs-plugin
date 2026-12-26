// Two buyers side by side in what belongs to an account and not to a purchase: wallet links, identity actions, and the sign-in
// itself (codes, refresh tokens, interactions and access tokens), before and after a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Client, StreamableHTTPClientTransport, auth } from '@modelcontextprotocol/client';
import { decodeJwt } from 'jose';
import { assertNoEffect, oauthEndpointInventory, post, said, snapshot, tenant, twoTenants, withoutEffect, SCOPE } from './helpers/two-tenants.mjs';
import { startHarness } from './helpers/harness.mjs';
import { CookieJar, TestOAuthProvider, completeAuthorizationInBrowser, publicFetch } from './helpers/oauth.mjs';
import { linkFields, linkOverHttp, linkSession } from './helpers/wallet-link.mjs';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';
import { startTestIssuer } from './fixtures/test-issuer.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { createPortalRouter, linkProofCode, linkToken } from '../src/portal/routes.mjs';

const RATE = { DACS_RATE_LIMIT_PER_MINUTE: '100000' }, LINK = '/portal/api/link', COOKIE = 'dacs-wallet-link';
const LINK_REFUSED = { status: 404, body: { error: 'not_found', message: 'wallet link is invalid or expired' } };
async function app(t, env = {}) {
  const h = await startHarness({ env: { ...RATE, ...env } });
  t.after(() => h.close());
  return h;
}
/** A new link of `buyer`, as its MCP client receives it. */
async function newLink(buyer) {
  const { ok, value } = await buyer.call('start_wallet_link');
  assert.ok(ok, JSON.stringify(value));
  return value;
}
/** A link of `accountId` that ends in `lifetime` ms, made with the app's own secret as start_wallet_link makes it. */
function linkEnding(h, accountId, lifetime) {
  const { linkSecret } = h.app.services, expires = Date.now() + lifetime, nonce = `${Math.random()}`.slice(2, 12).padEnd(22, 'n');
  return { linkUrl: `${h.config.publicOrigin}/portal/link#a=${accountId}&e=${expires}&n=${nonce}&t=${linkToken(linkSecret, accountId, expires, nonce)}`, proofCode: linkProofCode(linkSecret, accountId, expires, nonce) };
}
const setCookie = (answer) => answer.headers.getSetCookie();
/** Posts `link` to one of its three routes as a browser holding `headers`. */
const onLink = (h, route, link, extra = {}, headers = {}) => post(h, `${LINK}/${route}`, { ...linkFields(link.linkUrl), ...extra }, headers);
const LINK_BODIES = [['view', {}], ['challenge', { address: createEphemeralWallet().address }], ['complete', { challengeId: 'chl_unknown', signature: '00'.repeat(64) }]];
/** Asserts that each link route gives the one refusal to `link` with `extra` and `headers`, sets no cookie and changes nothing. */
async function linkRefused(h, link, extra, headers, label) {
  for (const [route, body] of LINK_BODIES) {
    const answer = await withoutEffect(h, undefined, `${label} ${route}`, () => onLink(h, route, link, { ...body, ...extra }, headers));
    assert.deepEqual(said(answer), LINK_REFUSED, `${label} ${route}`);
    assert.deepEqual(setCookie(answer), [], `${label} ${route}`);
  }
}

test('a wallet link opens only with its separate code, and only for its own account', async (t) => {
  const h = await app(t), { a, b } = await twoTenants(h), cookies = (buyer) => ({ cookie: buyer.jar.header(h.origin + LINK) });
  const link = await newLink(a), fields = linkFields(link.linkUrl);

  await t.test('the tool returns the code beside the link and never in it', async () => {
    const client = await a.client();
    const { outputSchema } = (await client.listTools()).tools.find(({ name }) => name === 'start_wallet_link');
    await client.close();
    assert.ok(outputSchema.required.includes('proofCode'));
    assert.equal(fields.accountId, a.accountId);
    assert.ok(!link.linkUrl.includes(link.proofCode));
    assert.ok(!decodeURIComponent(link.linkUrl).includes(link.proofCode));
    assert.ok(!Buffer.from(fields.token, 'base64url').toString('hex').includes(link.proofCode), 'the token in the link does not give the code away');
    const { text, value } = await a.call('start_wallet_link');
    assert.ok(text.includes(value.proofCode));
  });

  await t.test('no request without the code or the cookie, and none of the other buyer', async () => {
    const other = await newLink(b), foreign = (await linkSession(h.origin, other)).jar.header(h.origin + LINK);
    for (const [label, extra, headers] of [
      ['the link alone', {}, {}], ['another link\'s code', { proofCode: other.proofCode }, {}], ['another link\'s cookie', {}, { cookie: foreign }], ['no code at all', { proofCode: '' }, {}],
      ['the other buyer\'s bearer', {}, b.bearer()], ['the other buyer\'s browser', {}, cookies(b)],
      ['the right code with the other buyer\'s bearer', { proofCode: link.proofCode }, b.bearer()], ['the right code in the other buyer\'s browser', { proofCode: link.proofCode }, cookies(b)],
      ['the right code with a bearer that fails', { proofCode: link.proofCode }, { authorization: 'Bearer unknown' }],
      // The buyer's own sign-in alone does not replace the code.
      ['the own bearer without the code', {}, a.bearer()], ['the own browser without the code', {}, cookies(a)],
    ]) await linkRefused(h, link, extra, headers, label);
    for (const [name, value] of [['accountId', b.accountId], ['expires', fields.expires + 1], ['nonce', 'n'.repeat(22)], ['token', 'x'.repeat(43)], ['accountId', undefined], ['nonce', 'short']]) {
      await linkRefused(h, link, { [name]: value, proofCode: link.proofCode }, {}, `a changed ${name}`);
    }
  });

  await t.test('the code opens the view once per answer and sets the link\'s cookie', async () => {
    const seen = await withoutEffect(h, undefined, 'view', () => onLink(h, 'view', link, { proofCode: link.proofCode }));
    assert.deepEqual(said(seen), { status: 200, body: { state: 'valid', accountId: a.accountId, expiresAt: link.expiresAt, accountWallets: `1 linked, first ${a.address.slice(0, 10)}…${a.address.slice(-6)}` } });
    const [line, ...more] = setCookie(seen), [pair, ...attributes] = line.split('; '), [name, value] = pair.split('=');
    assert.deepEqual([more.length, name], [0, COOKIE]);
    const age = attributes.find((attribute) => attribute.startsWith('Max-Age='));
    assert.deepEqual(attributes.filter((attribute) => attribute !== age).sort(), ['HttpOnly', 'Path=/portal/api/link', 'SameSite=Strict']);
    assert.ok(Number(age.slice(8)) <= (fields.expires - Date.now()) / 1000 + 1 && Number(age.slice(8)) > 0, age);
    assert.match(value, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!value.includes(a.accountId) && value !== fields.token && !Buffer.from(value, 'base64url').toString('hex').includes(link.proofCode));

    const kept = { cookie: `${COOKIE}=${value}` }, again = await onLink(h, 'view', link, {}, kept);
    assert.deepEqual([said(again), setCookie(again)], [said(seen), []], 'the cookie shows the same view and stays as it is');
    // The code is for the view only.
    for (const [route, body] of LINK_BODIES.slice(1)) assert.deepEqual(said(await onLink(h, route, link, { ...body, proofCode: link.proofCode })), LINK_REFUSED, route);
    // A wrong code decides alone, and the cookie does not carry the other buyer's sign-in.
    assert.deepEqual(said(await onLink(h, 'view', link, { proofCode: 'wrong' }, kept)), LINK_REFUSED);
    for (const headers of [{ ...kept, ...b.bearer() }, { cookie: `${kept.cookie}; ${cookies(b).cookie}` }]) await linkRefused(h, link, {}, headers, 'the cookie beside the other buyer\'s sign-in');
    for (const headers of [{ ...kept, ...a.bearer() }, { cookie: `${kept.cookie}; ${cookies(a).cookie}` }]) assert.equal((await onLink(h, 'view', link, {}, headers)).status, 200);
  });

  await t.test('the link is used once, by a signature of the wallet that is linked', async () => {
    const wallet = createEphemeralWallet(), browser = await linkSession(h.origin, link);
    const issued = async (address) => { const { status, body } = await browser.post(`${LINK}/challenge`, { address }); assert.equal(status, 200, JSON.stringify(body)); return body; };
    const complete = (challenge, signer) => browser.post(`${LINK}/complete`, { challengeId: challenge.challengeId, signature: signer.signHex(challenge.message) });
    const first = await issued(wallet.address);
    const bad = await withoutEffect(h, undefined, 'a signature of the other buyer', () => complete(first, b.wallet));
    assert.deepEqual([bad.status, bad.body.error], [400, 'bad_signature']);
    const elsewhere = await issued(b.address), taken = await withoutEffect(h, undefined, 'a wallet of the other buyer', () => complete(elsewhere, b.wallet));
    assert.deepEqual([taken.status, taken.body.error], [409, 'wallet_linked_elsewhere']);
    assert.equal((await complete(first, wallet)).status, 200);
    assert.equal(h.app.services.accounts.walletOwner(wallet.address), a.accountId);
    assert.equal(h.app.services.accounts.walletOwner(b.address), b.accountId);

    const jar = { cookie: browser.jar.header(h.origin + LINK) };
    for (const [label, extra, headers] of [['the code', { proofCode: link.proofCode }, {}], ['the cookie', {}, jar]]) {
      const used = await onLink(h, 'view', link, extra, headers);
      assert.deepEqual([said(used), setCookie(used)], [{ status: 200, body: { state: 'used' } }, []], label);
      for (const [route, body] of LINK_BODIES.slice(1)) {
        assert.deepEqual(said(await withoutEffect(h, undefined, `used ${route}`, () => onLink(h, route, link, { ...body, ...extra }, headers))), LINK_REFUSED, `${label} ${route}`);
      }
    }
  });

  await t.test('an expired link tells its state to the code and nothing to the cookie', async () => {
    const over = linkEnding(h, a.accountId, -1000), view = await onLink(h, 'view', over, { proofCode: over.proofCode });
    assert.deepEqual([said(view), setCookie(view)], [{ status: 200, body: { state: 'expired', expiresAt: new Date(linkFields(over.linkUrl).expires).toISOString() } }, []]);
    for (const [route, body] of LINK_BODIES.slice(1)) assert.deepEqual(said(await onLink(h, route, over, { ...body, proofCode: over.proofCode })), LINK_REFUSED, route);
    const short = linkEnding(h, a.accountId, 1500), browser = await linkSession(h.origin, short), headers = { cookie: `${COOKIE}=${browser.jar.header(h.origin + LINK).split('=')[1]}` };
    await new Promise((resolve) => setTimeout(resolve, linkFields(short.linkUrl).expires - Date.now() + 20));
    await linkRefused(h, short, {}, headers, 'the cookie of an expired link');
  });

  await t.test('a link whose account no longer exists is refused on every route', async () => {
    const gone = await tenant(h), goneLink = await newLink(gone), other = await newLink(a);
    const browser = await linkSession(h.origin, goneLink);
    const cookie = { cookie: browser.jar.header(h.origin + LINK) };
    h.app.db.prepare('DELETE FROM wallets WHERE account_id = ?').run(gone.accountId);
    h.app.db.prepare('DELETE FROM accounts WHERE id = ?').run(gone.accountId);
    await linkRefused(h, goneLink, { proofCode: goneLink.proofCode }, {}, 'deleted account with code');
    await linkRefused(h, goneLink, {}, cookie, 'deleted account with link cookie');
    await linkRefused(h, other, { proofCode: other.proofCode }, gone.bearer(), 'deleted account bearer on another link');
    await linkRefused(h, other, { proofCode: other.proofCode }, cookies(gone), 'deleted account browser on another link');
  });

  await t.test('a code and a cookie from before a restart still open the link', async () => {
    const wallet = createEphemeralWallet(), kept = await newLink(a), browser = await linkSession(h.origin, kept), unopened = await newLink(b);
    await h.restart();
    await linkRefused(h, kept, {}, b.bearer(), 'the other buyer after the restart');
    const challenge = await browser.post(`${LINK}/challenge`, { address: wallet.address });
    assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
    assert.equal((await browser.post(`${LINK}/complete`, { challengeId: challenge.body.challengeId, signature: wallet.signHex(challenge.body.message) })).status, 200);
    assert.equal(h.app.services.accounts.walletOwner(wallet.address), a.accountId);
    const second = createEphemeralWallet();
    assert.equal((await linkOverHttp(h.origin, unopened, second)).status, 200);
    assert.equal(h.app.services.accounts.walletOwner(second.address), b.accountId);
  });
});

test('an account that no longer exists is named by no sign-in and opens no link', async (t) => {
  // One more route, which answers with what the app's own account lookup says.
  const h = await startHarness({ env: RATE, appOptions: { routerFactories: { agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter, portal(options) {
    const router = createPortalRouter(options);
    router.post('/portal/api/test-account', async (req, res) => {
      res.json(await options.requestAccount(req, res).then((account) => ({ account }), ({ code }) => ({ code })));
    });
    return router;
  } } } });
  t.after(() => h.close());
  const { a, b: gone } = await twoTenants(h), { db } = h.app, browser = { cookie: gone.jar.header(h.origin + LINK) };
  const signIns = [['its bearer', gone.bearer()], ['its browser', browser], ['both', { ...gone.bearer(), ...browser }]];
  const named = async (headers) => (await post(h, '/portal/api/test-account', {}, headers)).body;
  const link = await newLink(a), own = await newLink(gone), kept = { cookie: (await linkSession(h.origin, own)).jar.header(h.origin + LINK) };
  for (const [label, headers] of signIns) assert.deepEqual(await named(headers), { account: gone.accountId }, label);
  assert.deepEqual(await named({}), { account: null }, 'no sign-in');
  for (const table of ['wallets WHERE account_id', 'accounts WHERE id']) assert.equal(db.prepare(`DELETE FROM ${table} = ?`).run(gone.accountId).changes, 1);

  await t.test('its sign-in, also beside the link and the code of another account', async () => {
    for (const [label, headers] of signIns) {
      assert.deepEqual(await named(headers), { code: 'not_found' }, label);
      await linkRefused(h, link, { proofCode: link.proofCode }, headers, label);
    }
    assert.equal((await onLink(h, 'view', link, { proofCode: link.proofCode })).status, 200, 'the other account\'s link without that sign-in');
  });

  await t.test('its own link, by the code and by the cookie', async () => {
    await linkRefused(h, own, { proofCode: own.proofCode }, {}, 'the code');
    await linkRefused(h, own, {}, kept, 'the cookie');
  });
});

test('the link cookie is Secure on an HTTPS origin', async (t) => {
  const h = await app(t, { DACS_PUBLIC_ORIGIN: 'https://127.0.0.1:9443', DACS_TRUST_PROXY: '1' }), a = await tenant(h), link = await newLink(a);
  const answer = await publicFetch(h)(`${h.config.publicOrigin}${LINK}/view`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...linkFields(link.linkUrl), proofCode: link.proofCode }) });
  await answer.arrayBuffer();
  assert.deepEqual(answer.headers.getSetCookie().map((line) => line.split('; ').slice(2).sort()), [['HttpOnly', 'Path=/portal/api/link', 'SameSite=Strict', 'Secure']]);
});

/** The served page's own script on this link, in a tab with `jar`: what it sent, what it shows, and its buttons. */
function linkPage(h, link, { wallet, jar = new CookieJar(), storage = tabStorage(), opened = true }) {
  const { accountId, expires, nonce, token } = linkFields(link.linkUrl), sent = [];
  const page = portalHarness(null, null, { auto: false, storage, token: opened ? `${token}&a=${accountId}&e=${expires}&n=${nonce}` : '', async transport(path, options) {
    const url = h.origin + path;
    sent.push({ path, body: options.body });
    const answer = await fetch(url, { ...options, headers: { ...options.headers, cookie: jar.header(url) } });
    jar.store(answer);
    return answer;
  } });
  page.context.fakeProvider.request = async ({ params }) => ({ success: true, data: wallet.signHex(params[0]) });
  vm.runInContext(`address=${JSON.stringify(wallet.address)}`, page.context);
  const flow = page.document.getElementById('flow');
  return { page, sent, jar, storage, get text() { return flow.text; }, start: () => vm.runInContext('linkFlow()', page.context),
    async press(label) { const button = flow.querySelectorAll('button').find(({ text }) => text.includes(label)); assert.ok(button, `${label} in ${flow.text}`); for (const run of button.events.get('click')) await run(); },
    type(code) { flow.querySelector('input').value = code; } };
}

test('the link page asks for the code and links a new wallet in a browser that never signed in', async (t) => {
  const issuer = await startTestIssuer();
  t.after(() => issuer.close());
  for (const [mode, env] of [['the built-in sign-in', {}], ['an external issuer', { DACS_AUTH_MODE: 'external', DACS_OAUTH_ISSUER: issuer.issuer, DACS_OAUTH_COOKIE_KEYS: '' }]]) {
    await t.test(mode, async (t) => {
      const h = await app(t, env), external = env.DACS_AUTH_MODE === 'external', a = external ? await externalBuyer(h, issuer, 'buyer-a') : await tenant(h), other = external ? await externalBuyer(h, issuer, 'buyer-b') : await tenant(h);
      const link = await newLink(a), foreign = await newLink(other), wallet = createEphemeralWallet(), tab = linkPage(h, link, { wallet });
      if (external) {
        // A good bearer that names no account yet is refused like a foreign one, and gets no account by asking.
        const nobody = await externalSignIn(h, issuer, 'nobody-yet');
        await linkRefused(h, link, { proofCode: link.proofCode }, { authorization: `Bearer ${nobody.tokens().access_token}` }, 'a bearer without an account');
      }
      await tab.start();
      assert.match(tab.text, /Enter the link code/);
      assert.deepEqual(tab.sent, [], 'nothing is sent before the code');
      tab.type(foreign.proofCode);
      await tab.press('Continue');
      assert.match(tab.text, /Enter the link code/, 'another link\'s code does not open it');
      tab.type(` ${link.proofCode.toUpperCase()} `);
      await tab.press('Continue');
      assert.ok(tab.text.includes(a.accountId));

      // The tab keeps the link and the browser keeps the cookie; the code is kept nowhere.
      assert.ok(!tab.storage.keys().some((key) => tab.storage.getItem(key).includes(link.proofCode)));
      const reloaded = linkPage(h, link, { wallet, jar: tab.jar, storage: tab.storage, opened: false });
      await reloaded.start();
      assert.ok(reloaded.text.includes(a.accountId), 'a reload shows the link again');
      await reloaded.press('Sign and link');
      assert.match(reloaded.text, /Wallet linked/);
      assert.equal(h.app.services.accounts.walletOwner(wallet.address), a.accountId);
      const all = [...tab.sent, ...reloaded.sent];
      assert.deepEqual(all.map(({ path }) => path), ['view', 'view', 'view', 'challenge', 'complete'].map((route) => `${LINK}/${route}`));
      assert.deepEqual(all.filter(({ body }) => body.includes(link.proofCode)).map(({ path }) => path), [`${LINK}/view`], 'the code is sent once');
      assert.ok(!all.some(({ path }) => path.includes(link.proofCode)));

      const later = linkPage(h, link, { wallet, jar: tab.jar, storage: tab.storage, opened: false });
      await later.start();
      assert.match(later.text, /already used/);
      assert.ok(!later.text.includes(a.accountId));
      const fresh = linkPage(h, link, { wallet, opened: false });
      await fresh.start();
      assert.match(fresh.text, /without a complete link/);
    });
  }
});

test('a purchase page whose wallet calls the relay refuses names the browser to use', async () => {
  const sentence = 'Open this purchase in the browser where you signed in. This browser cannot use your wallet for it.';
  for (const auto of [false, true]) for (const [code, shown] of [['relay_access_denied', sentence], ['locked', 'TEST wallet message']]) {
    const page = portalHarness({ status: 'awaiting_approval' }, async (path, _body, enrich) => ({ ok: true, data: path.endsWith('/challenge') ? { challengeId: 'TEST' } : enrich({ status: 'awaiting_approval' }) }), { auto });
    page.context.fakeProvider.request = async (request) => { page.wallet.push(request); return { success: false, data: null, error: { code, message: 'TEST wallet message' } }; };
    await page.start();
    await page.document.getElementById('flow').querySelectorAll('button').find(({ text }) => text.includes('Approve exact terms')).fire('click');
    const log = page.document.getElementById('log').text;
    assert.ok(log.includes(shown), log);
    assert.equal(log.includes(sentence), code === 'relay_access_denied', log);
    assert.match(page.document.getElementById('flow').text, /TEST-seller/, 'the purchase stays on the page');
    assert.ok(page.wallet.length === 1 && !page.requests.some(({ path }) => path.endsWith('/approve')), 'no approval follows');
    page.destroy();
  }
});

/** The client of a buyer who signed in at `issuer` as `subject` and has not called the app yet. */
async function externalSignIn(h, issuer, subject) {
  issuer.state.subject = subject;
  const provider = new TestOAuthProvider({ scope: SCOPE });
  assert.equal(await auth(provider, { serverUrl: h.mcpUrl, scope: SCOPE }), 'REDIRECT');
  const callback = new URL((await fetch(provider.authorizationUrl, { redirect: 'manual' })).headers.get('location'));
  assert.equal(await auth(provider, { serverUrl: h.mcpUrl, authorizationCode: callback.searchParams.get('code'), iss: callback.searchParams.get('iss'), scope: SCOPE }), 'AUTHORIZED');
  return provider;
}
/** A buyer of an app whose sign-in is `issuer`, as `subject`. */
async function externalBuyer(h, issuer, subject) {
  const provider = await externalSignIn(h, issuer, subject), buyer = { provider };
  buyer.call = async (name, args = {}) => {
    const client = new Client({ name: 'external', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(h.mcpUrl), { authProvider: provider }));
    try { const { isError, structuredContent, content } = await client.callTool({ name, arguments: args }); return { ok: !isError, value: structuredContent ?? content }; } finally { await client.close(); }
  };
  buyer.accountId = (await buyer.call('get_profile')).value.id;
  return buyer;
}

test('an identity action belongs to the buyer that started it', async (t) => {
  const h = await app(t, { DACS_IDENTITY_WRITES: 'simulated-fixture-only' }), { a, b } = await twoTenants(h);
  const begin = (buyer, walletAddress, idempotencyKey = 'identity') => buyer.call('start_identity_action', { idempotencyKey, action: 'add', kind: 'github', walletAddress });

  await t.test('no action for a wallet of the other buyer', async () => {
    const asked = (address) => withoutEffect(h, undefined, 'start_identity_action', () => begin(b, address)), foreign = await asked(a.address);
    assert.deepEqual([foreign.ok, foreign.value.error], [false, 'wallet_not_linked']);
    assert.deepEqual(await asked(createEphemeralWallet().address), foreign, 'a wallet of nobody');
  });

  const mine = await begin(a, a.address), yours = await begin(b, b.address);
  assert.ok(mine.ok && yours.ok, JSON.stringify([mine.value, yours.value]));
  assert.notEqual(mine.value.operationId, yours.value.operationId, 'the same key makes an action for each');
  const tokenOf = ({ value }) => new URLSearchParams(new URL(value.portalUrl).hash.slice(1)).get('t');
  const FIELDS = { view: {}, connected: { address: b.address }, proof: { proofUrl: 'https://gist.github.com/buyer/1' }, request: {}, report: { outcome: { txHash: 'ab'.repeat(32) } }, cancel: {} };
  const ask = async (id, action, token) => said(await post(h, `/portal/api/identity/${id}/${action}`, { token, ...FIELDS[action] }));

  await t.test('no route takes the other buyer\'s token, before and after a restart', async () => {
    for (const restarted of [false, true]) {
      if (restarted) await h.restart();
      for (const action of Object.keys(FIELDS)) {
        const asked = (id, token) => withoutEffect(h, undefined, action, () => ask(id, action, token)), foreign = await asked(mine.value.operationId, tokenOf(yours));
        assert.deepEqual([foreign.status, foreign.body.error], [404, 'not_found'], action);
        assert.deepEqual(await asked('idn_AAAAAAAAAAAAAAAA', tokenOf(yours)), foreign, `${action}: an unknown action`);
        assert.deepEqual(await asked(mine.value.operationId, undefined), foreign, `${action}: no token`);
      }
      const view = await ask(mine.value.operationId, 'view', tokenOf(mine));
      assert.equal(view.status, 200);
      assert.ok(JSON.stringify(view.body).includes(a.address));
    }
  });

  await t.test('each account lists its own action', async () => {
    for (const [buyer, own] of [[a, mine], [b, yours]]) assert.deepEqual((await buyer.call('get_identities')).value.operations.map(({ operationId }) => operationId), [own.value.operationId]);
    // The other buyer's wallet does not become the action's wallet, even with the action's own token.
    assert.notEqual((await ask(mine.value.operationId, 'connected', tokenOf(mine))).status, 200);
    assert.equal((await ask(mine.value.operationId, 'cancel', tokenOf(mine))).status, 200);
  });
});

// The provider's endpoints, and whose object each one takes. A new endpoint needs a row, and a row needs its endpoint.
const OAUTH = {
  authorization_endpoint: ['/oauth/auth', 'the client and the browser\'s own sign-in'],
  end_session_endpoint: ['/oauth/session/end', 'the browser\'s own sign-in'],
  jwks_uri: ['/oauth/jwks', 'public'],
  pushed_authorization_request_endpoint: ['/oauth/request', 'the client that pushed it'],
  registration_endpoint: ['/oauth/reg', 'makes a new client'],
  revocation_endpoint: ['/oauth/token/revocation', 'the client the token was issued to'],
  token_endpoint: ['/oauth/token', 'the client the code or token was issued to'],
};
const form = (h, path, fields) => fetch(h.origin + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', connection: 'close' }, body: new URLSearchParams(fields) });
const clientOf = (buyer) => buyer.provider.clientInformation().client_id;

/** Starts `buyer`'s sign-in again with its own client and browser: `code()` finishes it up to the unredeemed code. */
async function authorization(h, buyer) {
  await auth(Object.assign(buyer.provider, { _tokens: undefined }), { serverUrl: h.mcpUrl, scope: SCOPE });
  const { authorizationUrl } = buyer.provider, verifier = buyer.provider.codeVerifier();
  authorizationUrl.searchParams.set('prompt', 'login consent');
  return { authorizationUrl, verifier, async code() {
    const callback = await completeAuthorizationInBrowser({ authorizationUrl, wallet: buyer.wallet, origin: h.origin, jar: buyer.jar });
    return { grant_type: 'authorization_code', code: callback.searchParams.get('code'), redirect_uri: buyer.provider.redirectUrl, code_verifier: verifier, resource: h.mcpUrl };
  } };
}
/** The other client's try with `fields`, which answers invalid_grant and changes nothing, then the own client's, which succeeds. */
async function ownGrantOnly(h, fields, own, other, label) {
  const before = snapshot(h), refused = await form(h, '/oauth/token', { ...fields, client_id: clientOf(other) }), body = await refused.json();
  assert.deepEqual([refused.status, body.error, Object.keys(body).filter((name) => name.includes('token'))], [400, 'invalid_grant', []], label);
  assertNoEffect(before, snapshot(h), label);
  const answer = await form(h, '/oauth/token', { ...fields, client_id: clientOf(own) }), tokens = await answer.json();
  assert.equal(answer.status, 200, `${label}: ${JSON.stringify(tokens)}`);
  return tokens;
}
const accountOfToken = (h, token) => h.app.services.accounts.getAccount(decodeJwt(token).sub)?.id;
/** Asks A's pending sign-in with B's browser, or with the cookie `foreign` sends, which answers as an unknown one, then opens it in A's own. */
async function ownInteractionOnly(h, uid, a, b, foreign = (path) => b.jar.header(h.origin + path)) {
  const wallet = createEphemeralWallet().address, bodies = { view: {}, challenge: { address: wallet }, complete: { challengeId: 'chl_unknown', signature: '00'.repeat(64) } };
  for (const [action, body] of Object.entries(bodies)) {
    const asked = (id) => withoutEffect(h, undefined, `interaction ${action}`, async () => {
      const path = `/portal/authorize/${id}/api/${action}`, answer = await post(h, path, body, { cookie: foreign(path) });
      return [answer.status, JSON.parse(JSON.stringify(answer.body).replaceAll(id, 'UID'))];
    });
    const refused = await asked(uid);
    assert.ok(refused[0] >= 400, `${action} answered ${refused[0]}`);
    assert.deepEqual(await asked('unknown-interaction-1'), refused, `${action}: an unknown sign-in`);
  }
  const path = `/portal/authorize/${uid}/api/view`, own = await post(h, path, {}, { cookie: a.jar.header(h.origin + path) });
  assert.equal(own.status, 200, JSON.stringify(own.body));
}

test('a sign-in, its code and its tokens work only for the client and the browser they were made for', async (t) => {
  const h = await app(t), { a, b } = await twoTenants(h);

  await t.test('every provider endpoint has a row', async () => {
    const table = Object.fromEntries(Object.entries(OAUTH).map(([name, [path]]) => [name, path]));
    assert.deepEqual(await oauthEndpointInventory(h), table);
    const documents = await Promise.all(['/oauth/.well-known/openid-configuration', '/oauth/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/oauth', '/.well-known/openid-configuration/oauth'].map(async (path) => (await fetch(h.origin + path)).json()));
    for (const document of documents) for (const [name, path] of Object.entries(table)) assert.equal(new URL(document[name]).pathname, path);
    assert.equal((await fetch(`${h.origin}/oauth/me`, { headers: a.bearer() })).status, 404, 'no account details endpoint');
  });

  await t.test('a code and a refresh token', async () => {
    const refresh_token = a.provider.tokens().refresh_token, code = await (await authorization(h, a)).code();
    const first = await ownGrantOnly(h, code, a, b, 'code');
    assert.equal(accountOfToken(h, first.access_token), a.accountId);
    const next = await ownGrantOnly(h, { grant_type: 'refresh_token', refresh_token: first.refresh_token ?? refresh_token, resource: h.mcpUrl }, a, b, 'refresh token');
    assert.equal(accountOfToken(h, next.access_token), a.accountId);
    // The other client cannot end it either.
    const before = snapshot(h);
    await (await form(h, '/oauth/token/revocation', { token: next.refresh_token, token_type_hint: 'refresh_token', client_id: clientOf(b) })).arrayBuffer();
    assertNoEffect(before, snapshot(h), 'revocation by the other client');
    await ownGrantOnly(h, { grant_type: 'refresh_token', refresh_token: next.refresh_token, resource: h.mcpUrl }, a, b, 'refresh token after the other client\'s revocation');
  });

  await t.test('a pushed request', async () => {
    const { authorizationUrl } = await authorization(h, a), fields = Object.fromEntries(authorizationUrl.searchParams);
    const pushed = await (await form(h, '/oauth/request', fields)).json();
    assert.ok(pushed.request_uri, JSON.stringify(pushed));
    const open = async (buyer) => {
      const answer = await fetch(`${h.origin}/oauth/auth?${new URLSearchParams({ client_id: clientOf(buyer), request_uri: pushed.request_uri })}`, { redirect: 'manual' });
      await answer.arrayBuffer();
      return new URL(answer.headers.get('location'), h.origin);
    };
    const foreign = await withoutEffect(h, undefined, 'a pushed request of the other client', () => open(b));
    assert.deepEqual([foreign.pathname, foreign.searchParams.get('error'), foreign.searchParams.has('code')], ['/oauth/callback', 'invalid_request_object', false]);
    assert.match((await open(a)).pathname, /^\/portal\/authorize\//);
  });

  await t.test('a sign-in that waits in a browser', async () => {
    const { authorizationUrl } = await authorization(h, a), uid = await pendingUid(authorizationUrl, a);
    await ownInteractionOnly(h, uid, a, b);
    // The other browser has a waiting sign-in of its own: its cookie opens that one and not this one.
    const own = `/portal/authorize/${await pendingUid((await authorization(h, b)).authorizationUrl, b)}/api/view`, cookie = b.jar.header(h.origin + own);
    assert.equal((await post(h, own, {}, { cookie })).status, 200);
    await ownInteractionOnly(h, uid, a, b, () => cookie);
  });

  await t.test('an access token names its own account in every tool', async () => {
    const [mine, yours] = await Promise.all([tenant(h, { wallet: a.wallet }), tenant(h, { wallet: b.wallet })]);
    for (const [buyer, accountId, wallet] of [[mine, a.accountId, a.address], [yours, b.accountId, b.address]]) {
      assert.equal((await buyer.call('get_profile')).value.id, accountId);
      assert.deepEqual((await buyer.call('get_account_status')).value.wallets.map(({ address }) => address), [wallet]);
    }
  });
});

/** Opens the authorization in `buyer`'s browser as far as the page that asks for its wallet; resolves the sign-in's id. */
async function pendingUid(authorizationUrl, buyer) {
  let url = authorizationUrl;
  for (let hop = 0; hop < 5; hop += 1) {
    const answer = await fetch(url, { redirect: 'manual', headers: { cookie: buyer.jar.header(url) } });
    buyer.jar.store(answer);
    await answer.arrayBuffer();
    const next = answer.headers.get('location');
    if (!next) break;
    url = new URL(next, url);
    const uid = /^\/portal\/authorize\/([^/]+)$/.exec(url.pathname)?.[1];
    if (uid) return uid;
  }
  throw new Error(`no sign-in page at ${url.pathname}`);
}

test('what a buyer kept from before a restart still works for that buyer only', async (t) => {
  const h = await app(t), { a, b } = await twoTenants(h), models = () => h.app.db.prepare('SELECT model, id, payload FROM oidc_models ORDER BY model, id').all();
  const clients = [clientOf(a), clientOf(b)], refresh_token = a.provider.tokens().refresh_token, bearer = { a: a.token(), b: b.token() };
  // The waiting sign-in has a browser of its own: finishing the other one below would end it.
  const waiting = { ...a, jar: new CookieJar() }, uid = await pendingUid((await authorization(h, a)).authorizationUrl, waiting);
  const code = await (await authorization(h, a)).code(), issued = Date.now(), kept = models();
  await h.restart();
  assert.deepEqual(models(), kept, 'the sign-in rows are the same after the restart');
  const tokens = await ownGrantOnly(h, code, a, b, 'the kept code');
  assert.ok(Date.now() - issued < 60_000, `the code lives 60 s; ${Date.now() - issued} ms went by`);
  assert.equal(accountOfToken(h, tokens.access_token), a.accountId);
  assert.equal(accountOfToken(h, (await ownGrantOnly(h, { grant_type: 'refresh_token', refresh_token, resource: h.mcpUrl }, a, b, 'the kept refresh token')).access_token), a.accountId);
  await ownInteractionOnly(h, uid, waiting, b);
  const { redirectTo } = await finishSignIn(h, uid, waiting);
  assert.ok(redirectTo.startsWith(`${h.origin}/oauth/auth/`), redirectTo);
  assert.deepEqual([clientOf(a), clientOf(b)], clients);
  for (const [name, account, wallet] of [['a', a.accountId, a.address], ['b', b.accountId, b.address]]) {
    const answer = await post(h, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_account_status', arguments: {} } }, { authorization: `Bearer ${bearer[name]}`, accept: 'application/json, text/event-stream' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body);
    assert.ok(text.includes(wallet), account);
    assert.ok(!text.includes(name === 'a' ? b.address : a.address));
  }
});

/** Finishes the waiting sign-in `uid` with the buyer's wallet in the buyer's browser. */
async function finishSignIn(h, uid, buyer) {
  const at = (action) => `/portal/authorize/${uid}/api/${action}`, send = async (action, body) => {
    const answer = await post(h, at(action), body, { cookie: buyer.jar.header(h.origin + at(action)) });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const { challengeId, message } = await send('challenge', { address: buyer.address });
  return send('complete', { challengeId, signature: buyer.wallet.signHex(message) });
}
