// A handed-out payment whose wallet reports another transaction's hash together with a wallet error keeps that hash as
// evidence only, through the enabled app and POST /portal/api/purchase/:id/report.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { buyerRequests, fee } = await import('./helpers/signed-relay-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

const LIMIT = { timeout: 180_000 };
const OTHER_CASES = ['not-found', 'pending', 'other-nonce'];

const answered = (response) => Response.json({ result: 200, response, require_reply: false, extra: null });
const notFound = () => Response.json({ result: 400, response: 'error' });

function otherPaymentTx(w, order) {
  const { wallet } = w.buyer.user;
  const { signTx } = buyerRequests({ wallet: () => wallet, clock: { now: () => Date.now() }, origin: () => w.h.origin, publicOrigin: w.h.config.publicOrigin });
  const { from, to, amount } = order.content;
  const edit = (type, operation, account, value) => ({ type, operation, isRollback: false, account, txhash: '', amount: value });
  return signTx({
    ...order.content,
    nonce: order.content.nonce + 1,
    transaction_fee: fee(),
    reference_block: 42,
    from_ed25519_address: from,
    gcr_edits: [edit('balance', 'remove', from, amount), edit('balance', 'add', to, amount), edit('balance', 'remove', from, 1), edit('nonce', 'add', from, 1)],
  });
}

// Wraps the world's node double so `otherTx.hash` answers as `kind` while the payment's own hash follows the base node.
function scriptOtherHash(w, otherTx, kind) {
  const baseFetch = w.node.fetch;
  w.node.fetch = async (input, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const call = body?.params?.[0];
    const message = call?.message;
    const data = call?.data;
    if (message === 'getTransactionStatus' && data?.hash === otherTx.hash) {
      w.node.calls.push(message);
      if (kind === 'not-found') return answered({ state: 'unknown' });
      if (kind === 'pending') return answered({ state: 'pending' });
      return answered({ state: 'included', blockNumber: 1 });
    }
    if (message === 'getTxByHash' && data?.hash === otherTx.hash) {
      w.node.calls.push(message);
      if (kind === 'not-found') return notFound();
      if (kind === 'pending') return answered({ ...otherTx, status: 'pending', blockNumber: null });
      return answered({ ...otherTx, status: 'confirmed', blockNumber: 1 });
    }
    if (kind === 'other-nonce' && message === 'getBlockByNumber' && data?.blockNumber === 1) {
      const response = await baseFetch(input, init);
      const body = await response.json();
      const ordered = body?.response?.content?.ordered_transactions;
      if (Array.isArray(ordered) && !ordered.includes(otherTx.hash)) ordered.push(otherTx.hash);
      return Response.json(body);
    }
    return baseFetch(input, init);
  };
}

function walletErrorText(order, hash) {
  return `Payment outcome unknown: the wallet may have sent transaction ${hash}. It was not retried. Do not start another payment. Keep your order number: ${order.id}.`;
}

async function setupOtherHash(t, kind) {
  const w = await declinedPaymentWorld(t);
  const order = await w.handedOut(`other-${kind}`);
  const otherTx = otherPaymentTx(w, order);
  scriptOtherHash(w, otherTx, kind);
  return { w, order, otherTx };
}

function reportBody(order, hash) {
  return { token: order.token, txHash: hash, walletError: walletErrorText(order, hash), walletErrorCode: 'outcome_unknown' };
}

function hasDeliveryStarted(w, order) {
  return w.h.app.services.ops.history(order.id).some(({ type }) => /delivery_started|delivered|fulfilled/.test(type));
}

function recordMentionsHash(w, order, hash, statusOut) {
  const events = w.h.app.services.ops.history(order.id);
  const inEvents = events.some(({ data }) => JSON.stringify(data).includes(hash));
  const inReports = w.h.app.db.prepare('SELECT tx_hash, wallet_error FROM purchase_wallet_reports WHERE operation_id = ?').all(order.id)
    .some((row) => row.tx_hash === hash || (row.wallet_error ?? '').includes(hash));
  const inStatus = (statusOut.history ?? []).some(({ data }) => JSON.stringify(data).includes(hash));
  return { inEvents, inReports, inStatus };
}

function assertNotPaid(body, label) {
  assert.notEqual(body.status, 'settled_verified', `${label}: status`);
  assert.notEqual(body.verification?.outcome, 'verified', `${label}: verification.outcome`);
  assert.equal(body.settlement ?? null, null, `${label}: settlement`);
}

for (const kind of OTHER_CASES) {
  test(`other payment hash (${kind}): never confirmed as paid before or after restart`, LIMIT, async (t) => {
    const { w, order, otherTx } = await setupOtherHash(t, kind);

    const reported = await postJson(w.h, `/portal/api/purchase/${order.id}/report`, reportBody(order, otherTx.hash));
    assert.equal(reported.status, 200, JSON.stringify(reported.body));
    assertNotPaid(reported.body, 'report');
    assert.equal(w.coordinates(order).verifiedAt, null);
    assert.equal(hasDeliveryStarted(w, order), false);

    const rechecked = await w.recheck(order);
    assertNotPaid(rechecked, 'recheck');

    const status = await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: order.id });
    assert.equal(status.isError, undefined, JSON.stringify(status.content));
    assertNotPaid(status.structuredContent, 'get_purchase_status');
    const seen = recordMentionsHash(w, order, otherTx.hash, status.structuredContent);
    assert.equal(seen.inEvents || seen.inReports, true, `reported hash stays readable: ${JSON.stringify(seen)}`);
    assert.equal(seen.inStatus, true, 'reported hash stays readable in status history');

    const verified = await toolRaw(w.h, w.buyer.user, 'verify_deal', { operationId: order.id });
    assert.equal(verified.isError, undefined, JSON.stringify(verified.content));
    assertNotPaid(verified.structuredContent, 'verify_deal');

    assert.equal(w.coordinates(order).verifiedAt, null);
    assert.equal(hasDeliveryStarted(w, order), false);

    await w.restart();
    scriptOtherHash(w, otherTx, kind);

    const reportAfter = await postJson(w.h, `/portal/api/purchase/${order.id}/report`, reportBody(order, otherTx.hash));
    assert.equal(reportAfter.status, 200, JSON.stringify(reportAfter.body));
    assertNotPaid(reportAfter.body, 'report after restart');
    assert.equal(reportAfter.body.walletReports.some((row) => row.txHash === otherTx.hash), true, 'report stays in walletReports after restart');

    const recheckAfter = await w.recheck(order);
    assertNotPaid(recheckAfter, 'recheck after restart');

    const statusAfter = await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: order.id });
    assert.equal(statusAfter.isError, undefined, JSON.stringify(statusAfter.content));
    assertNotPaid(statusAfter.structuredContent, 'get_purchase_status after restart');
    const seenAfter = recordMentionsHash(w, order, otherTx.hash, statusAfter.structuredContent);
    assert.equal(seenAfter.inReports, true, 'report stays readable in purchase_wallet_reports after restart');
    assert.equal(seenAfter.inStatus, true, 'reported hash stays readable in status history after restart');

    const verifyAfter = await toolRaw(w.h, w.buyer.user, 'verify_deal', { operationId: order.id });
    assert.equal(verifyAfter.isError, undefined, JSON.stringify(verifyAfter.content));
    assertNotPaid(verifyAfter.structuredContent, 'verify_deal after restart');

    assert.equal(w.coordinates(order).verifiedAt, null);
    assert.equal(hasDeliveryStarted(w, order), false);
  });
}
