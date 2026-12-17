import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeSkipReason } from '../helpers/embedded-wallet-fixtures.mjs';
import { openPortal, testBrowser } from '../helpers/portal-tp1.mjs';

test('the page requires native payment support and a matching testnet domain before asking the wallet', { skip: chromeSkipReason() || false }, async (t) => {
  const browser = await testBrowser(t);
  const action = 'Send payment from wallet';
  for (const source of [undefined, 'devnet-agreement-transport/v1']) {
    await t.test(source ? 'a matching domain takes precedence over an agreement source' : 'a matching domain reaches the held payment', async (t) => {
      const { page, click, headers } = await openPortal(t, browser, { source });
      await click(action);
      await page.waitForFunction(() => window.results.some((r) => r.error?.code === 'held_for_review'));
      assert.deepEqual(headers, []);
      assert.deepEqual(await page.evaluate(() => window.calls), ['sendTransaction']);
    });
  }
  for (const [name, domain, change] of [
    ['another network', { network: 'other' }], ['another chain', { chainIdentity: 'c'.repeat(64) }],
    ['another mode', { mode: 'simulated-fixture' }], ['another evidence mode', {}, { evidenceMode: 'simulated-fixture' }],
    ['no native send method', {}, { methods: ['readNativeTransfer'] }],
  ]) {
    await t.test(`${name} stops before the wallet is asked`, async (t) => {
      const { page, click, log, headers } = await openPortal(t, browser, { domain });
      if (change) await page.evaluate((value) => { window.profileChange = value; }, change);
      await click(action);
      await page.locator('#log .bad').waitFor();
      assert.deepEqual(await log(), { calls: [], events: [], results: [] });
      assert.deepEqual(headers, []);
    });
  }
});
