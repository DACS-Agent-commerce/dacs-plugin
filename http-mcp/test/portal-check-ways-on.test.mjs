// What the purchase page still offers when the server's check before a payment has no answer, when the purchase is on hold, and while
// only the seller steps are paused. Each case counts what the wallet was asked for.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { flush } from './helpers/portal-auto-dom.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { matchingPayment } from './helpers/approved-record.mjs';
import { purchasePageRoute } from './helpers/purchase-page-route.mjs';

const PINNED = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const DOMAIN = { mode: 'public-chain-read', network: PINNED.network, chainIdentity: PINNED.chainIdentity };
const SEND = 'Send payment from wallet', RECHECK = 'Re-check DACS steps', SIGN = 'dacs-sign-agreement', LIMIT_MS = 10_000;
const SUSPENSION = { id: 'TEST-suspension', cause: 'writes_stopped', at: '2026-01-01T00:00:00.000Z' };
const NO_WORD = 'The server did not confirm that this purchase still waits for its payment, so your wallet was not asked for it; you can try again.';
const never = () => new Promise(() => {});

/** A page over a server that hands a native payment out once. `server.check` answers the check, and `server.read` a read of the purchase. */
async function open(native, { page = 'plain', view = {}, startIntent, fixture, token } = {}) {
  const server = { check: null, read: null, handoffs: 0, reports: [], suspension: null,
    view: { status: 'approved', evidence: { protocol: { stage: 'agreement-anchored', ...(native ? { nativePayment: {} } : {}) } }, ...view } };
  const h = portalHarness(server.view, async (path, body, enrich) => {
    const step = path.split('/purchase/TEST/')[1];
    if (step === 'handoff') {
      if (native && server.handoffs) return { ok: false, status: 409, data: { error: 'native_payment_already_issued', message: 'TEST' } };
      server.handoffs += 1;
      server.view.status = 'payment_handoff';
      return { ok: true, data: { ...enrich(structuredClone(server.view)), payload: enrich.payment({ nonce: 7 }), relayAccess: { capability: 'TEST-capability' } } };
    }
    if (step === 'protocol/recheck') { server.rechecked = body; server.view.sellerSuspension = null; }
    if (step === 'report') { server.reports.push(body); server.view.status = 'broadcast_reported'; }
    return { ok: true, data: enrich(structuredClone(server.view)) };
  }, { page, domain: DOMAIN, profile: PINNED, pageSdk: Boolean(startIntent), fixture, token, onCheck: count => server.check?.(count) });
  const { fetch } = h.context, waits = [];
  h.context.fetch = (path, options) => (path.endsWith('/view') && server.read ? server.read() : fetch(path, options));
  // The page's 10 second limit ends when the test says so.
  h.context.AbortSignal = { timeout(ms) {
    assert.equal(ms, LIMIT_MS);
    const controller = new AbortController();
    waits.push(() => controller.abort());
    return controller.signal;
  } };
  h.context.setTimeout = (run, ms, ...given) => (ms === LIMIT_MS ? { limit: waits.push(() => run(...given)) } : setTimeout(run, ms, ...given));
  h.context.clearTimeout = timer => { if (!timer?.limit) clearTimeout(timer); };
  if (startIntent) { h.context.fakeStart = startIntent; vm.runInContext('startIntent = fakeStart', h.context); }
  await h.start();
  await flush();
  const flow = h.document.getElementById('flow');
  const named = label => flow.querySelectorAll('button').filter(({ text }) => text === label);
  return { h, server, waits, text: () => flow.text, named, button: id => flow.querySelector(`button[id="${id}"]`), log: () => h.document.getElementById('log').text,
    async click(button) { const clicked = button.fire('click'); await flush(); return { clicked }; }, sent: () => h.wallet.filter(({ method }) => method === 'sendTransaction').length };
}

for (const page of ['plain', 'hooked']) for (const native of [true, false]) {
  test(`${page} page, ${native ? 'native' : 'other'} payment: a check without an answer ends after its limit, and the next click sends the payment once`, async () => {
    const p = await open(native, { page });
    p.server.check = never;
    p.server.read = null;
    const { clicked } = await p.click(p.named(SEND)[0]);
    assert.deepEqual([p.sent(), p.h.checks.length, p.waits.length], [0, 1, 1], 'the page waits for the server');
    // The read after it has no answer either.
    p.server.read = never;
    p.waits.shift()();
    await flush();
    assert.equal(p.waits.length, 1);
    p.waits.shift()();
    await clicked;
    await flush();
    assert.deepEqual([p.sent(), p.h.shared.notes(), p.server.reports], [0, [], []], 'nothing asked, noted or reported');
    assert.ok(p.log().includes(NO_WORD), p.log());
    assert.deepEqual(p.named(SEND).map(({ disabled }) => Boolean(disabled)), [false], p.text());

    p.server.check = p.server.read = null;
    await (await p.click(p.named(SEND)[0])).clicked;
    await flush();
    assert.deepEqual([p.sent(), p.server.handoffs, p.named(SEND).length], [1, native ? 1 : 2, 0], p.log());
  });
}

async function checkedPayment(t, page, beforeCheck) {
  const address = '0x' + '1'.repeat(64), id = 'TEST';
  const terms = { buyer: { wallet: address }, listing: { listingId: id, version: 1, contentHash: 'x' },
    seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' },
    domain: DOMAIN, network: DOMAIN.network, rail: 'demos-native:DEM', approvalExpiresAt: Date.now() + 100000 };
  const fixture = { id, terms, termsHash: 'TEST-terms-hash', address };
  const route = await purchasePageRoute(t, { ...fixture, status: 'payment_handoff', payload: matchingPayment(terms, address, { nonce: 7 }) });
  const p = await open(true, { page, fixture, token: route.token });
  t.after(p.h.destroy);
  const replies = [];
  p.server.check = async count => {
    await beforeCheck(count, route);
    const response = await route.fetch('/portal/api/purchase/TEST/wallet-check', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(p.h.checks[count - 1]) });
    const data = await response.json();
    replies.push([response.status, data.error]);
    return { ok: response.ok, status: response.status, data };
  };
  return { ...p, replies };
}

test('a native payment is kept while the server is asked, so a drawing of the page in between still has it', async t => {
  const { promise, resolve: answer } = Promise.withResolvers();
  t.after(answer);
  const p = await checkedPayment(t, 'plain', count => count === 1 ? promise : undefined);
  const { clicked } = await p.click(p.named(SEND)[0]);
  p.h.context.redraw = { ...structuredClone(p.server.view) };
  p.h.window.fire('storage', { key: 'dacs:payment:TEST' });
  assert.match(p.text(), /has not confirmed yet that this purchase still waits for its payment/);
  assert.deepEqual([p.named(SEND).length, p.sent()], [1, 0]);
  answer();
  await clicked;
  await flush();
  assert.deepEqual([p.sent(), p.named(SEND).length], [1, 0], p.log());
  assert.deepEqual(p.h.checks.map(body => body.signature.step), ['payment', 'payment']);
});

for (const page of ['plain', 'auto-advance']) {
  test(`${page} keeps the second payment check on hold until an explicit status read`, async t => {
    const p = await checkedPayment(t, page, (count, { purchases }) => {
      if (count !== 2) return;
      const read = purchases.status;
      t.mock.method(purchases, 'status', (...args) => ({ ...read(...args), recoveryHeld: true }), { times: 1 });
    });
    await (await p.click(p.named(SEND)[0])).clicked;
    assert.deepEqual(p.replies, [[200, undefined], [409, 'recovery_held']]);
    assert.deepEqual([p.sent(), p.h.shared.notes(), p.server.reports, p.named(SEND).length, p.named(RECHECK).length], [0, [], [], 0, 1], p.text());
    const before = p.h.requests.length;
    await (await p.click(p.named(RECHECK)[0])).clicked;
    assert.deepEqual(p.h.requests.slice(before).map(r => r.path), ['/portal/api/purchase/TEST/view']);
    assert.deepEqual([p.sent(), p.h.shared.notes(), p.server.reports, p.named(SEND).length], [0, [], [], 1], p.text());
    await (await p.click(p.named(SEND)[0])).clicked;
    assert.deepEqual([p.sent(), p.server.handoffs, p.server.reports.length, p.named(SEND).length], [1, 1, 1, 0], p.log());
  });
}

test('a kept payment whose purchase cannot be read in time asks no wallet and stays', async () => {
  const p = await open(true);
  p.server.check = () => ({ ok: false, status: 409, data: { error: 'writes_stopped', message: 'TEST' } });
  await (await p.click(p.named(SEND)[0])).clicked;
  p.waits.length = 0;
  p.server.check = null;
  p.server.read = never;
  const { clicked } = await p.click(p.named(SEND)[0]);
  assert.equal(p.waits.length, 1);
  p.waits.shift()();
  await clicked;
  await flush();
  assert.deepEqual([p.sent(), p.named(SEND).map(({ disabled }) => Boolean(disabled))], [0, [false]], p.text());
  assert.match(p.log(), /did not answer in time, so your wallet was not asked for the payment/);
  p.server.read = null;
  await (await p.click(p.named(SEND)[0])).clicked;
  await flush();
  assert.deepEqual([p.sent(), p.server.handoffs], [1, 1], p.log());
});

for (const native of [true, false]) {
  test(`a purchase on hold says so for ${native ? 'a native' : 'another'} payment, and offers no repeat as a way on`, async () => {
    const p = await open(native);
    p.server.check = () => ({ ok: false, status: 409, data: { error: 'recovery_held', message: 'TEST' } });
    await (await p.click(p.named(SEND)[0])).clicked;
    await flush();
    assert.ok(p.log().includes('This purchase is on hold, so your wallet was not asked for the payment. Do not pay again. Check the purchase status in ChatGPT.'), p.log());
    assert.ok(!p.log().includes('you can try again'), p.log());
    assert.deepEqual([p.sent(), p.server.reports], [0, []]);
  });

  test(`while only the seller steps are paused, the page has one re-check button for ${native ? 'a kept native' : 'another'} payment, and the payment goes out once after it`, async () => {
    const p = await open(native);
    p.server.view.sellerSuspension = SUSPENSION;
    p.server.check = () => (p.server.view.sellerSuspension ? { ok: false, status: 409, data: { error: 'seller_suspended', message: 'TEST' } } : undefined);
    await (await p.click(p.named(SEND)[0])).clicked;
    await flush();
    assert.ok(p.log().includes('you can send it after “Re-check DACS steps”.'), p.log());
    assert.deepEqual([p.sent(), p.named(RECHECK).length, p.named(SEND).length], [0, 1, 1], p.text());
    await (await p.click(p.named(RECHECK)[0])).clicked;
    await flush();
    assert.deepEqual([p.server.rechecked.resume, p.server.rechecked.resumeSuspensionId, p.sent()], [true, SUSPENSION.id, 0], p.log());
    await (await p.click(p.named(SEND)[0])).clicked;
    await flush();
    assert.deepEqual([p.sent(), p.named(SEND).length], [1, 0], p.log());
  });
}

test('an answered Agreement offers no Start while the seller steps are paused, and the re-check stays', async () => {
  const view = { status: 'agreement_pending', agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: null, canDecline: true, evidence: { protocol: { stage: 'agreement-signing' } } };
  let starts = 0;
  const startIntent = { covers: () => true, run: async () => { starts += 1; } };
  const going = await open(false, { page: 'hooked', view, startIntent });
  assert.deepEqual([going.button(SIGN)?.text, going.named(RECHECK).length], ['Continue the DACS Agreement order', 1], going.text());
  const paused = await open(false, { page: 'hooked', view: { ...view, sellerSuspension: SUSPENSION }, startIntent });
  assert.deepEqual([paused.button(SIGN), paused.named(RECHECK).length, starts], [null, 1, 0], paused.text());
  assert.match(paused.text(), /the seller has answered, but this purchase is paused and nothing was paid\. Nothing needs to be signed again; use “Re-check DACS steps” to resume or check its saved status\./);
  assert.doesNotMatch(paused.text(), /continue your order/);
});

test('a ready order that this server paused says that the re-check reads its status, and one the seller paused that it resumes', async () => {
  const view = { status: 'agreement_pending', agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true, evidence: { protocol: { stage: 'agreement-signing' } } };
  for (const [pause, way] of [[{ writesSuspended: true }, 'to check its saved status.'], [{ sellerSuspension: SUSPENSION }, 'to resume or check its saved status.']]) {
    const p = await open(false, { view: { ...view, ...pause } });
    assert.ok(p.text().includes(`but this purchase is paused and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” ${way}`), p.text());
  }
});
