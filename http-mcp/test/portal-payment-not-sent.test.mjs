// The purchase page's text for a payment that the server's saved facts prove was not sent, and the line beside the button
// “Re-check DACS steps”, on the default page, the page with Start approval and the page that advances by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';

const PAGES = ['plain', 'hooked', 'auto-advance'];
const TEXT = 'The price was not sent to the seller. Recording the order may already have cost storage and network fees. This page will not send the payment. You can ask to cancel this purchase. Keep your order number: TEST.';
const OWN = 'The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: TEST.';
const STATUS = 'Payment status: unknown. Do not pay again.';
const LINE = 'Pressing “Re-check DACS steps” may continue an order that was already started. It does not send a payment, and your wallet asks you before it signs anything.';
const HASH = 'a'.repeat(64);
const DOMAIN = { mode: 'public-chain-read', network: 'TEST', chainIdentity: 'b'.repeat(64) };
const PROFILE = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const native = (more = {}) => ({ evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {} }, next: 'TEST-next', ...more } });
const NOT_SENT = { paymentNotSent: true, paymentStatus: STATUS, verification: { outcome: 'no_transaction_reported' } };
const times = (text, part) => text.split(part).length - 1;

/** Opens `page` on the purchase `initial`. A payment is answered by `wallet`, its report by the view `reported`, and a re-check by `rechecked`. */
async function open(page, initial, { shared = tabStorage(), wallet, reported, rechecked = initial } = {}) {
  const h = portalHarness(initial, async (path, _body, enrich) => {
    if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...native() }), payload: enrich.payment({ nonce: 7 }) } };
    return { ok: true, data: enrich(path.endsWith('/report') ? reported : path.endsWith('/recheck') ? rechecked : initial) };
  }, { page, auto: page === 'auto-advance', pageSdk: true, domain: DOMAIN, profile: PROFILE, shared });
  h.context.fakeProvider.request = async (request) => { h.wallet.push(request); return wallet(request); };
  const flow = h.document.getElementById('flow');
  h.text = () => flow.text;
  h.buttons = () => flow.querySelectorAll('button').map(({ text }) => text);
  h.click = (label) => flow.querySelectorAll('button').find(({ text }) => text === label).fire('click');
  h.lines = () => flow.querySelectorAll('[id="dacs-recheck-note"]');
  h.rechecks = () => flow.querySelectorAll('[id="dacs-recheck"]');
  await h.start();
  return h;
}

test('declining the price after recording the order distinguishes the two costs', async () => {
  const h = await open('plain', { status: 'approved', ...native() }, {
    reported: { status: 'payment_handoff', ...native(), ...NOT_SENT },
    wallet: ({ method }) => method === 'readEffectHistory'
      ? { success: true, data: { lane: '["pay","TEST",7]', hash: null, records: [] } }
      : { success: false, data: null, error: { code: 'user_rejected', message: 'TEST declined' } },
  });
  await h.click('Send payment from wallet');
  assert.match(h.text(), /The price was not sent to the seller\. Recording the order may already have cost storage and network fees\./);
  assert.doesNotMatch(h.text(), /Nothing was sent|Nothing was paid/);
});

for (const page of PAGES) {
  test(`${page} page: a payment proven not sent shows its one text and no payment action`, async () => {
    for (const status of ['payment_handoff', 'payment_uncertain']) for (const writesSuspended of [false, true]) {
      const h = await open(page, { status, ...native(), ...NOT_SENT, writesSuspended }), text = h.text(), label = `${status} ${writesSuspended}: ${text}`;
      assert.equal(times(text, TEXT), 1, label);
      assert.doesNotMatch(text, /Payment status|Verification:|may have|cannot tell|TEST-next|Do not pay again|Send payment from wallet/, label);
      assert.deepEqual(h.buttons(), page === 'auto-advance' || writesSuspended ? ['Re-check DACS steps'] : [], label);
      assert.equal(h.wallet.length, 0);
    }
  });

  test(`${page} page: without that exact answer the page keeps its warning`, async () => {
    for (const status of ['payment_handoff', 'payment_uncertain']) for (const paymentNotSent of [undefined, false, 'true', 1]) {
      const h = await open(page, { status, ...native(), ...NOT_SENT, paymentNotSent }), text = h.text();
      assert.ok(!text.includes('The price was not sent'), text);
      assert.equal(times(text, STATUS), 1, text);
    }
  });

  test(`${page} page: a payment note, a reported hash or an unknown outcome keeps the text away`, async () => {
    for (const status of ['payment_handoff', 'payment_uncertain']) {
      const shared = tabStorage();
      shared.setItem('dacs:payment:TEST', JSON.stringify({ nonce: 7, txHash: HASH }));
      const noted = await open(page, { status, ...native(), ...NOT_SENT }, { shared });
      assert.match(noted.text(), /the wallet may have sent transaction a{64}/);
      const hash = await open(page, { status, ...native({ reportedTxHash: HASH }), ...NOT_SENT });
      const unknown = await open(page, { status, ...native({ outcomeUnknown: true, next: 'TEST the outcome is unknown' }), ...NOT_SENT });
      assert.match(unknown.text(), /TEST the outcome is unknown/);
      for (const h of [noted, hash, unknown]) assert.ok(!h.text().includes('The price was not sent') && h.text().includes(STATUS), h.text());
    }
  });

  test(`${page} page: the page that asked the wallet shows its own message or warning alone`, async () => {
    const declined = { success: false, data: null, error: { code: 'user_rejected', message: 'TEST declined' } };
    const history = (records) => ({ success: true, data: { lane: '["pay","TEST",7]', hash: null, records } });
    for (const [records, own] of [[[], true], [[{ kind: 'broadcast_started' }], false]]) {
      const h = await open(page, { status: 'approved', ...native() }, { reported: { status: 'payment_handoff', ...native(), ...NOT_SENT },
        wallet: ({ method }) => (method === 'readEffectHistory' ? history(records) : declined) });
      await h.click('Send payment from wallet');
      const text = h.text();
      assert.ok(!text.includes(TEXT), text);
      assert.deepEqual([times(text, OWN), /may have been sent/.test(text)], own ? [1, false] : [0, true], text);
      assert.equal(h.wallet.filter(({ method }) => method === 'sendTransaction').length, 1);
    }
  });

  test(`${page} page: after its own message stopped holding, the page shows the warning alone`, async () => {
    const h = await open(page, { status: 'approved', ...native() }, { reported: { status: 'payment_handoff', ...native(), ...NOT_SENT, writesSuspended: true },
      rechecked: { status: 'payment_uncertain', ...native(), ...NOT_SENT },
      wallet: ({ method }) => (method === 'readEffectHistory' ? { success: true, data: { lane: '["pay","TEST",7]', hash: null, records: [] } }
        : { success: false, data: null, error: { code: 'user_rejected', message: 'TEST declined' } }) });
    await h.click('Send payment from wallet');
    assert.equal(times(h.text(), OWN), 1, h.text());
    await h.click('Re-check DACS steps');
    const text = h.text();
    assert.deepEqual([text.includes('payment_uncertain'), text.includes('The price was not sent'), times(text, STATUS)], [true, false, 1], text);
  });

  test(`${page} page: each re-check button is followed by the line that says what a press may do, and no other page has that line`, async () => {
    const step = (stage, more = {}) => ({ evidence: { protocol: { stage, ...more } } });
    const shown = { 'a paid purchase whose steps go on': { status: 'settled_verified', ...step('service-delivered') },
      'a paid purchase after the time limit': { status: 'settled_verified', ...step('completed'), poll: { pending: true, deadlineReached: true } },
      'an unknown outcome': { status: 'agreement_pending', ...native({ outcomeUnknown: true }) },
      'an Agreement that waits': { status: 'agreement_pending', ...step('agreement-signing') },
      'a payment whose outcome is unknown': { status: 'payment_uncertain', ...native() },
      'a payment paused by a stop': { status: 'broadcast_reported', ...native(), writesSuspended: true },
      'a purchase after the time limit': { status: 'cancelled', ...native(), poll: { pending: true, deadlineReached: true } } };
    for (const [name, view] of Object.entries(shown)) {
      const h = await open(page, view), [button, ...others] = h.rechecks(), [line, ...more] = h.lines();
      assert.ok(button && line && others.length === 0 && more.length === 0, `${name}: ${h.text()}`);
      const { children } = button.parent;
      assert.equal(children[children.indexOf(button) + 1], line, name);
      assert.deepEqual([line.tag, line.className, line.text, line.children.map(({ tag }) => tag)], ['p', 'muted', LINE, ['#text']], name);
    }
    for (const view of [{ status: 'awaiting_approval', ...native() }, { status: 'settled_verified', ...step('completed') }, { status: 'cancelled', ...native() }]) {
      const h = await open(page, view);
      assert.deepEqual([h.rechecks().length, h.lines().length, h.text().includes(LINE)], [0, 0, false], view.status);
    }
  });
}
