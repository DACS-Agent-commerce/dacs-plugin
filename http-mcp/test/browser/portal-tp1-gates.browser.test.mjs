import test from 'node:test';
import assert from 'node:assert/strict';
import { CHECK_STATUS } from '../helpers/approved-record.mjs';
import { chromeSkipReason } from '../helpers/embedded-wallet-fixtures.mjs';
import { openPortal, testBrowser } from '../helpers/portal-tp1.mjs';

test('the page requires native payment support and a matching testnet domain before asking the wallet', { skip: chromeSkipReason() || false }, async (t) => {
  const browser = await testBrowser(t);
  const action = 'Send payment from wallet';
  for (const source of [undefined, 'devnet-agreement-transport/v1']) {
    await t.test(source ? 'a matching domain takes precedence over an agreement source' : 'a matching domain reaches the wallet, which asks the relay', async (t) => {
      const { page, click, paymentStopped } = await openPortal(t, browser, { source });
      await click(action);
      await paymentStopped({ access: 'handed' });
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

test('a wallet on another network than the approval is not asked, and the text fits the state', { skip: chromeSkipReason() || false }, async (t) => {
  const browser = await testBrowser(t);
  const send = 'Send payment from wallet', approve = 'Approve exact terms';
  const otherNetwork = { network: 'other' }, otherChain = { chainIdentity: 'c'.repeat(64) };
  for (const [name, { action = send, status, step, change, noted = false }] of Object.entries({
    'another network while the handoff is answered': { step: 'handoff', change: otherNetwork },
    'another chain while the handoff is answered': { step: 'handoff', change: otherChain },
    'another network while the approval is answered': { action: approve, status: 'awaiting_approval', step: 'approve', change: otherNetwork },
    'another network while the handoff is answered, after an earlier request': { step: 'handoff', change: otherNetwork, noted: true },
    'another network before the click': { change: otherNetwork },
  })) {
    await t.test(name, async (t) => {
      const { page, click, requests } = await openPortal(t, browser, { status, changeOnAnswer: step && { step, change } });
      if (noted) await page.evaluate(() => localStorage.setItem('dacs:payment:example', JSON.stringify({ nonce: 1, txHash: null })));
      if (!step) await page.evaluate((value) => { window.profileChange = value; }, change);
      await click(action);
      const line = page.locator('#log .bad').last();
      await line.waitFor();
      const text = await line.innerText();
      assert.ok(text.endsWith(noted
        ? ' A payment for this purchase may already have been sent, or another tab is asking a wallet for it. This browser cannot tell yet whether the payment was sent. The purchase stays held. Check the purchase status in ChatGPT. Do not buy it again.'
        : ` The connected wallet cannot be matched to the network of the purchase you approved. ${CHECK_STATUS}`), text);
      assert.doesNotMatch(text, /Nothing/);
      assert.deepEqual(await page.evaluate(() => window.calls), action === approve ? ['sign'] : []);
      assert.equal(requests.some(({ url }) => url.endsWith('/handoff')), step === 'handoff' && !noted);
    });
  }
});
