// A payment that is not proven is shown as unknown, never as not paid, and a status read signs, sends and saves nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { OperationError } = await import('../src/operations.mjs');
const { VERIFY_OUTCOMES, decodeSellerDataEnvelope } = await import('../src/mcp/seller-content.mjs');
const { PAYMENT_OPEN_STATUSES, paymentStatusText } = await import('../src/sdk/purchase-refusals.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { openPurchase, releaseWorld, strandedAgreement, wireCounts } = await import('./helpers/stranded-agreement.mjs');

const UNKNOWN = 'Payment status: unknown. Do not pay again.', CANCEL = ' You can ask to cancel; the cancel checks the wallet once more.';
const textFor = status => UNKNOWN + (status === 'broadcast_reported' ? '' : CANCEL);
const refusal = (code, details) => new OperationError(code, `TEST ${code}`, details);

async function openWorld(t) {
  const w = await releaseWorld(t), buyer = await w.linkBuyer();
  await w.nextPrepare(buyer); // opens the buyer's session
  return { w, buyer };
}
async function purchaseAt(w, buyer, status) {
  const purchase = await openPurchase(w, buyer);
  w.h.app.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, purchase.operationId);
  return purchase;
}
async function read(w, buyer, { operationId }, name = 'verify_deal') {
  const { content, structuredContent, isError } = await toolRaw(w.h, buyer.user, name, { operationId });
  return { isError: isError === true, text: content.map(part => part.text).join('\n'), out: structuredContent };
}

test('a payment that is not proven is shown as unknown, never as not paid or failed, and the answer says not to pay again', async t => {
  const { w, buyer } = await openWorld(t);
  for (const status of PAYMENT_OPEN_STATUSES) {
    const purchase = await purchaseAt(w, buyer, status);
    for (const failure of [null, refusal('chain_unavailable'), refusal('a_code_of_a_later_client')]) {
      w.faults.verify = failure && (() => { throw failure; });
      const { isError, text, out = {} } = await read(w, buyer, purchase), { outcome, reason } = out.verification ?? {};
      assert.deepEqual([isError, out.status, outcome], [false, status, 'readback_only'], text);
      if (failure) assert.equal(decodeSellerDataEnvelope(reason), failure.code);
      assert.ok(text.includes(`${status}. ${textFor(status)}`), text);
      assert.doesNotMatch(text, /not paid|failed|not sent|\(readback_only\)/i);
    }
  }
  for (const outcome of ['no_transaction_reported', 'hash_required', 'not_broadcast']) assert.ok(VERIFY_OUTCOMES.has(outcome), outcome);
  assert.ok(VERIFY_OUTCOMES.has('payment_to_check'));
  for (const outcome of VERIFY_OUTCOMES) {
    if (outcome === 'payment_to_check') {
      for (const status of [...PAYMENT_OPEN_STATUSES, 'cancelled']) {
        assert.equal(paymentStatusText({ status, outcome }), 'A payment was found for this purchase and needs to be checked. Do not pay again.');
      }
      continue;
    }
    for (const status of PAYMENT_OPEN_STATUSES) assert.equal(paymentStatusText({ status, outcome }), outcome === 'verified' ? null : textFor(status), `${status} ${outcome}`);
    for (const status of ['agreement_pending', 'approved', 'settled_verified', 'payment_failed', 'payment_mismatch', 'cancelled']) assert.equal(paymentStatusText({ status, outcome }), null, `${status} ${outcome}`);
  }
});

test('a status read signs, sends and writes nothing, and when it cannot be made the answer is unknown', async t => {
  const { w, buyer } = await openWorld(t), stranded = await strandedAgreement(w, buyer), paying = await purchaseAt(w, buyer, 'payment_handoff');
  const purchases = [stranded, paying, await purchaseAt(w, buyer, 'payment_uncertain'), await purchaseAt(w, buyer, 'cancelled')];
  const before = [await w.saved(), wireCounts(w)], asked = [...w.asked];
  for (const purchase of purchases) for (const name of ['get_purchase_status', 'verify_deal']) assert.equal((await read(w, buyer, purchase, name)).isError, false, name);

  w.faults.verify = () => { throw refusal('chain_unavailable'); };
  assert.ok((await read(w, buyer, paying)).text.includes(UNKNOWN));
  const first = async (failure, purchase = paying) => {
    w.faults.verify = () => { throw failure; };
    const { isError, text } = await read(w, buyer, purchase);
    assert.equal(isError, true, text);
    assert.doesNotMatch(text, /unknown/i);
    return JSON.parse(text).error;
  };
  for (const code of ['not_found', 'invalid_state', 'invalid_tx_hash', 'hash_conflict', 'buyer_access_closed']) assert.equal(await first(refusal(code)), code);
  assert.equal(await first(refusal('stop_check_failed', { suspensionWriteError: true })), 'stop_check_failed');
  assert.notEqual(await first(new Error('TEST a fault of the server')), undefined);
  assert.equal(await first(refusal('chain_unavailable'), stranded), 'chain_unavailable', 'a purchase without an open payment gives the first error');
  w.faults.status = () => { throw refusal('stored_read_failed'); };
  assert.equal(await first(refusal('chain_unavailable')), 'chain_unavailable', 'the first error, not that of the stored read');
  assert.deepEqual([await w.saved(), wireCounts(w)], before);
  assert.deepEqual(w.asked, asked);
});
