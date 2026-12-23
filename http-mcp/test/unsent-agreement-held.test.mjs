// While the purchase hold is closed nothing is freed, ended, signed or sent, and a status read changes nothing at any time.
// This file's own load hook opens `prepare` alone, and only while `prepareOpen(true)` stands; every other action keeps the hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const EDITS = new Map([['../src/sdk/purchase-hold.mjs', ['export function assertPurchasePathOpen() {\n  if (PURCHASE_PATH_HELD)',
  "export function assertPurchasePathOpen(name) {\n  if (PURCHASE_PATH_HELD && !(name === 'prepare' && globalThis.TEST_prepareOpen))"]],
['../src/sdk/switch-on.mjs', ['    assertPurchasePathOpen();\n', '    assertPurchasePathOpen(name);\n']]].map(([file, edit]) => [new URL(file, import.meta.url).href, edit]));
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context), edit = EDITS.get(url);
    if (!edit) return loaded;
    const parts = String(loaded.source).split(edit[0]);
    assert.equal(parts.length, 2, `${url} asks for the open path once`);
    return { ...loaded, source: parts.join(edit[1]) };
  },
});
const prepareOpen = value => { globalThis.TEST_prepareOpen = value; };

const { purchasePathHeld } = await import('../src/sdk/purchase-hold.mjs');
const { OperationError } = await import('../src/operations.mjs');
const { VERIFY_OUTCOMES, decodeSellerDataEnvelope } = await import('../src/mcp/seller-content.mjs');
const { PAYMENT_OPEN_STATUSES, paymentStatusText } = await import('../src/sdk/purchase-refusals.mjs');
const { releaseUnsentAgreement } = await import('../src/sdk/unsent-agreement.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { openPurchase, releaseWorld, strandedAgreement, wireCounts } = await import('./helpers/stranded-agreement.mjs');

const UNKNOWN = 'Payment status: unknown. Do not pay again.', CANCEL = ' You can ask to cancel; the cancel checks the wallet once more.';
const textFor = status => UNKNOWN + (status === 'broadcast_reported' ? '' : CANCEL);
const refusal = (code, details) => new OperationError(code, `TEST ${code}`, details);

async function heldWorld(t) {
  assert.equal(purchasePathHeld(), true, 'the shipped hold stands');
  prepareOpen(true);
  t.after(() => prepareOpen(false));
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

test('with the purchase hold closed cancel and prepare reach no release call, journal or wallet, also when prepare alone is open', async t => {
  const { w, buyer } = await heldWorld(t), held = { code: 'purchase_path_held' }, { accountId, wallet } = buyer;
  const stranded = await strandedAgreement(w, buyer, { held: true }), plan = await stranded.plan(), before = wireCounts(w);
  w.end(buyer, stranded, 'cancelled');
  await assert.rejects(w.cancel(buyer, stranded), held);
  assert.equal(await w.nextPrepare(buyer), undefined, 'prepare alone is open, and its answer has no release');
  prepareOpen(false);
  const saved = await w.saved();
  await assert.rejects(w.cancel(buyer, stranded), held);
  await assert.rejects(w.nextPrepare(buyer), held);
  assert.equal(await w.saved(), saved);
  assert.deepEqual([w.asked, await stranded.plan(), wireCounts(w)], [[], plan, before]);

  const calls = [], counted = name => new Proxy(() => {}, { get: (_target, member) => { calls.push(`${name}.${String(member)}`); }, apply: () => { calls.push(name); } });
  const parts = Object.fromEntries(['act', 'end', 'delivery', 'ops'].map(name => [name, counted(name)]));
  assert.equal(await releaseUnsentAgreement({ ...parts, accountId, wallet, now: Date.now, pathHeld: () => true }), null);
  assert.deepEqual(calls, []);

  const ranOut = await openPurchase(w, buyer, { expiresAt: Date.now() - 1 }), rows = await w.saved();
  const post = async (action, body) => {
    const response = await fetch(`${w.h.origin}/portal/api/purchase/${ranOut.operationId}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: ranOut.token, ...body }) });
    return { ok: response.ok, ...await response.json() };
  };
  const declined = await post('decline', { page: 'agreement' }), page = await post('view');
  assert.deepEqual([declined.ok, declined.error], [false, 'purchase_path_held']);
  assert.deepEqual([page.ok, page.status, page.canDecline, page.ended, page.walletRelease], [true, 'expired', undefined, undefined, undefined], 'the page shows the client\'s status read');
  assert.equal(await w.saved(), rows, 'and saves no expiry');
});

test('a payment that is not proven is shown as unknown, never as not paid or failed, and the answer says not to pay again', async t => {
  const { w, buyer } = await heldWorld(t);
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
  for (const outcome of VERIFY_OUTCOMES) {
    for (const status of PAYMENT_OPEN_STATUSES) assert.equal(paymentStatusText({ status, outcome }), outcome === 'verified' ? null : textFor(status), `${status} ${outcome}`);
    for (const status of ['agreement_pending', 'approved', 'settled_verified', 'payment_failed', 'payment_mismatch', 'cancelled']) assert.equal(paymentStatusText({ status, outcome }), null, `${status} ${outcome}`);
  }
});

test('a status read signs, sends and writes nothing, and when it cannot be made the answer is unknown', async t => {
  const { w, buyer } = await heldWorld(t), stranded = await strandedAgreement(w, buyer, { held: true }), paying = await purchaseAt(w, buyer, 'payment_handoff');
  const purchases = [stranded, paying, await purchaseAt(w, buyer, 'payment_uncertain'), await purchaseAt(w, buyer, 'cancelled')];
  const before = [await w.saved(), wireCounts(w)];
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
  assert.deepEqual(w.asked, []);
});
