// A paused purchase whose order request is ready, on the drawn page over the real routes: the button that records the order stays, says
// that it resumes the purchase, and does so with no new Agreement signature. After a restart the page offers what the server still takes.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { openTab } = await import('./helpers/start-tab.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');
const { signedPageAgreement } = await import('./helpers/purchase-page-agreement.mjs');
const { flush } = await import('./helpers/portal-auto-dom.mjs');

const RECORD = 'Record the DACS Agreement order', DECLINE = 'No, end this purchase', RECHECK = 'Re-check DACS steps', SIGN = 'dacs-sign-agreement';
const READY = 'Your Agreement signature is saved and the order request is ready';
const RESUMES = `${READY}, but this purchase is paused and nothing was paid. “${RECORD}” resumes this purchase, and your wallet then records the order.`;
const STOPPED = `${READY}, but writes are stopped and nothing was paid. Nothing needs to be signed again; use “${RECHECK}” to check its saved status.`;
const LOCKED = `${READY}, but this purchase is paused and nothing was paid. Open the embedded wallet to resume it and record the order, or use “${RECHECK}” to check its saved status.`;
const OTHER_WALLET = `${READY}, but this purchase is paused and nothing was paid. Connect the wallet bound to this purchase to resume it and record the order, or use “${RECHECK}” to check its saved status.`;
const SELLER_PAUSED = `${READY}, but this purchase is paused and nothing was paid. Nothing needs to be signed again; use “${RECHECK}” to resume or check its saved status.`;
const RESTARTED = `${READY}, but the plugin was restarted during this purchase, so it cannot be started again here, and nothing was paid. Use “${DECLINE}” to end it, or “${RECHECK}” to check its saved status.`;
const RESTARTED_STOPPED = `${READY}, but the plugin was restarted during this purchase, so it cannot be started again here, and nothing was paid. Use “${RECHECK}” to check its saved status.`;

/** Draws the served page of the purchase over `ask(route, body)`, with its wallet open. `run` is the page's Start. */
async function draw({ id, terms, termsHash, address, token }, ask, run) {
  const h = portalHarness(null, null, { page: 'hooked', pageSdk: true, token, fixture: { id, terms, termsHash, address },
    profile: { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: terms.domain.network, chainIdentity: terms.domain.chainIdentity, methods: ['sendTransaction'] },
    async transport(path, options) {
      const { status, answer } = await ask(path.split(`/purchase/${id}/`)[1], JSON.parse(options.body));
      return { ok: status === 200, status, json: async () => structuredClone(answer) };
    } });
  h.context.fakeStart = { covers: () => true, run };
  vm.runInContext('startIntent = fakeStart', h.context);
  await h.start();
  await flush();
  const flow = h.document.getElementById('flow');
  return { ...h, says: sentence => flow.querySelectorAll('p').filter(({ text }) => text === sentence).length, text: () => flow.text, log: () => h.document.getElementById('log').text,
    button: which => flow.querySelector(`button[id="${which}"]`), buttons: () => flow.querySelectorAll('button').map(({ text }) => text),
    async click(which) { await flow.querySelector(`button[id="${which}"]`).fire('click'); await flush(); },
    /** Another wallet answer of the page, drawn at once as the page does it. */
    async wallet(change) { change(h.context.fakeProvider); await vm.runInContext('onWalletChange?.()', h.context); await flush(); } };
}

/** The purchase after a Start whose signature is saved, paused by a stop file that a later step met. */
async function pausedOrder(t) {
  const w = await installedStart(t), first = openTab(w), second = openTab(w), { terms, termsHash } = w.purchase.read();
  await first.start();
  w.stopFile.create();
  assert.equal((await w.post('intent/sign', { intent: w.record().id })).error, 'writes_stopped');
  assert.deepEqual([first.agreements(), w.submits.length, w.saved().map(({ state }) => state), w.paused()], [1, 1, ['issued'], true]);
  const orders = [];
  const page = () => draw({ id: w.purchase.id, terms, termsHash, address: w.buyer.address, token: w.purchase.token },
    async (route, body) => { const { http: status, ...answer } = await w.post(route, body); return { status, answer }; },
    // The Start of this page hands the saved request to its wallet over the CREATE's own two routes.
    () => second.start({ async stage5({ view }) { orders.push((await w.fetchRequest()).http); return { kind: 'create', outcome: 'submitted', code: null, view }; } }));
  return { w, first, second, orders, page };
}

test('a paused purchase with a ready order request goes on from its page: one click resumes it and records the order, with no new signature', async t => {
  const { w, first, second, orders, page } = await pausedOrder(t);
  const stopped = await page();
  assert.deepEqual([stopped.says(STOPPED), stopped.button(SIGN)], [1, null], stopped.text());

  w.stopFile.remove();
  const p = await page();
  assert.deepEqual([p.says(RESUMES), p.button(SIGN)?.text, p.buttons().includes(RECHECK)], [1, RECORD, true], p.text());
  // The re-check reads and leaves the pause.
  await p.click('dacs-recheck');
  assert.deepEqual([w.paused(), p.says(RESUMES), p.button(SIGN)?.text, orders], [true, 1, RECORD, []], p.text());

  await p.click(SIGN);
  assert.deepEqual([w.paused(), orders, w.saved().map(({ state }) => state)], [false, [200], ['claimed']], p.log());
  assert.deepEqual([first.agreements(), second.agreements(), second.asked, w.submits.length], [1, 0, {}, 1], 'one Agreement signature in all');
  const reloaded = await page();
  assert.deepEqual([reloaded.button(SIGN), reloaded.says(RESUMES)], [null, 0], 'the wallet has the request, so the page offers it to nobody else');
});

test('the button needs the open wallet of the purchase, and the page says which one is missing', async t => {
  const { w, orders, page } = await pausedOrder(t);
  w.stopFile.remove();
  const p = await page();
  let locked = true;
  await p.wallet(provider => { provider.isLocked = () => locked; });
  assert.deepEqual([p.says(LOCKED), p.button(SIGN)], [1, null], p.text());
  locked = false;
  await p.wallet(() => {});
  assert.deepEqual([p.says(RESUMES), p.button(SIGN)?.text], [1, RECORD], p.text());
  vm.runInContext(`address = '0x${'2'.repeat(64)}'`, p.context);
  await p.wallet(() => {});
  assert.deepEqual([p.says(OTHER_WALLET), p.button(SIGN)], [1, null], p.text());
  assert.deepEqual([w.paused(), orders], [true, []]);
});

test('a pause of the seller keeps the button away, because only the re-check lifts it', async t => {
  const { w, page } = await pausedOrder(t), { state } = w.purchase.read();
  w.stopFile.remove();
  const sellerSuspension = { id: '5d1f0f5e-0000-4000-8000-000000000001', cause: 'writes_stopped', path: '/dacs/v1/agreements/proposals', at: '2026-01-01T00:00:00.000Z' };
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ ...state, protocol: { ...state.protocol, sellerSuspension } }), w.purchase.id);
  const p = await page();
  assert.deepEqual([p.says(SELLER_PAUSED), p.button(SIGN), p.buttons().includes(RECHECK)], [1, null, true], p.text());
});

test('after a restart that paused everything the page offers no Start, because the server takes none, and says what is possible', async t => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first'), kill = join(w.h.dataDir, 'KILL'), { operation } = w.purchase(order);
  const { id, terms, termsHash } = operation;
  const signed = signedPageAgreement(w.buyer.user.wallet, operation);
  w.h.app.services.ops.transition(id, 'agreement_pending', 'agreement_pending', {
    state: { protocol: { ...operation.state.protocol, ...signed } },
  });
  let starts = 0;
  const page = () => draw({ id, terms, termsHash, address: w.buyer.wallet, token: order.token }, async (route, body) => { const { status, body: answer } = await w.route(order, route, body); return { status, answer }; },
    async () => { starts += 1; throw new Error('TEST no Start is possible'); });
  writeFileSync(kill, '');
  await w.restartApp();
  const { body: stopped } = await w.route(order, 'view');
  assert.deepEqual([stopped.agreementSignatureSaved, stopped.delivery.state], [true, 'issued']);
  assert.deepEqual([stopped.writesStopped, stopped.writesSuspended, stopped.startPossible], [true, true, false]);
  const first = await page();
  assert.deepEqual([first.says(RESTARTED_STOPPED), first.button(SIGN)], [1, null], first.text());

  rmSync(kill);
  const { body: paused } = await w.route(order, 'view');
  assert.deepEqual([paused.writesStopped, paused.writesSuspended, paused.startPossible], [undefined, true, false]);
  const p = await page();
  assert.deepEqual([p.says(RESTARTED), p.button(SIGN), p.buttons().includes(DECLINE), p.buttons().includes(RECHECK), starts], [1, null, true, true, 0], p.text());
  // The server refuses the Start that the page does not offer, and the pause stays.
  const start = await w.route(order, 'intent/start', { address: w.buyer.wallet, buyerClick: true });
  assert.deepEqual([start.status, start.body.error], [409, 'intent_refused']);
  assert.equal((await w.route(order, 'view')).body.writesSuspended, true);
  // What the page names is possible.
  await p.click('dacs-decline');
  assert.equal(w.purchase(order).operation.status, 'cancelled', p.log());
});

test('a handed-out payment stays unknown on the restarted page even with an older purchase status', async t => {
  const w = await startToDeliveryWorld(t), order = await w.handedOut('first');
  const { id, token, payload } = order, { terms, termsHash } = w.purchase(order).operation;
  assert.deepEqual(w.coordinates(order).payload, payload);
  assert.equal((await order.steps.bind()).status, 200);
  await w.restartApp();
  const stale = await order.steps.bind();
  assert.deepEqual([stale.status, stale.body.error], [403, 'relay_access_denied']);
  for (const status of ['payment_handoff', 'agreement_pending']) {
    if (status === 'agreement_pending') w.h.app.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, id);
    assert.equal(w.status(order), status);
    const { body: view } = await w.route(order, 'view');
    assert.deepEqual([view.status, view.recoveryHeld, view.startPossible], [status === 'payment_handoff' ? status : 'payment_uncertain', true, undefined]);
    if (status === 'agreement_pending') assert.equal(view.evidence.outcomeUnknown, true);
    const page = await draw({ id, token, terms, termsHash, address: w.buyer.wallet }, async (route, body) => {
      const { status, body: answer } = await w.route(order, route, body);
      return { status, answer };
    }, () => assert.fail('the payment waits for a check'));
    const notice = status === 'payment_handoff'
      ? 'This payment was given to the purchase page once, and this page cannot tell whether a wallet sent it. The purchase stays held, and the payment will not be given out again. Do not pay again.'
      : 'It is not known whether your wallet signed or sent this payment. The purchase stays held. Do not start or pay it a second time.';
    assert.equal(page.text().split(notice).length, 2, page.text());
    assert.doesNotMatch(page.text(), /nothing was paid/i);
    assert.equal(page.button(SIGN), null);
    assert.deepEqual(page.buttons(), [RECHECK]);
    assert.deepEqual(w.coordinates(order).payload, payload);
  }
});
