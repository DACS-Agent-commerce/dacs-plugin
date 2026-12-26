import assert from 'node:assert/strict';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { startHarness } from './harness.mjs';
import { startAgreementChain } from './offline-agreement-fixture.mjs';
import { CookieJar, linkAccount, publicFetch } from './oauth.mjs';
import { seedSellerListing, tool } from './flows.mjs';
import { pageFetch, startLoopbackHttpsProxy } from './loopback-https-proxy.mjs';
import { openWalletLink } from './wallet-link.mjs';
import { externalAttempts, installLoopbackOnlyGuard } from './embedded-wallet-flow-fixtures.mjs';
import {
  assertNoSecrets, createCleanupStack, freshPassword, launchTestChrome, openRecordedPage, UI, uiCreate, uiShownPhrase,
} from './embedded-wallet-fixtures.mjs';

export async function startLink(t) {
  installLoopbackOnlyGuard();
  const chain = await startAgreementChain();
  let h;
  t.after(() => h ? h.close() : chain.close());
  const proxy = await startLoopbackHttpsProxy(() => h.origin);
  t.after(() => proxy.close());
  h = await startHarness({ chain, env: {
    DACS_PUBLIC_ORIGIN: proxy.origin, DACS_TRUST_PROXY: '1', DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback',
  } });
  assert.equal(h.config.sdkPurchases, 'off');
  const user = await linkAccount({ harness: h, wallet: createEphemeralWallet(), fetchImpl: publicFetch(h) });
  const link = await tool(h, user, 'start_wallet_link');
  assert.equal(new URL(link.linkUrl).origin, proxy.origin);
  assert.ok(link.proofCode);
  return { h, chain, user, link, origin: proxy.origin, fetch: pageFetch(proxy, new CookieJar()) };
}

export async function checkLinkedWallet({ h, chain, user }, address) {
  const account = await tool(h, user, 'get_account_status');
  assert.equal(account.wallets.filter((wallet) => wallet.address === address).length, 1);
  assert.equal(h.config.sdkPurchases, 'off');
  const seller = createEphemeralWallet();
  const { listing } = seedSellerListing(h, seller);
  const prepared = await tool(h, user, 'prepare_purchase', {
    listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim, walletAddress: address,
    protocol: 'dacs-sr2-wallet-agreement', idempotencyKey: 'linked-wallet',
  });
  assert.equal(prepared.error, 'sdk_purchases_off');
  assert.deepEqual(chain.wire.record.confirms, []);
  assert.deepEqual(chain.wire.record.broadcastAttempts, []);
  assert.deepEqual(externalAttempts, []);
}

export async function openLinkedWallet(t, { h, origin, link }) {
  const cleanup = createCleanupStack();
  t.after(() => cleanup.run());
  const { browser } = await launchTestChrome(cleanup);
  const rec = await openRecordedPage({ newContext: () => browser.newContext({ ignoreHTTPSErrors: true }) }, cleanup);
  const { page } = rec;
  const assets = new Map();
  page.on('response', (res) => {
    const { pathname } = new URL(res.url());
    if (pathname.startsWith('/portal/assets/')) assets.set(pathname.slice('/portal/assets/'.length), res);
  });
  await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const response = await openWalletLink(page, link);
  assert.match(response.headers()['content-security-policy'], /frame-ancestors 'none'/);
  await page.getByRole('button', { name: 'Use the experimental embedded wallet' }).click();
  const password = freshPassword();
  const address = await uiCreate(page.locator('#embedded-wallet'), password);
  const phrase = await uiShownPhrase(page.locator('#embedded-wallet'));
  await page.getByRole('button', { name: 'Connect wallet' }).click();
  await page.getByText(`Connected: ${address} (experimental embedded wallet)`, { exact: true }).waitFor();
  await page.getByRole('button', { name: /^Sign and link/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('purpose: link-wallet', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: UI.approve }).click();
  await page.getByRole('heading', { name: /^Wallet linked/ }).waitFor();
  t.after(() => {
    assertNoSecrets([...rec.requests, ...rec.consoleAll, page.url()], [phrase, password], 'browser requests, console and URL');
    assertNoSecrets(h.logs, [phrase, password], 'server logs');
    assert.ok(rec.requests.every((r) => new URL(r.url).origin === origin));
    assert.deepEqual(rec.consoleErrors, []);
    assert.deepEqual(externalAttempts, []);
  });
  return { ...rec, address, password, assets };
}
