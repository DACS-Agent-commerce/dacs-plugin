import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeSkipReason, uiLock, uiUnlock } from '../helpers/embedded-wallet-fixtures.mjs';
import { openPortal, testBrowser } from '../helpers/portal-tp1.mjs';

test('approval and handoff each supply their own capability to the first relay request', { skip: chromeSkipReason() || false }, async (t) => {
  const browser = await testBrowser(t);
  for (const [site, status, action, capability] of [
    ['approve', 'awaiting_approval', 'Approve exact terms', 'approved'],
    ['handoff', 'approved', 'Send payment from wallet', 'handed'],
  ]) {
    for (const removed of [false, true]) {
      await t.test(`${site} ${removed ? 'without forwarding sends no header' : 'forwards its answer'}`, async (t) => {
        const { page, headers, click } = await openPortal(t, browser, { status, removeCall: removed ? site : undefined });
        await click(action);
        await page.waitForFunction(() => window.results.some((r) => r.error?.code === 'held_for_review'));
        assert.deepEqual(headers, []);
        assert.equal(await page.evaluate(() => window.primitives), site === 'approve' ? 1 : 0);
        await page.evaluate(() => window.wallet.request({ method: 'readNativeTransfer', params: [{ hash: 'ab'.repeat(32) }] }));
        assert.deepEqual(headers, [removed ? undefined : capability]);
      });
    }
  }
  await t.test('a locked provider keeps no relay access for its next unlock', async (t) => {
    const { page, scope, password, headers } = await openPortal(t, browser);
    await page.evaluate(() => { window.savedProvider = window.wallet; });
    await uiLock(scope);
    await page.evaluate(() => window.savedProvider.setRelayAccess('while-locked'));
    await uiUnlock(scope, password);
    await page.evaluate(() => window.wallet.request({ method: 'readNativeTransfer', params: [{ hash: 'ab'.repeat(32) }] }));
    assert.deepEqual(headers, [undefined]);
  });
});
