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

const options = { skip: chromeSkipReason() || false };
const APPROVE = 'Approve exact terms', SEND = 'Send payment from wallet';
const RECORD = 'dacs:approved:example', NOTE = 'dacs:payment:example';
const OTHER = '0x' + '72'.repeat(32), HASH = 'ab'.repeat(32);
const NEVER_ASKED = /Nothing was paid, and your wallet was not asked\. Cancel this purchase in ChatGPT\. Once ChatGPT says it is cancelled, you can prepare it again\./;
const MAY_HAVE_ASKED = /Your wallet was not asked this time\. .*Do not buy it again\. .*verify_deal/;
const NO_RECORD = /This browser has no record of the terms you approved, so the payment cannot be checked\./;
const steps = (requests) => requests.map(({ url }) => new URL(url).pathname.split('/').at(-1));
const stored = (page, key) => page.evaluate((name) => localStorage.getItem(name), key);
const store = (page, key, value) => page.evaluate(([name, text]) => localStorage.setItem(name, text), [key, value]);
const sends = (page) => page.evaluate(() => window.calls.filter((method) => method === 'sendTransaction').length);
const answered = (page, count = 1) => page.waitForFunction((n) => window.results.filter((r) => r.error?.code === 'held_for_review').length === n, count);
/** Returns the page's last refusal once it is shown. */
async function refusal(page) {
  const line = page.locator('#log .bad').last();
  await line.waitFor();
  return line.innerText();
}
/** Changes the payment in the answers to an approval and to a handoff. */
const changePayment = (change) => (step, value) => {
  if (value.payload) change(value.payload.content, value);
  return value;
};
const anotherAmount = changePayment((content) => { content.amount = content.data[1].args[1] = '2500000001'; });

test('the page asks the wallet for nothing when a payment field differs from the approval', options, async (t) => {
  const browser = await testBrowser(t);
  for (const [action, status] of [[APPROVE, 'awaiting_approval'], [SEND, 'approved']]) {
    for (const [name, field, change] of [
      ['another recipient', 'recipient', (content) => { content.to = content.data[1].args[0] = OTHER; }],
      ['another amount', 'amount', (content) => { content.amount = content.data[1].args[1] = '2500000001'; }],
      ['another currency', 'currency', (content) => { content.data[1].nativeOperation = 'TEST'; }],
      ['another payer', 'payer', (content) => { content.from = OTHER; }],
      ['terms for another network', 'network', (_content, value) => { value.terms.domain.chainIdentity = 'c'.repeat(64); }],
    ]) {
      await t.test(`${action}: ${name}`, async (t) => {
        const { page, click, requests } = await openPortal(t, browser, { status, respond: changePayment(change) });
        await click(action);
        const text = await refusal(page);
        assert.ok(text.includes(`The payment does not match the purchase you approved (${field}).`), text);
        assert.match(text, NEVER_ASKED);
        assert.equal(await sends(page), 0);
        assert.ok(!steps(requests).includes('report'));
        assert.equal(await stored(page, NOTE), null);
      });
    }
    await t.test(`${action}: the matching payment reaches the wallet once`, async (t) => {
      const { page, click } = await openPortal(t, browser, { status });
      await click(action);
      await answered(page);
      assert.equal(await sends(page), 1);
    });
  }
});

test('the page asks for no signature when the text differs from the displayed terms', options, async (t) => {
  const browser = await testBrowser(t);
  for (const [name, field, change] of [
    ['another amount', 'amount', (text) => text.replace('amount: 2.5 DEM', 'amount: 25 DEM')],
    ['another recipient', 'recipient', (text) => text.replace(/^payee: .*$/m, `payee: ${OTHER}`)],
    ['no network', 'network', (text) => text.replace(/^network: .*\n/m, '')],
  ]) {
    await t.test(name, async (t) => {
      const { page, click, requests, log } = await openPortal(t, browser, { status: 'awaiting_approval',
        respond: (step, value) => (step === 'challenge' ? { ...value, message: change(value.message) } : value) });
      await click(APPROVE);
      const text = await refusal(page);
      assert.ok(text.includes(`The text to sign does not match the terms shown (${field}).`), text);
      assert.match(text, NEVER_ASKED);
      assert.deepEqual(await log(), { calls: [], events: [], results: [] });
      assert.ok(!steps(requests).includes('approve'));
      assert.equal(await stored(page, RECORD), null);
    });
  }
});

test('after a reload the page still compares with the approval, and without a record it requests no payment', options, async (t) => {
  const browser = await testBrowser(t);
  for (const [name, change] of [['the matching payment', null], ['another amount', anotherAmount]]) {
    await t.test(`approved before the reload: ${name}`, async (t) => {
      let approved = false;
      const { page, scope, password, click } = await openPortal(t, browser, { status: 'awaiting_approval', respond(step, value) {
        if (step === 'approve') approved = true;
        const answer = { ...value, ...(value.status && approved && { status: 'approved' }) };
        // The approval is recorded, and the payment is asked for after the reload.
        if (step === 'approve') delete answer.payload;
        return change && step === 'handoff' ? change(step, answer) : answer;
      } });
      await click(APPROVE);
      await page.getByRole('button', { name: SEND }).waitFor();
      const record = await stored(page, RECORD);
      assert.ok(record);
      await page.reload();
      await page.locator('#use-embedded').click();
      await uiUnlock(scope, password);
      await page.locator('#connect').click();
      await page.waitForFunction(() => window.calls.includes('connect'));
      assert.equal(await stored(page, RECORD), record);
      await click(SEND);
      if (change) assert.ok((await refusal(page)).includes('(amount)'));
      else await answered(page);
      assert.equal(await sends(page), change ? 0 : 1);
    });
  }
  for (const [name, change] of [
    ['no record', (page) => page.evaluate((key) => localStorage.removeItem(key), RECORD)],
    ['a damaged record', (page) => store(page, RECORD, '{"operation":')],
    ['the record of another purchase', async (page) => store(page, RECORD, (await stored(page, RECORD)).replace('"operation":"example"', '"operation":"other"'))],
  ]) {
    await t.test(name, async (t) => {
      const { page, click, requests } = await openPortal(t, browser);
      await change(page);
      await click(SEND);
      const text = await refusal(page);
      assert.match(text, NO_RECORD);
      assert.match(text, NEVER_ASKED);
      assert.match(text, /Or open the purchase in the browser where you approved it\./);
      assert.ok(!steps(requests).includes('handoff'));
      assert.equal(await sends(page), 0);
    });
  }
});

test('a second attempt is compared again', options, async (t) => {
  let handoffs = 0;
  const { page, click } = await openPortal(t, await testBrowser(t), { respond(step, value) {
    if (step === 'handoff') handoffs += 1;
    if (handoffs) value.status = 'payment_handoff';
    return handoffs > 1 ? anotherAmount(step, value) : value;
  } });
  // The wallet declines the first payment, which matches.
  await click(SEND);
  await answered(page);
  await click(SEND);
  await page.locator('#log .bad').filter({ hasText: '(amount)' }).waitFor();
  assert.equal(handoffs, 2);
  assert.equal(await sends(page), 1);
});

test('after an earlier payment request a refusal points to the check of the payment and never to a new purchase', options, async (t) => {
  const browser = await testBrowser(t);
  for (const [sign, later, noted] of [
    ['another tab moved the purchase to the handoff', (view) => ({ ...view, status: 'payment_handoff' })],
    ['a payment note', (view) => view, true],
    ['a reported transaction', (view) => ({ ...view, evidence: { reportedTxHash: HASH } })],
    ['a purchase state that cannot be read', () => null],
    ['no sign of an earlier request', (view) => view],
  ]) {
    for (const reason of ['a different payment', 'no record']) {
      await t.test(`${sign}, ${reason}`, async (t) => {
        // Each sign appears after the page is drawn and before the click, as another tab would cause it.
        let drawn = false;
        const { page, click } = await openPortal(t, browser, { approval: reason !== 'no record',
          respond: (step, value) => (drawn && step === 'view' ? later(value) : anotherAmount(step, value)) });
        drawn = true;
        if (noted) await store(page, NOTE, JSON.stringify({ nonce: 1, txHash: null }));
        await click(SEND);
        const text = await refusal(page);
        assert.ok(text.includes(reason === 'no record' ? 'This browser has no record' : '(amount)'), text);
        if (sign === 'no sign of an earlier request') assert.match(text, NEVER_ASKED);
        else {
          assert.match(text, MAY_HAVE_ASKED);
          assert.doesNotMatch(text, /prepare|Nothing was paid/);
        }
        assert.equal(await sends(page), 0);
      });
    }
  }
  await t.test('the answer to this approval is not an earlier request', async (t) => {
    const { page, click } = await openPortal(t, browser, { status: 'awaiting_approval',
      respond: (step, value) => anotherAmount(step, step === 'approve' ? { ...value, status: 'payment_handoff' } : value) });
    await click(APPROVE);
    assert.match(await refusal(page), NEVER_ASKED);
    assert.equal(await sends(page), 0);
  });
});

test('the saved terms hold nothing else and are removed when the purchase ends', options, async (t) => {
  const browser = await testBrowser(t);
  await t.test('no token, capability or signature is saved', async (t) => {
    const token = 'purchase-page-link', capability = 'wallet-relay-access';
    const { page, click, requests } = await openPortal(t, browser, { status: 'awaiting_approval', token,
      respond: (_step, value) => (value.relayAccess ? { ...value, relayAccess: { capability } } : value) });
    await click(APPROVE);
    await answered(page);
    const approval = JSON.parse(requests.find(({ url }) => url.endsWith('/approve')).body);
    assert.ok(approval.signature && approval.token === token);
    const record = await stored(page, RECORD);
    for (const secret of [token, capability, approval.signature]) assert.ok(!record.includes(secret));
  });
  await t.test('each final status removes the record, and a payment still being checked keeps it', async (t) => {
    let status = 'approved';
    const { page } = await openPortal(t, browser, { respond: (step, value) => (step === 'view' ? { ...value, status } : value) });
    const record = await stored(page, RECORD);
    assert.ok(record);
    for (const [next, kept] of [...['settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected'].map((ended) => [ended, null]),
      ['broadcast_reported', record], ['payment_uncertain', record]]) {
      status = next;
      await store(page, RECORD, record);
      await page.evaluate(() => window.purchaseFlow('example'));
      assert.equal(await stored(page, RECORD), kept, next);
    }
  });
  await t.test('a second approval of the same terms goes on', async (t) => {
    const { page, click } = await openPortal(t, browser, { status: 'awaiting_approval', approval: true });
    const record = await stored(page, RECORD);
    await click(APPROVE);
    await answered(page);
    assert.equal(await sends(page), 1);
    assert.equal(await stored(page, RECORD), record);
  });
  await t.test('a second approval of other terms stops before the signature and keeps the first record', async (t) => {
    const { page, click, log } = await openPortal(t, browser, { status: 'awaiting_approval', approval: true });
    const earlier = (await stored(page, RECORD)).replace('"termsHash":"terms"', '"termsHash":"earlier"');
    await store(page, RECORD, earlier);
    await click(APPROVE);
    const text = await refusal(page);
    assert.ok(text.includes('The text to sign does not match the terms shown (earlier approval).'), text);
    assert.match(text, NEVER_ASKED);
    assert.deepEqual((await log()).calls, []);
    assert.equal(await stored(page, RECORD), earlier);
  });
});
