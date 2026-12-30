// Real Chromium, simulated launcher: a buyer who loses the embedded wallet
// continues in a fresh profile while the earlier identity action remains
// unchanged and labelled with its last observed status.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startOfflineTester } from '../../bin/dacs-chatgpt-offline-test.mjs';
import { Profile } from '../helpers/overnight-ui-browser.mjs';
import { dashboardClient } from '../helpers/overnight-ui-actors.mjs';

const CHROME = process.env.DACS_TEST_CHROME;
let h;
let browserServer;
let browser;
let downloads = null;
let a = null; // first browser profile (its wallet is "lost" afterwards)
let b = null; // second browser profile (new wallet)

before(async () => {
  assert.ok(CHROME && existsSync(CHROME), `real Chromium required: DACS_TEST_CHROME=${CHROME ?? '(unset)'}`);
  h = await startOfflineTester({ dashboard: true, logLevel: 'silent' });
  const parent = process.env.DACS_TEST_DOWNLOAD_PARENT || tmpdir();
  mkdirSync(parent, { recursive: true });
  downloads = mkdtempSync(join(parent, 'overnight-ui-start-over-'));
  browserServer = await chromium.launchServer({ executablePath: CHROME, headless: true, downloadsPath: downloads });
  browser = await chromium.connect(browserServer.wsEndpoint());
  a = new Profile(await browser.newContext(), h, 'first');
  b = new Profile(await browser.newContext(), h, 'second');
});

after(async () => {
  await a?.context.close().catch(() => {});
  await b?.context.close().catch(() => {});
  await browser?.close().catch(() => {});
  await browserServer?.close().catch(() => browserServer.kill());
  await h?.stop();
  if (downloads) rmSync(downloads, { recursive: true, force: true });
});

test('accepting control: same profile, no reset, the buyer signs in with the wallet guidance shown and leaves an identity action open', { timeout: 120_000 }, async () => {
  await a.open();
  await a.createWallet();
  assert.ok(await a.dash.locator('#buyer-wallet-hint').isVisible(), 'wallet guidance shown at sign-in');
  await a.signIn();
  assert.equal(await a.dash.getByRole('button', { name: 'Start over as a new buyer' }).isVisible(), true);
  await a.click('Add test GitHub identity');
  await a.waitText('add-status', /^(prepared|awaiting_wallet)/);
});

test('lost wallet, buyer: a new profile sees the sign-in held by the old wallet, with guidance and a keyboard-reachable Start over', { timeout: 60_000 }, async () => {
  await b.open();
  await b.waitText('sign-in-status', new RegExp(`^Signed in\\. Linked wallet: ${a.address}$`));
  assert.equal(await b.dash.getByRole('button', { name: 'Sign in', exact: true }).isDisabled(), true);
  assert.match(await b.textOf('buyer-wallet-hint'), /stored in this browser profile.*Start over as a new buyer/s);
  await b.dash.evaluate(() => document.getElementById('sign-in').focus());
  await b.tabTo((x) => x.action === 'buyer-start-over');
  await b.dash.keyboard.press('Enter');
  await b.waitText('sign-in-status', /^Not signed in\.$/);
  await b.dash.waitForFunction(() => document.activeElement?.dataset?.action === 'sign-in', null, { timeout: 5000 });
});

test('the earlier buyer sign-in and its open identity action stay shown truthfully, bound to the old wallet, and are not changed', { timeout: 30_000 }, async () => {
  const list = await b.textOf('buyer-earlier-list');
  assert.ok(list.includes(a.address.slice(0, 10)), 'the old wallet is named');
  assert.match(list, /identity github add (prepared|awaiting_wallet)/, 'the open identity action is listed');
  assert.match(list, /Last observed status, not refreshed; only that wallet can approve anything still pending\./);
  const state = await dashboardClient(h).state();
  assert.equal(state.identity.add, null, 'the new session starts with no identity action');
  assert.equal(state.earlier.buyer[0].wallet, a.address);
  assert.match(state.earlier.buyer[0].identities[0].status, /^(prepared|awaiting_wallet)$/, 'not cancelled or rewritten');
});

test('lost wallet, buyer: a new built-in wallet signs in', { timeout: 120_000 }, async () => {
  await b.createWallet();
  assert.notEqual(b.address, a.address);
  await b.signIn();
});
