import test from 'node:test';
import assert from 'node:assert/strict';
import { CHECK_STATUS } from '../helpers/approved-record.mjs';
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
        const { page, headers, click, paymentStopped } = await openPortal(t, browser, { status, removeCall: removed ? site : undefined });
        const access = removed ? undefined : capability;
        await click(action);
        await paymentStopped({ access, signatures: site === 'approve' ? 1 : 0 });
        const payments = headers.length;
        await page.evaluate(() => window.wallet.request({ method: 'readNativeTransfer', params: [{ hash: 'ab'.repeat(32) }] }));
        assert.ok(headers.length > payments);
        assert.deepEqual([...new Set(headers)], [access]);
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
const paymentDiffers = (field) => `The payment does not match the purchase you approved (${field}). ${CHECK_STATUS}`;
const textDiffers = (field) => `The text to sign does not match the terms shown (${field}). ${CHECK_STATUS}`;
const NO_RECORD = `This browser has no record of the terms you approved, so the payment cannot be checked. ${CHECK_STATUS} You can also open this purchase in the browser where you approved it.`;
const ALREADY_ASKED = 'A payment for this purchase may already have been sent, or another tab is asking a wallet for it. This browser cannot tell yet whether the payment was sent. The purchase stays held. Check the purchase status in ChatGPT. Do not buy it again.';
const steps = (requests) => requests.map(({ url }) => new URL(url).pathname.split('/').at(-1));
const stored = (page, key) => page.evaluate((name) => localStorage.getItem(name), key);
const store = (page, key, value) => page.evaluate(([name, text]) => localStorage.setItem(name, text), [key, value]);
const sends = (page) => page.evaluate(() => window.calls.filter((method) => method === 'sendTransaction').length);
/** Waits for the page's refusal and checks that it is exactly this text after the time of day. */
async function refused(page, refusal) {
  const line = page.locator('#log .bad').last();
  await line.waitFor();
  const text = await line.innerText();
  assert.ok(text.endsWith(` ${refusal}`), text);
  assert.doesNotMatch(text, /prepare|Nothing was paid|verify_deal/);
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
        await refused(page, paymentDiffers(field));
        assert.equal(await sends(page), 0);
        assert.ok(!steps(requests).includes('report'));
        assert.equal(await stored(page, NOTE), null);
      });
    }
    await t.test(`${action}: the matching payment reaches the wallet once`, async (t) => {
      const { page, click, paymentStopped } = await openPortal(t, browser, { status });
      await click(action);
      await paymentStopped(action === APPROVE ? { access: 'approved', signatures: 1 } : { access: 'handed' });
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
      await refused(page, textDiffers(field));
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
      const { page, scope, password, click, paymentStopped } = await openPortal(t, browser, { status: 'awaiting_approval', respond(step, value) {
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
      if (change) await refused(page, paymentDiffers('amount'));
      else await paymentStopped({ access: 'handed' });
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
      await refused(page, NO_RECORD);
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
  // The buyer declines the first payment, which matches, so the page offers it again. The wallet itself is asked for nothing.
  await page.evaluate(() => {
    const wallet = window.wallet;
    window.declined = [];
    window.useProvider({ ...wallet, request: async (args) => {
      if (args.method !== 'sendTransaction') return wallet.request(args);
      window.declined.push(args.params[0].content.amount);
      return { success: false, error: { code: 'user_rejected', message: 'The buyer declined.' } };
    } }, 'embedded');
  });
  await click(SEND);
  await page.waitForFunction(() => window.declined.length === 1);
  await click(SEND);
  await page.locator('#log .bad').filter({ hasText: '(amount)' }).waitFor();
  assert.equal(handoffs, 2);
  assert.equal(await page.evaluate(() => window.declined.length), 1);
  assert.equal(await sends(page), 0);
});

test('after an earlier payment request a refusal points to the check of the payment and never to a new purchase', options, async (t) => {
  const browser = await testBrowser(t);
  for (const [name, { approval = true, noted = false, handoff = {} }] of Object.entries({
    'a payment note, a different payment': { noted: true },
    'a payment note, no record': { noted: true, approval: false },
    'a handoff that was given out before': { handoff: { status: 'payment_handoff' } },
    'a handoff that names a reported transaction': { handoff: { evidence: { reportedTxHash: HASH } } },
  })) {
    await t.test(name, async (t) => {
      const { page, click, requests } = await openPortal(t, browser, { approval,
        respond: (step, value) => anotherAmount(step, step === 'handoff' ? { ...value, ...handoff } : value) });
      // Another tab writes its note after this page is drawn: a page drawn with a note offers no payment button.
      if (noted) await store(page, NOTE, JSON.stringify({ nonce: 1, txHash: null }));
      await click(SEND);
      await refused(page, noted ? ALREADY_ASKED : approval ? paymentDiffers('amount') : NO_RECORD);
      assert.equal(steps(requests).includes('handoff'), approval && !noted);
      assert.equal(await sends(page), 0);
    });
  }
  await t.test('a different payment in the answer to the approval', async (t) => {
    const { page, click } = await openPortal(t, browser, { status: 'awaiting_approval',
      respond: (step, value) => anotherAmount(step, step === 'approve' ? { ...value, status: 'payment_handoff' } : value) });
    await click(APPROVE);
    await refused(page, paymentDiffers('amount'));
    assert.equal(await sends(page), 0);
  });
});

test('a refusal never offers a new purchase by itself', options, async (t) => {
  // The purchase is approved, with no payment note and no reported transaction. That does not prove that nothing was paid.
  const { page, click, requests } = await openPortal(t, await testBrowser(t), { approval: false });
  assert.equal(await stored(page, NOTE), null);
  await click(SEND);
  await refused(page, NO_RECORD);
  assert.ok(!steps(requests).includes('handoff'));
  assert.equal(await sends(page), 0);
});

test('the saved terms hold nothing else and are removed when the purchase ends', options, async (t) => {
  const browser = await testBrowser(t);
  await t.test('no token, capability or signature is saved', async (t) => {
    const link = 'TEST-link', relay = 'TEST-relay';
    const { page, click, requests, paymentStopped } = await openPortal(t, browser, { status: 'awaiting_approval', token: link,
      respond: (_step, value) => (value.relayAccess ? { ...value, relayAccess: { capability: relay } } : value) });
    await click(APPROVE);
    await paymentStopped({ access: relay, signatures: 1 });
    const approval = JSON.parse(requests.find(({ url }) => url.endsWith('/approve')).body);
    assert.ok(approval.signature && approval.token === link);
    const record = await stored(page, RECORD);
    for (const text of [link, relay, approval.signature]) assert.ok(!record.includes(text));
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
    const { page, click, paymentStopped } = await openPortal(t, browser, { status: 'awaiting_approval', approval: true });
    const record = await stored(page, RECORD);
    await click(APPROVE);
    await paymentStopped({ access: 'approved', signatures: 1 });
    assert.equal(await sends(page), 1);
    assert.equal(await stored(page, RECORD), record);
  });
  await t.test('a second approval of other terms stops before the signature and keeps the first record', async (t) => {
    const { page, click, log } = await openPortal(t, browser, { status: 'awaiting_approval', approval: true });
    const earlier = (await stored(page, RECORD)).replace('"termsHash":"terms"', '"termsHash":"earlier"');
    await store(page, RECORD, earlier);
    await click(APPROVE);
    await refused(page, textDiffers('earlier approval'));
    assert.deepEqual((await log()).calls, []);
    assert.equal(await stored(page, RECORD), earlier);
  });
});
