// The shared purchase fixture sends the Agreement CREATE and hands out the payment.
// From there the page wallet, buyer's cancel, relay, journal and page routes are the app's own.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { pageWallet } = await import('./helpers/page-wallet.mjs');
const { nativePayloadDigest } = await import('../public/portal/embedded-wallet/sdk-provider.mjs');
const { newId } = await import('../src/util/ids.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

const CANCELLED = { cancelled: true, status: 'cancelled' };
const NO_SEND = { signatures: 0, confirmTx: 0, broadcastTx: 0, transfers: [] };
const CANCELS = 'devnet/cancelled-payments/';

async function open(t) {
  const send = globalThis.fetch;
  let page;
  t.after(() => {
    page?.close();
    globalThis.fetch = send;
  });
  // Synchronous journal writes can outlast the loopback server's keep-alive interval.
  globalThis.fetch = (input, init) => {
    if (typeof input !== 'string' || !input.startsWith('http://127.0.0.1:')) return send(input, init);
    const headers = new Headers(init?.headers);
    headers.set('connection', 'close');
    return send(input, { ...init, headers });
  };
  const world = await startToDeliveryWorld(t);
  page = await pageWallet(world);
  return { world, page, journal: world.h.app.services.clientJournal };
}

// The observers are cumulative, including across tabs. Count each payment from its own CREATE readback.
async function handout({ world, page }, key) {
  const prior = page.nodeCalls();
  const agreed = await world.agreed(key);
  const start = page.nodeCalls(), dialogs = page.dialogs(), signatures = page.signatures();
  const bindings = page.bindings().length, ledger = world.ledger();
  assert.deepEqual(start, { confirmTx: prior.confirmTx + 1, broadcastTx: prior.broadcastTx + 1 });
  const order = await world.payable(agreed);
  const { status, terms } = world.purchase(order).operation;
  assert.equal(status, 'payment_handoff');
  assert.equal(world.laneOf(order), 'unsigned');
  assert.ok(order.relay.capability);
  const { content } = order.payload;
  assert.ok(Number.isSafeInteger(content.timestamp) && content.timestamp > 0);
  const transfer = { nonce: content.nonce, to: content.to.toLowerCase(), amountOs: terms.price.amountOs,
    payloadDigest: await nativePayloadDigest(content) };
  assert.match(transfer.payloadDigest, /^[a-f0-9]{64}$/);
  const payer = JSON.stringify([terms.network, terms.domain.chainIdentity, world.buyer.wallet]);

  function observed() {
    const calls = page.nodeCalls(), current = world.ledger();
    assert.deepEqual(current.slice(0, ledger.length), ledger);
    return { dialogs: page.dialogs() - dialogs, bindings: page.bindings().slice(bindings),
      signatures: page.signatures() - signatures, confirmTx: calls.confirmTx - start.confirmTx,
      broadcastTx: calls.broadcastTx - start.broadcastTx, transfers: current.slice(ledger.length) };
  }
  return { order, transfer, payer, observed };
}

function transferAt(entry, field) {
  const { [field]: time, ...transfer } = entry;
  assert.equal(new Date(time).toISOString(), time);
  return transfer;
}

async function cancellations(journal) {
  return (await journal.entries()).filter(([key]) => key.startsWith(CANCELS))
    .map(([key, { transfers }]) => [key, transfers.map(entry => transferAt(entry, 'cancelledAt'))]);
}

async function readIndependently(journal) {
  const reader = openDurableWalletJournal({ path: journal.path, mode: 'open', expectedJournalId: journal.journalId });
  try { return await cancellations(reader); } finally { reader.close(); }
}

async function assertCancelled({ world, page }, { order, observed }, answer, dialogs) {
  const report = await page.report(order, answer);
  const view = await world.route(order, 'view');
  const effects = observed();
  assert.deepEqual(effects, { dialogs, bindings: [{ phase: 'bind', status: 403, error: 'relay_access_denied', transfer: null }], ...NO_SEND });
  assert.deepEqual([answer.success, answer.error.code], [false, 'relay_access_denied']);
  assert.deepEqual([report.status, world.status(order), view.status, view.body.status], ['cancelled', 'cancelled', 200, 'cancelled']);
}

test("a payment cancelled while the wallet's dialog is open is refused: the wallet signs no transaction and the node receives nothing", { timeout: 600_000 }, async t => {
  const app = await open(t), { world, page, journal } = app;
  const payment = await handout(app, 'first'), { order, payer, transfer, observed } = payment;
  let saved;
  const answer = await page.pay(order, { async approve() {
    assert.deepEqual(observed(), { dialogs: 1, bindings: [], ...NO_SEND });
    assert.equal(world.laneOf(order), 'unsigned');
    assert.deepEqual(await world.cancel(order), CANCELLED);
    saved = await readIndependently(journal);
    return true;
  } });
  await assertCancelled(app, payment, answer, 1);
  assert.deepEqual(saved, [[CANCELS + payer, [{ ...transfer, operationId: order.id }]]]);
});

test('a payment cancelled after the handoff and before the wallet starts is never signed or sent', { timeout: 600_000 }, async t => {
  const app = await open(t), { world, page } = app;
  const payment = await handout(app, 'first');
  assert.deepEqual(await world.cancel(payment.order), CANCELLED);
  const answer = await page.pay(payment.order);
  const { dialogs } = payment.observed();
  t.diagnostic(`Payment dialogs after cancellation: ${dialogs}`);
  assert.ok(dialogs === 0 || dialogs === 1);
  await assertCancelled(app, payment, answer, dialogs);
});

function grant(world, order) {
  const rows = world.h.app.db.prepare(`SELECT lane_stage, lease_hash, g.expires_at, r.operation_id AS capability
    FROM signed_relay_grants g LEFT JOIN relay_capabilities r USING (capability_hash)
    WHERE g.operation_id = ? AND g.kind = 'pay'`).all(order.id);
  assert.equal(rows.length, 1);
  return rows[0];
}

function signatureRequest(transfer, status, error) {
  return [{ phase: 'bind', status: 200, error: null, transfer: null }, { phase: 'signature', status, error, transfer }];
}

async function assertHeld(app, payment, status, saved) {
  const { world, journal } = app, { order, observed } = payment;
  const { status: http, body } = await world.route(order, 'view');
  assert.deepEqual([http, body.status, world.status(order), world.laneOf(order)], [200, status, status, 'signed']);
  assert.deepEqual(grant(world, order), saved.grant);
  assert.deepEqual(await cancellations(journal), saved.rows);
  assert.deepEqual(observed(), saved.effects);
}

// A poll can return the saved hash while the server is still reading it back. Join that same work.
async function readBack(world, order) {
  for (let poll = 0; poll < 30; poll++) {
    const result = await world.route(order, 'protocol/recheck');
    if (result.status !== 200 || !result.body.poll?.pending) return result;
  }
  assert.fail('the payment check is still pending');
}

async function checkAndPrepare(app, payment, status, saved) {
  const { world } = app, { order } = payment;
  await assertHeld(app, payment, status, saved);
  const recheck = await readBack(world, order);
  assert.deepEqual([recheck.status, recheck.body.error], [409, 'payment_recovery_uncertain']);
  await assertHeld(app, payment, status, saved);
  await assert.rejects(world.prepare('next'), { code: 'unresolved_payment', details: { operationId: order.id, status,
    openPaidOrders: [{ operationId: order.id, listingId: 'fixture-report', version: 1, payment: 'unknown', paidAt: null, txHash: null }] } });
  await assertHeld(app, payment, status, saved);
}

async function refusedAtSignature(app) {
  const { world, page, journal } = app;
  const payment = await handout(app, 'first'), { order, transfer, payer, observed } = payment;
  const otherId = newId('pur'), { content } = order.payload;
  const other = { ...transfer, payloadDigest: await nativePayloadDigest({ ...content, timestamp: content.timestamp + 1 }), operationId: otherId };
  assert.notEqual(otherId, order.id);
  assert.notEqual(other.payloadDigest, transfer.payloadDigest);
  const answer = await page.pay(order, { async approve() {
    assert.deepEqual(observed(), { dialogs: 1, bindings: [], ...NO_SEND });
    assert.deepEqual(await cancellations(journal), []);
    await journal.put(CANCELS + payer, { cancelledPayments: 'dacs-chatgpt-plugin/cancelled-native-payments/v2',
      transfers: [{ ...other, cancelledAt: new Date().toISOString() }] });
    return true;
  } });
  const effects = observed();
  assert.deepEqual(effects, { dialogs: 1, bindings: signatureRequest(transfer, 409, 'payment_cancelled'), ...NO_SEND });
  assert.equal(answer.success, false);
  assert.equal(answer.error.code, 'payment_cancelled');
  assert.doesNotMatch(answer.error.message, /purchase was cancelled/i);
  const { refusals } = await journal.get('devnet/refused-transfers/' + payer);
  assert.deepEqual(refusals.map(entry => transferAt(entry, 'refusedAt')), [{ ...transfer, gate: 'signature' }]);
  const held = grant(world, order);
  assert.deepEqual([held.lane_stage, held.lease_hash, held.capability], ['signed', null, order.id]);
  assert.ok(held.expires_at > 0);
  const report = await page.report(order, answer);
  assert.deepEqual({ status: report.status, verification: report.verification, events: world.events(order, 'handoff_refused') },
    { status: 'payment_handoff', verification: null, events: [{ reason: 'payment_terms_cancelled', gate: 'signature' }] });
  await checkAndPrepare(app, payment, 'payment_handoff', { grant: held, rows: [[CANCELS + payer, [other]]], effects });
  return { payment, other, effects };
}

test("a payment refused for another purchase's cancelled terms stays open through report and recheck", { timeout: 900_000 }, async t => {
  await refusedAtSignature(await open(t));
});

test('a recorded signature lease holds the payment through report, recheck and an explicit cancel', { timeout: 900_000 }, async t => {
  const app = await open(t), { world, page } = app;
  const payment = await handout(app, 'first'), { order, transfer, observed } = payment;
  const answer = await page.pay(order, { stopAfter: 'signature' });
  const effects = observed();
  assert.deepEqual(effects, { dialogs: 1, bindings: signatureRequest(transfer, 200, null), ...NO_SEND });
  assert.equal(answer.success, false);
  const held = grant(world, order);
  assert.match(held.lease_hash, /^[a-f0-9]{64}$/);
  assert.ok(held.expires_at > 0);
  assert.equal(held.capability, order.id);
  const saved = { grant: held, rows: [], effects };
  assert.equal((await page.report(order, answer)).status, 'payment_uncertain');
  await checkAndPrepare(app, payment, 'payment_uncertain', saved);
  const cancel = await world.cancelTool(order);
  assert.deepEqual([cancel.cancelled, cancel.status], [false, 'payment_uncertain']);
  assert.equal(cancel.text, `Not cancelled: the wallet may already have started signing or sending this payment, so it may be on its way. ${order.id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`);
  await assertHeld(app, payment, 'payment_uncertain', saved);
  assert.deepEqual(await world.cancelTool(order), cancel);
  assert.deepEqual(world.events(order, 'cancelled'), []);
  await assert.rejects(world.prepare('next'), { code: 'unresolved_payment', details: { operationId: order.id, status: 'payment_uncertain',
    openPaidOrders: [{ operationId: order.id, listingId: 'fixture-report', version: 1, payment: 'unknown', paidAt: null, txHash: null }] } });
  await assertHeld(app, payment, 'payment_uncertain', saved);
});

async function payOnce({ world, page }, { order, observed, transfer }) {
  const answer = await page.pay(order);
  assert.equal(answer.success, true, answer.error?.message);
  const { hash } = answer.data;
  const { bindings, ...sent } = observed();
  assert.deepEqual(bindings.slice(0, 2), signatureRequest(transfer, 200, null));
  assert.deepEqual(bindings.filter(({ phase }) => phase === 'broadcast').map(({ status }) => status), [200]);
  assert.deepEqual(sent, { dialogs: 1, signatures: 1, confirmTx: 1, broadcastTx: 1,
    transfers: [{ hash, from: world.buyer.wallet, to: transfer.to, amount: transfer.amountOs, nonce: transfer.nonce }] });
  const report = await page.report(order, answer);
  assert.equal(report.status, report.poll?.pending ? 'broadcast_reported' : 'settled_verified');
  assert.equal(world.coordinates(order).reportedTxHash, hash);
  // The report settles the payment itself unless its readback is still pending.
  const settled = report.status === 'settled_verified' ? await world.route(order, 'view') : await readBack(world, order);
  assert.deepEqual([settled.status, settled.body.status], [200, 'settled_verified']);
  assert.equal(world.coordinates(order).observation.observation.txHash, hash);
  assert.equal(world.events(order, 'settled_verified').length, 1);
  assert.deepEqual(observed(), { bindings, ...sent });
}

test('with purchases on in the test server, one purchase goes from approval to exactly one broadcast, also after a reload and with a second tab', { timeout: 600_000 }, async t => {
  const app = await open(t), { page } = app;
  const payment = await handout(app, 'first');
  await payOnce(app, payment);
  const sent = payment.observed();
  for (const session of [await page.reload(), await page.openTab()]) {
    const answer = await page.pay(payment.order, { session });
    assert.equal(answer.success, false);
    assert.deepEqual(payment.observed(), sent);
  }
});
