// The two ways a test follows start_wallet_link: over HTTP as the link page's own requests, or in a real page. And the sign-in a page needs before it calls
// the native wallet relay.
import assert from 'node:assert/strict';
import { auth } from '@modelcontextprotocol/client';
import { CookieJar, TestOAuthProvider, completeAuthorizationInBrowser, publicFetch } from './oauth.mjs';

/** The link's own fields, as the page reads them from the fragment. */
export function linkFields(linkUrl) {
  const fragment = new URLSearchParams(new URL(linkUrl).hash.slice(1));
  return { accountId: fragment.get('a'), expires: Number(fragment.get('e')), nonce: fragment.get('n'), token: fragment.get('t') };
}

/**
 * Opens the link with its code and keeps the cookie the answer sets. `body` holds the link's fields, `view` is the answer to the
 * code, and `post(path, extra)` sends the fields with that cookie and returns `{ status, body }`.
 */
export async function linkSession(origin, { linkUrl, proofCode }, { fetchImpl = fetch } = {}) {
  const body = linkFields(linkUrl), jar = new CookieJar();
  async function post(path, extra) {
    const url = origin + path;
    const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', cookie: jar.header(url) }, body: JSON.stringify({ ...body, ...extra }) });
    jar.store(response);
    return { status: response.status, body: await response.json() };
  }
  const opened = await post('/portal/api/link/view', { proofCode });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  return { body, post, jar, view: opened.body };
}

/** Links `wallet` ({ address, signHex }) through the link's own requests and returns the last answer. */
export async function linkOverHttp(origin, link, { address, signHex }, options) {
  const { post } = await linkSession(origin, link, options);
  const challenge = await post('/portal/api/link/challenge', { address });
  assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
  return post('/portal/api/link/complete', { challengeId: challenge.body.challengeId, signature: await signHex(challenge.body.message) });
}

/** Opens the link in `page` and types its code, as the person who asked for the link does. Resolves with the page's response once the code is taken. */
export async function openWalletLink(page, { linkUrl, proofCode }) {
  const response = await page.goto(linkUrl), field = page.getByLabel('Link code');
  await field.fill(proofCode);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await field.waitFor({ state: 'detached' });
  return response;
}

/**
 * Signs `wallet` ({ address, signHex }) in at the app's own authorization server. Returns `{ accountId, jar }`: the wallet's account
 * and the cookies of that sign-in. An unknown wallet gets a new account.
 */
export async function signInWallet(h, wallet) {
  const scope = 'dacs.account.read', provider = new TestOAuthProvider({ scope }), jar = new CookieJar(), fetchImpl = publicFetch(h);
  assert.equal(await auth(provider, { serverUrl: h.config.mcpUrl, scope, fetchFn: fetchImpl }), 'REDIRECT');
  await completeAuthorizationInBrowser({ authorizationUrl: provider.authorizationUrl, wallet, origin: h.config.publicOrigin, jar, fetchImpl });
  return { accountId: h.app.services.accounts.walletOwner(wallet.address), jar };
}

/**
 * Gives a Playwright `context` the sign-in of `wallet` (signInWallet) and returns the wallet's account. Call it after the wallet
 * is linked or seeded, since an unknown wallet gets a new account, and before the first snapshot of the rows.
 */
export async function signInPage(context, h, wallet) {
  const { accountId, jar } = await signInWallet(h, wallet), origin = h.config.publicOrigin;
  const held = new Map([...jar.cookies.values()].map(({ name, value }) => [name, value]));
  await context.addCookies(['_session', '_session.sig'].map((name) => {
    assert.ok(held.get(name), `the sign-in sets ${name}`);
    return { name, value: held.get(name), url: origin, httpOnly: true, secure: origin.startsWith('https:'), sameSite: 'Lax' };
  }));
  return accountId;
}
