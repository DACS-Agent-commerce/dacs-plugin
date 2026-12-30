// Real Chromium, simulated source launcher: sign-in, search input, identity,
// restart and evidence checks. Seller publication belongs to the v1 tests and seller kit.
// A missing browser is a failed host precondition, never a passing check.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright-core';
import { startOfflineTester } from '../../bin/dacs-chatgpt-offline-test.mjs';
import { Profile } from '../helpers/overnight-ui-browser.mjs';

const CHROME = process.env.DACS_TEST_CHROME;
let h;
let browserServer;
let browser;
let downloads = null;
const logs = [];
// Shared run state; tests run in order and later ones check what they need.
const run = { buyer: null, twitterRemoved: false };

before(async () => {
  assert.ok(CHROME && existsSync(CHROME), `real Chromium required: DACS_TEST_CHROME=${CHROME ?? '(unset)'}`);
  h = await startOfflineTester({ dashboard: true, logLevel: 'info', logSink: (line) => logs.push(line) });
  const parent = process.env.DACS_TEST_DOWNLOAD_PARENT || tmpdir();
  mkdirSync(parent, { recursive: true });
  downloads = mkdtempSync(join(parent, 'overnight-ui-'));
  browserServer = await chromium.launchServer({ executablePath: CHROME, headless: true, downloadsPath: downloads });
  browser = await chromium.connect(browserServer.wsEndpoint());
  run.buyer = new Profile(await browser.newContext({ acceptDownloads: true }), h, 'buyer');
});

after(async () => {
  await run.buyer?.context.close().catch(() => {});
  await browser?.close().catch(() => {});
  await browserServer?.close().catch(() => browserServer.kill());
  await h?.stop();
  if (downloads) {
    process.stdout.write(`# download dir entries: ${readdirSync(downloads).length}\n`);
    rmSync(downloads, { recursive: true, force: true });
  }
});

// One reported unit: named checks run in order; the first failing check
// fails the test (no BLOCKED or skip outcome exists).
async function unit(fn) {
  const done = [];
  const step = async (name, body) => {
    try {
      const detail = await body();
      done.push(name);
      process.stdout.write(`ok   ${name}${detail ? ` (${detail})` : ''}\n`);
    } catch (error) {
      process.stdout.write(`FAIL ${name} (${String(error?.message ?? error).split('\n')[0].slice(0, 400)})\n`);
      throw new Error(`${name}: ${String(error?.message ?? error).split('\n')[0].slice(0, 400)}`);
    }
  };
  await fn(step);
  assert.ok(done.length > 0, 'no checks ran');
}

// Optional full-page dashboard screenshot (DACS_TEST_SCREENSHOT_DIR); the
// page must not show the wallet password or recovery phrase.
async function screenshot(profile, name) {
  const dir = process.env.DACS_TEST_SCREENSHOT_DIR;
  if (!dir) return;
  const visible = await profile.dash.locator('body').innerText();
  if (profile.secrets().some((x) => visible.includes(x)) || /access_token|refresh_token|Bearer /.test(visible)) throw new Error('page shows a secret');
  await profile.dash.screenshot({ path: join(dir, name), fullPage: true });
}

async function saveDownload(download) {
  const failure = await download.failure();
  if (failure) throw new Error(`download failed: ${failure}`);
  const dir = mkdtempSync(join(downloads, 'dl-'));
  try {
    const file = join(dir, download.suggestedFilename());
    await download.saveAs(file);
    return readFileSync(file, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('C1/C6 buyer: built-in wallet and sign-in; an empty search is explained and focus returns to the search box', { timeout: 120_000 }, async () => {
  const { buyer: b } = run;
  const payee = h.listing.sellerAddress;
  await unit(async (step) => {
    await step('[C1] buyer: built-in wallet and normal OAuth sign-in', async () => {
      await b.open();
      await b.createWallet();
      if (b.address === payee) throw new Error('buyer wallet equals fixture seller wallet');
      await b.signIn();
    });
    await step('[C6] buyer search: empty text is explained and focus returns to the search box', async () => {
      await b.dash.locator('#search-query').fill('   ');
      await b.dash.locator('#search-query').press('Enter');
      await b.waitText('listing-error', /Type part of a service title/);
      if ((await b.activeId()) !== 'search-query') throw new Error(`focus is on #${await b.activeId()}`);
    });
  });
});

test('C2 buyer: Twitter identity add then remove with the built-in wallet', { timeout: 120_000 }, async () => {
  const { buyer: b } = run;
  assert.ok(b.address, 'no signed-in buyer');
  const twitter = `tw_${randomBytes(3).toString('hex')}`;
  await unit(async (step) => {
    await step('[C2] Add test Twitter identity -> portal -> proof publisher (twitter) -> wallet approval -> readback shows the handle', async () => {
      await b.identityAdd('twitter', twitter);
      await b.click('Refresh identities');
      await b.waitText('o-twitter', new RegExp(`^${twitter}$`));
      await b.waitText('tw-add-status', /^association_observed/);
    });
    await step('[C2] Remove test Twitter identity -> wallet approval -> readback shows none', async () => {
      await b.identityRemove('twitter', twitter);
      await b.click('Refresh identities');
      await b.waitText('o-twitter', /^none observed$/);
      await b.waitText('tw-remove-status', /^removal_observed/);
      run.twitterRemoved = true;
    });
  });
});

test('C7 evidence download by keyboard reflects the identity workflow and carries no secrets', { timeout: 60_000 }, async () => {
  const { buyer: b } = run;
  assert.ok(run.twitterRemoved, 'earlier workflow steps did not complete');
  await unit(async (step) => {
    await step('[C7] nonempty JSON of the actual workflow, simulation notice, no secrets or capabilities', async () => {
      await b.dash.locator('#evidence-button').focus();
      const [download] = await Promise.all([b.dash.waitForEvent('download', { timeout: 10000 }), b.dash.keyboard.press('Enter')]);
      const body = await saveDownload(download);
      if (!body || body.length < 500) throw new Error(`evidence file is ${body.length} bytes`);
      const e = JSON.parse(body);
      if (download.suggestedFilename() !== 'dacs-offline-tester-evidence.json') throw new Error(download.suggestedFilename());
      if (e.kind !== 'dacs-offline-tester-evidence' || e.simulation.evidence !== 'simulated-fixture' || e.simulation.funded !== false || e.simulation.demosTestnet !== false) throw new Error('simulation notice');
      assert.equal(e.baselineFixture.seller, h.listing.seller);
      assert.equal(e.buyer.signIn, 'signed_in');
      assert.equal(e.buyer.wallet, b.address);
      assert.equal(e.identity.twitterAdd?.status, 'association_observed');
      assert.equal(e.identity.twitterRemove?.status, 'removal_observed');
      assert.deepEqual(e.identity.readback.twitterHandles, []);
      assert.deepEqual(e.unfinished, [], 'closed identity actions are not unfinished');
      if (!e.activity.some((a) => a.action === 'identity-add' && a.ok)) throw new Error('activity');
      const found = b.secrets().filter((x) => body.includes(x));
      if (found.length) throw new Error(`evidence carries ${found.length} wallet secret(s)`);
      assert.doesNotMatch(body, /#t=|access_token|refresh_token|Bearer|code_verifier|tester-(buy|sell|add|rm)-|idempotency|password|mnemonic/i);
      await b.waitText('evidence-status', /Evidence file created/);
      await screenshot(b, 'overnight-ui-buyer.png');
    });
  });
});

test('C1 cross-cutting: loopback-only requests, no console errors, no wallet secrets in requests, console or logs', () => {
  const { buyer: b } = run;
  const pages = [...b.records];
  assert.ok(pages.length > 0, 'no pages were recorded');
  const allowed = [h.origin, h.fixtures.proofs];
  const off = pages.flatMap((p) => p.requests).filter((r) => !r.url.startsWith('blob:') && !allowed.some((o) => r.url.startsWith(`${o}/`)));
  assert.deepEqual(off.slice(0, 3).map((r) => r.url.slice(0, 80)), [], 'every browser request went to the launched loopback origins');
  const errors = pages.flatMap((p) => p.consoleErrors);
  assert.deepEqual(errors.slice(0, 3), [], 'no browser console errors (unfiltered)');
  const secrets = b.secrets();
  assert.ok(secrets.length === 2, 'the buyer wallet was created');
  const scan = [...pages.flatMap((p) => p.requests.map((r) => `${r.url} ${r.body}`)), ...pages.flatMap((p) => p.consoleAll), ...logs];
  assert.equal(scan.filter((x) => secrets.some((y) => x.includes(y))).length, 0, 'passwords and recovery phrases absent from requests, console and operator logs');
  const dashCalls = pages.flatMap((p) => p.requests).filter((r) => r.url.startsWith(`${h.origin}/tester/api/`));
  assert.ok(dashCalls.length > 0 && !dashCalls.some((r) => secrets.some((y) => r.body.includes(y) || r.url.includes(y))), 'dashboard API requests never carry a password or recovery phrase');
});

test('C5 launcher restart on the same port: the open dashboard shows the restart notice and no stale sign-in or identity action', { timeout: 60_000 }, async () => {
  const { buyer: b } = run;
  assert.ok(b.dash, 'no buyer dashboard page');
  const port = Number(new URL(h.origin).port);
  await h.stop();
  h = await startOfflineTester({ dashboard: true, port, logLevel: 'silent' });
  await b.dash.reload();
  await b.dash.locator('#restart-notice').waitFor({ state: 'visible', timeout: 10000 });
  await b.waitText('sign-in-status', /^Not signed in\.$/);
  assert.ok(await b.dash.locator('#identity-empty').isVisible(), 'an identity readback from the old run is still shown');
  assert.equal(await b.dash.locator('#tw-add-body').isVisible(), false, 'an identity action from the old run is still shown');
});
