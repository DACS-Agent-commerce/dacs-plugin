import assert from 'node:assert/strict';
import test from 'node:test';
import { OperationError } from '@kynesyslabs/dacs-client';
import { createPurchaseViewMapper } from '../../src/buyer-adapter.mjs';
import { FEE_CHANGED_OPEN_TEXT, FEE_CHANGED_TEXT, HEIGHT_REFUSED_OPEN_TEXT, HEIGHT_REFUSED_TEXT, KEPT, outcomeOf } from '../../src/outcomes.mjs';
import { PAYMENT_FEES_ROSE_TEXT } from '../../src/page.mjs';
import { walletBlockedText } from '../../src/purchase-gates.mjs';
import { PURCHASE_HANDOFF_TTL_MS } from '../../src/purchase-store.mjs';
import { sellerData, toToolResult, validDirectoryDiagnostic } from '../../src/seller-output.mjs';
import { createBuyerServer } from '../../src/server.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

const purchaseId = 'pur_' + 'q'.repeat(16);
const views = ['dacs_buy', 'dacs_purchase_status'];
const connect = (t, answer) => connectTools(t, createBuyerServer({
  buyer: { buy: answer, status: answer, resume: answer },
  directoryClient: { search: answer }, getListing: answer, projectListing: v => v,
}));

test('payment messages and status labels have separate approved texts', async t => {
  let view;
  const call = await connect(t, async () => view);
  for (const name of views) for (const message of [PAYMENT_FEES_ROSE_TEXT, KEPT]) {
    view = { purchaseId, outcome: { code: 'purchase_charge_cap' }, stage: 'agreement-anchored', message, labels: { status: message } };
    expectResult(await call(name, { purchaseId }), { ...view, labels: { status: sellerData(message) } });
  }
});

test('a blocked wallet names a reservation only for the payment step', async t => {
  const blockingPurchaseId = 'pur_' + 'b'.repeat(16);
  const outcome = { class: 'refused', code: 'purchase_wallet_blocked', retry: 'none', transportInvoked: false };
  let view;
  const call = await connect(t, async () => view);
  for (const name of views) for (const stage of ['anchor', 'payment']) for (const paying of [false, true]) {
    const text = walletBlockedText(blockingPurchaseId, stage, paying);
    if (paying) assert.ok(text.endsWith('No payment was signed or sent for this purchase. The fee for starting it was already spent.'));
    for (const message of [text, `${text} ${KEPT}`]) {
      view = { purchaseId, outcome, blockingPurchaseId, message };
      expectResult(await call(name, { purchaseId }), { ...view, message: paying || message === text ? message : sellerData(message) });
    }
  }
});

test('each live fee-change message matches the cause and the recorded ending', async t => {
  let view;
  const call = await connect(t, async () => view);
  for (const name of views) for (const status of ['order_recorded_never_paid', 'cancelled', 'expired', 'awaiting_approval']) {
    const ended = status !== 'awaiting_approval';
    const own = ended ? FEE_CHANGED_TEXT : FEE_CHANGED_OPEN_TEXT;
    for (const cause of ['paid_approval_stale', 'purchase_charge_cap', 'network']) {
      const outcome = { class: ended ? 'readback-only' : 'unknown', code: status, cause, retry: 'none', transportInvoked: null };
      for (const message of [FEE_CHANGED_TEXT, FEE_CHANGED_OPEN_TEXT, `${FEE_CHANGED_TEXT} ${KEPT}`, `${FEE_CHANGED_OPEN_TEXT} ${KEPT}`, own + '!']) {
        view = { purchaseId, stage: 'seller-committed', status, outcome, message };
        const raw = cause === 'paid_approval_stale' && (message === own || message === `${own} ${KEPT}`);
        expectResult(await call(name, { purchaseId }), { ...view, message: raw ? message : sellerData(message) });
      }
    }
  }
});

test('each live height-refusal message matches the cause and the recorded ending', async t => {
  let view;
  const call = await connect(t, async () => view);
  for (const name of views) for (const status of ['order_recorded_never_paid', 'cancelled', 'expired', 'awaiting_approval']) {
    const ended = status !== 'awaiting_approval';
    const own = ended ? HEIGHT_REFUSED_TEXT : HEIGHT_REFUSED_OPEN_TEXT;
    for (const cause of ['paid_approval_height', 'paid_approval_stale', 'purchase_charge_cap', 'network']) {
      const outcome = { class: ended ? 'readback-only' : 'unknown', code: status, cause, retry: 'none', transportInvoked: null };
      for (const message of [HEIGHT_REFUSED_TEXT, HEIGHT_REFUSED_OPEN_TEXT, `${HEIGHT_REFUSED_TEXT} ${KEPT}`, `${HEIGHT_REFUSED_OPEN_TEXT} ${KEPT}`, own + '!']) {
        view = { purchaseId, stage: 'seller-committed', status, outcome, message };
        const raw = cause === 'paid_approval_height' && (message === own || message === `${own} ${KEPT}`);
        expectResult(await call(name, { purchaseId }), { ...view, message: raw ? message : sellerData(message) });
      }
    }
  }
});

test('status shows retained delegation evidence and keeps the saved state without evidence', async t => {
  const now = 1_900_000_000_000, history = [{ type: 'created' }, { type: 'seller_request_sent' }];
  const operation = { id: purchaseId, status: 'agreement_pending', createdAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(), terms: { protocol: {}, domain: { chainIdentity: 'a'.repeat(64) } }, state: { protocol: { stage: 'identity' } } };
  const map = createPurchaseViewMapper({ readers: { history: () => history }, guard: { reapproval: () => null }, guards: { effectsStoppedReason: () => null },
    clock: { now: () => now }, handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, outcomeOf, heldStep: () => null });
  let current;
  const call = await connect(t, async () => map(operation, { clientResult: current }));
  const read = async (cls, code) => {
    const answer = await call('dacs_purchase_status', { purchaseId });
    const result = answer.structuredContent;
    assert.deepEqual(result.outcome, { class: cls, code, retry: 'none', transportInvoked: null });
    assert.equal(result.next, 'none');
    assert.equal(result.purchaseId, purchaseId);
    assert.doesNotMatch(answer.content[0].text, /private prose/);
    expectResult(answer, result);
  };
  for (const code of ['seller_delegation_expiring', 'seller_delegation_expired', 'seller_delegation_invalid']) {
    await read('unknown', 'purchase_in_progress');
    history.push({ type: 'seller_request_failed', data: { code } });
    if (code === 'seller_delegation_invalid') current = new OperationError(code, 'private prose');
    await read(current ? 'unknown' : 'readback-only', code);
    current = undefined;
    history.pop();
  }
  await read('unknown', 'purchase_in_progress');
});

test('unknown JSON member names stay with their values inside one envelope', async t => {
  const data = { ['__proto__']: { title: 'seller' }, constructor: 'seller' };
  const call = await connect(t, async () => ({ ...data, listings: [data], outcome: data }));
  const search = await call('dacs_search', {});
  expectResult(search, { extra: sellerData({ ...data, outcome: data }), listings: [{ extra: sellerData(data) }] });
  for (const name of views) expectResult(await call(name, { purchaseId }), { outcome: { extra: sellerData(data) } });
});

test('a Directory diagnosis has exactly its own code, cause and conditional HTTP status', async t => {
  const names = values => values.split(' ').map(value => 'directory_' + value);
  const codes = names('unavailable response_invalid response_too_large not_found listing_ambiguous list_oversize');
  const causes = names('timeout network_failed http_status redirect_refused content_type_invalid encoding_invalid json_invalid response_too_large list_oversize listing_not_found listing_ambiguous response_invalid');
  const origins = names('origin_required origin_refused'), originCauses = names('origin_required origin_invalid origin_mismatch');
  let error;
  const call = await connect(t, async () => { throw error; });
  for (const code of [...codes, ...origins]) for (const causeCode of [...causes, ...originCauses]) {
    const tuple = { code, causeCode, ...(causeCode === 'directory_http_status' && { status: 503 }) };
    const accepted = codes.includes(code) ? causes.includes(causeCode)
      : code === origins[0] ? causeCode === originCauses[0] : originCauses.slice(1).includes(causeCode);
    assert.equal(validDirectoryDiagnostic(tuple), accepted);
    error = Object.assign(Error(code), tuple);
    // A numeric status also marks a remote answer on the ordinary error path.
    const fallback = code === origins[0] && !tuple.status ? code : 'buyer_operation_refused';
    expectResult(await call('dacs_search', {}), accepted ? tuple : { code: fallback }, true);
  }
  const tuple = { code: codes[0], causeCode: causes[0] };
  let reads = 0;
  for (const bad of [Object.assign(Object.create(tuple), { a: 1, b: 2 }),
    { ...tuple, get code() { reads++; return tuple.code; } }, { ...tuple, [Symbol('extra')]: true },
    { ...tuple, causeCode: 'directory_http_status', status: 503, extra: true },
    { ...tuple, status: 503 }, { ...tuple, causeCode: 'directory_http_status' }, { ...tuple, causeCode: 'directory_http_status', status: 600 }]) {
    assert.equal(validDirectoryDiagnostic(bad), false);
    expectResult(toToolResult('dacs_search', bad, { isError: true }), { code: 'buyer_operation_refused' }, true);
  }
  assert.equal(reads, 0);
});
