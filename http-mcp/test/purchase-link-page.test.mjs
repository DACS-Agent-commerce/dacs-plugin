import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';

import * as installed from '@kynesyslabs/dacs-client';
import { OperationError } from '../src/operations.mjs';
import { linkedUser, toolRaw } from './helpers/flows.mjs';
import { paymentCalls, withCommitment } from './helpers/committed-purchase.mjs';
import { postJson, purchaseArgs, saveRow, switchOnHarness } from './helpers/switch-on-world.mjs';

const hash = 'ab'.repeat(32), commitment = 'cd'.repeat(32), includedAt = Date.UTC(2025, 6, 8);

async function closingResult(t, { chat = false, paid = true, paused = false, verified = paid } = {}) {
  let time = Date.now();
  const now = () => time;
  const purchaseClientNamespace = { ...installed, createPurchaseService(options) {
    const { db, ops } = options;
    function portalOperation(id, token) {
      const row = ops.getByHandoff(id, token);
      if (!row || row.status === 'payment_failed' || row.state.protocol.stage === 'delivered') throw new OperationError('not_found', 'operation not found');
      return row;
    }
    const service = { ...installed.createPurchaseService(options), portalOperation,
      ...(paused && !chat ? { status(accountId, id, token) {
        const operation = portalOperation(id, token);
        assert.equal(operation.accountId, accountId);
        return { operation, history: ops.history(id) };
      } } : {}),
      portalEvidence(id, token) { return { protocol: installed.protocolView(portalOperation(id, token)) }; },
      async verifyDeal({ operationId: id, token }) {
        const row = portalOperation(id, token);
        if (paused) return { operation: row, verification: { outcome: 'readback_only' } };
        if (paid) db.prepare("UPDATE operations SET state=json_set(state, '$.protocol.stage', 'delivered') WHERE id=?").run(id);
        else ops.transition(id, row.status, 'payment_failed');
        return { operation: ops.get(row.accountId, id), verification: { outcome: paid ? 'verified' : 'execution_failed' } };
      },
    };
    return Object.assign(service, paymentCalls(options, { portalOperation, read: args => service.verifyDeal(args) }));
  } };
  const { h } = await switchOnHarness(t, { appOptions: { now, purchaseClientNamespace }, settings: { showcaseLedger: true, portalAutoAdvance: 'on' } });
  const user = await linkedUser(h);
  const { ops, coordinates } = h.app.services;
  const input = withCommitment(purchaseArgs(h, user, { at: time }), time);
  input.state.protocol.stage = paid ? 'payment-evidenced' : 'seller-committed';
  if (paused === 'seller') input.state.protocol.sellerSuspension = { id: 'pause', cause: 'seller_stopped', at: new Date(time).toISOString() };
  const { operation: { id, accountId, terms }, handoffToken: token } = ops.createIdempotent({ ...input, status: paid ? 'settled_verified' : 'broadcast_reported' });
  const wallet = user.wallet.address;
  saveRow(h, { operationId: id, accountId, wallet });
  ops.record(id, 'payment_handoff', { commitment });
  coordinates.save({ operationId: id, kind: 'dem-transfer', network: terms.network, from: wallet, nonceFence: 6,
    expectedNonce: 7, target: terms.seller.payee, amountOs: terms.price.amountOs, payload: {} });
  assert.equal(coordinates.reportHash(id, hash), true);
  assert.equal(coordinates.recordObservation(id, { txHash: hash, chainMode: 'public-chain-read',
    observation: { txHash: hash, blockNumber: 7654321, includedAt, amountOs: terms.price.amountOs } }, verified), true);
  // The server's own retry loop asks for a verified delivery that is due. Here only the call under test may finish the purchase.
  if (!paused) h.app.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('delivery/' + id, JSON.stringify({ firstAt: time, delay: 300_000, nextAt: time + 8 * 86400000 }));
  time += 7 * 86400000;
  // `true`: the operator's stop is active. `lifted`: only the row that the stop saved is left, and the delivery goes on.
  if (paused === true) writeFileSync(join(h.config.dataDir, 'KILL'), 'stop');
  if (paused === true || paused === 'lifted') {
    h.app.services.stopGuard.commitObservation({ operationId: id });
    assert.deepEqual([h.app.services.stopGuard.isSuspended(id), h.app.services.stopGuard.deliveryStopped()], [true, paused === true]);
  }
  if (paused === 'seller') assert.equal(h.app.services.stopGuard.isSuspended(id), false);
  if (chat) return toolRaw(h, user, 'verify_deal', { operationId: id });
  if (paused) {
    const view = await postJson(h, '/portal/api/purchase/' + id + '/view', { token });
    assert.equal(view.status, 200);
    return view.body;
  }
  const result = await postJson(h, '/portal/api/purchase/' + id + '/protocol/recheck', { token });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.linkClosed, true);
  return result.body;
}

test('the closing ledger and chat answer share one evidence read', async t => {
  const answer = await closingResult(t, { chat: true });
  assert.ok(!answer.isError, JSON.stringify(answer.content));
  assert.ok(answer.structuredContent.showcaseProgress);
  assert.equal(answer.structuredContent.linkClosed, true);
  assert.ok(answer.structuredContent.evidence.receipt);
  assert.match(answer.content[0].text, /link has closed.*save this result/i);
  assert.doesNotMatch(answer.content[0].text, /link works until/i);
});

test('a settled closing answer shows the block but needs saved verification for a receipt', async t => {
  const view = await closingResult(t, { verified: false });
  assert.equal(view.status, 'settled_verified');
  assert.equal(view.evidence.protocol.stage, 'delivered');
  assert.equal(view.evidence.reportedTxHash, hash);
  assert.equal(view.evidence.blockNumber, 7654321);
  assert.equal(view.evidence.includedAt, new Date(includedAt).toISOString());
  assert.equal(view.evidence.receipt, null);
  const chat = await closingResult(t, { chat: true, verified: false });
  assert.ok(!chat.isError, JSON.stringify(chat.content));
  assert.equal(chat.structuredContent.evidence.blockNumber, 7654321);
  assert.equal(chat.structuredContent.evidence.receipt, null);
});

const PAUSED_READBACK = 'Delivery is paused. This link can only read the saved status.';

test('a paused paid purchase explains read-only delivery in chat', async t => {
  const answer = await closingResult(t, { chat: true, paused: true });
  assert.ok(!answer.isError, JSON.stringify(answer.content));
  assert.match(answer.content[0].text, /delivery is paused.*link can only read/i);
  assert.ok(answer.content[0].text.includes(PAUSED_READBACK));
  assert.doesNotMatch(answer.content[0].text, /go on with|recheck a pending|report a payment/i);
});

test('after the stop is lifted the page and chat of a paid readback link no longer call the delivery paused', async t => {
  const view = await closingResult(t, { paused: 'lifted' });
  assert.deepEqual([view.linkReadbackOnly, view.writesSuspended, view.sellerSuspension], [true, false, null]);
  assert.equal(view.evidence.protocol.next, `Paid. We are still telling the seller. Do not pay again. Keep your order number: ${view.id}.`);
  const chat = await closingResult(t, { chat: true, paused: 'lifted' });
  assert.ok(!chat.isError, JSON.stringify(chat.content));
  assert.match(chat.content[0].text, /The delivery is still open\. Do not pay again\..*Check again on the purchase page to read the delivery status\./);
  assert.match(chat.content[0].text, /You cannot approve anything new with this link\./);
  assert.doesNotMatch(chat.content[0].text, /paused|go on with|recheck a pending|report a payment/i);
});

test('the page and chat describe a saved seller pause or stop guard on a paid readback link', async t => {
  for (const paused of ['seller', true]) {
    const view = await closingResult(t, { paused });
    assert.equal(view.linkReadbackOnly, true);
    assert.equal(Boolean(view.sellerSuspension), paused === 'seller');
    assert.match(view.evidence.protocol.next, /delivery is paused.*link can only read/i);
    assert.ok(view.evidence.protocol.next.includes(PAUSED_READBACK));
  }
  const chat = await closingResult(t, { chat: true, paused: 'seller' });
  assert.ok(!chat.isError, JSON.stringify(chat.content));
  assert.match(chat.content[0].text, /delivery is paused.*link can only read/i);
});

test('a readback link explains payment and delivery checks and offers only a plain recheck', async t => {
  const closed = await closingResult(t);
  const document = fakeDocument(), requests = [], request = t.mock.fn();
  const window = Object.assign(new EventTarget(), { demos: { request } });
  const location = { origin: 'https://example.invalid', pathname: '/portal/purchase/TEST', hash: '' };
  const sessionStorage = { getItem: () => 'saved', setItem() {} };
  for (const [key, value] of Object.entries({ document, Node, window, location, sessionStorage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  let view = {
    id: 'TEST', status: 'payment_handoff', linkReadbackOnly: true, linkExpiresAt: '2020-01-01T00:00:00.000Z',
    terms: { listing: { listingId: 'item', version: 1 }, seller: { claim: 'seller' }, buyer: { wallet: 'buyer' },
      price: { amount: '1', amountOs: '1000000000' }, network: 'testnet', rail: 'demos-native:DEM' },
    evidence: {}, writesSuspended: true, sellerSuspension: { id: 'paused' },
  };
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    if (path === '/portal/api/embedded-wallet/profile') return Response.json({ writes: 'off' });
    requests.push([path, JSON.parse(options.body)]);
    return Response.json(view);
  });
  await import('../public/portal/portal.js');
  await flush();
  const page = document.getElementById('flow');
  assert.match(page.text, /report a payment/i);
  assert.match(page.text, /check the payment/i);
  assert.match(page.text, /matching wallet and network/i);
  assert.doesNotMatch(page.text, /pending delivery/i);
  assert.match(page.text, /rechecking does not ask your wallet to sign/i);
  assert.match(page.text, /cannot approve anything new/i);
  assert.doesNotMatch(page.text, /send payment|no longer opens/i);
  assert.deepEqual(page.querySelectorAll('button').map(button => button.text), ['Re-check DACS steps']);
  await page.querySelector('button').fire('click');
  assert.deepEqual(requests, [
    ['/portal/api/purchase/TEST/view', { token: 'saved' }],
    ['/portal/api/purchase/TEST/protocol/recheck', { token: 'saved' }],
  ]);
  view.paymentNotSent = true;
  await page.querySelector('button').fire('click');
  assert.match(page.text, /the price was not sent to the seller/i);
  assert.doesNotMatch(page.text, /ask to cancel|status is unknown|report a payment automatically/i);
  delete view.paymentNotSent;
  view.evidence = { reportedTxHash: 'ab'.repeat(32), paymentMode: 'public-chain-read' };
  view.paymentStatus = 'Payment status: unknown. You can ask to cancel.';
  await page.querySelector('button').fire('click');
  assert.match(page.text, /Payment evidence/);
  assert.match(page.text, /Reported transaction/);
  assert.match(page.text, /unknown/i);
  assert.match(page.text, /do not pay again/i);
  assert.doesNotMatch(page.text, /ask to cancel/i);
  view.status = 'settled_verified';
  view.evidence = { receipt: { txHash: 'ab'.repeat(32) }, protocol: { stage: 'awaiting-countersignature', layers: {} } };
  await page.querySelector('button').fire('click');
  assert.match(page.text, /pending delivery/i);
  assert.match(page.text, /delivery is paused.*link can only read/i);
  assert.doesNotMatch(page.text, /report a payment|counter-sign completed bundle|to go on|when it appears/i);
  assert.deepEqual(page.querySelectorAll('button').map(button => button.text), ['Re-check DACS steps']);
  view.writesSuspended = false;
  await page.querySelector('button').fire('click');
  assert.match(page.text, /delivery is paused.*link can only read/i);
  delete view.sellerSuspension;
  view.writesSuspended = true;
  await page.querySelector('button').fire('click');
  assert.match(page.text, /delivery is paused.*link can only read/i);
  view.writesSuspended = false;
  // The server repeats the payment report by itself, so the page shows the server's sentence and asks for no click.
  view.evidence.next = 'Paid. We are still telling the seller. Do not pay again. Keep your order number: TEST.';
  view.evidence.protocol.stage = 'payment-evidenced';
  await page.querySelector('button').fire('click');
  assert.ok(page.text.includes(view.evidence.next), page.text);
  assert.doesNotMatch(page.text, /delivery is paused|report a payment|to go on/i);
  assert.deepEqual(page.querySelectorAll('button').map(button => button.text), ['Re-check DACS steps']);
  view = closed;
  await page.querySelector('button').fire('click');
  assert.deepEqual(page.querySelectorAll('button'), []);
  assert.match(page.text, /save or print/i);
  assert.equal(closed.evidence.receipt.includedAt, new Date(includedAt).toISOString());
  for (const field of [hash, commitment, '7654321', new Date(includedAt).toLocaleString(), 'public Demos chain read', 'genesis ' + closed.terms.domain.chainIdentity]) {
    assert.ok(page.text.includes(field), field);
  }
  assert.doesNotMatch(page.text, /unbound|Invalid Date/);
  assert.doesNotMatch(page.text, /link works until|re-check DACS steps/i);
  assert.ok(requests.every(([, body]) => Object.keys(body).join() === 'token'));
  assert.equal(request.mock.callCount(), 0);
});

test('a live payment page distinguishes approval expiry from later checks', async t => {
  const document = fakeDocument(), window = Object.assign(new EventTarget(), { demos: { request: t.mock.fn() } });
  const location = { origin: 'https://example.invalid', pathname: '/portal/purchase/TEST', hash: '' };
  const sessionStorage = { getItem: () => 'saved', setItem() {} };
  for (const [key, value] of Object.entries({ document, Node, window, location, sessionStorage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const view = {
    id: 'TEST', status: 'broadcast_reported', poll: { deadlineReached: true }, linkExpiresAt: '2030-01-01T00:00:00.000Z',
    terms: { listing: { listingId: 'item', version: 1 }, seller: { claim: 'seller' }, buyer: { wallet: 'buyer' },
      price: { amount: '1', amountOs: '1000000000' }, network: 'testnet', rail: 'demos-native:DEM' },
    evidence: {},
  };
  t.mock.method(globalThis, 'fetch', async path => Response.json(path === '/portal/api/embedded-wallet/profile' ? { writes: 'off' } : view));
  await import('../public/portal/portal.js?live');
  await flush();
  const page = document.getElementById('flow');
  assert.ok(page.text.includes('Link deadline: ' + new Date(view.linkExpiresAt).toLocaleString()), page.text);
  assert.match(page.text, /You can check this payment but cannot approve it again/);
  assert.doesNotMatch(page.text, /Approvals end/i);
  assert.match(page.text, /pending/i);
  assert.doesNotMatch(page.text, /no longer opens|clients that support/i);
  view.status = 'settled_verified';
  for (const stage of ['delivery-rejected', 'service-failed', 'delivery-ready']) {
    view.evidence = { receipt: { txHash: hash }, protocol: { stage, layers: {} } };
    await page.querySelector('button').fire('click');
    assert.match(page.text, /link works until/i, stage);
    assert.doesNotMatch(page.text, /check a pending/i);
  }
  view.evidence.protocol.delivery = { report: { title: 'Saved' } };
  await page.querySelector('button').fire('click');
  assert.match(page.text, /check a pending/i);
});

test('a closed failed payment shows its saved transaction and payment evidence', async t => {
  const view = await closingResult(t, { paid: false });
  const document = fakeDocument(), window = Object.assign(new EventTarget(), { demos: { request: t.mock.fn() } });
  const location = { origin: 'https://example.invalid', pathname: '/portal/purchase/TEST', hash: '' };
  const sessionStorage = { getItem: () => 'saved', setItem() {} };
  for (const [key, value] of Object.entries({ document, Node, window, location, sessionStorage })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.mock.method(globalThis, 'fetch', async path => Response.json(path === '/portal/api/embedded-wallet/profile' ? { writes: 'off' } : view));
  await import('../public/portal/portal.js?failed');
  await flush();
  const page = document.getElementById('flow');
  assert.equal(view.evidence.receipt, null);
  assert.ok(page.text.includes('7654321'));
  assert.ok(page.text.includes(new Date(includedAt).toLocaleString()));
  assert.ok(page.text.includes(hash));
  assert.ok(page.text.includes(view.evidence.next));
  assert.match(page.text, /public Demos chain read/);
  assert.deepEqual(page.querySelectorAll('button'), []);
});
