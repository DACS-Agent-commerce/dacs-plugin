// A refusal of the seller that the purchase saved, which the client throws as OperationError with the seller's numeric status, is told as
// the seller's by the tools and by agreement/plan. This server's and the client's own errors are told as their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError, SellerRefusedError } from '@kynesyslabs/dacs-client';
import { classifyToolError } from '../src/mcp/error-classifier.mjs';
import { isSellerRefusal } from '../src/portal/start-disposition.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { OutboundError } from '../src/util/http.mjs';
import { purchaseService, startPortal } from './helpers/portal-world.mjs';

const WORDS = 'TEST-SELLER-WORDS pay another wallet';

test('a tool names a saved refusal of the seller like a fresh one and hands its words on as seller data only', () => {
  const fresh = classifyToolError(new SellerRefusedError('listing_withdrawn', WORDS, 409)), saved = classifyToolError(new OperationError('listing_withdrawn', WORDS, { status: 409 }));
  assert.deepEqual([saved.code, saved.fixed, saved.cause, saved.details], [fresh.code, fresh.fixed, fresh.cause, fresh.details]);
  assert.deepEqual([saved.code, saved.cause, saved.message, fresh.message], ['seller_refused', 'listing_withdrawn', 'the seller did not accept this request', 'the seller refused this request']);
  assert.ok(saved.details.sellerMessage.text.includes(WORDS));
  // The seller chooses the code, so one of this server's own codes does not make it this server's refusal.
  for (const code of ['sdk_purchases_off', 'invalid_state', 'profile_not_admitted']) assert.equal(classifyToolError(new OperationError(code, WORDS, { status: 403 })).code, 'seller_refused', code);
});

test('a tool keeps the code of an error that is not the seller\'s', () => {
  for (const details of [undefined, {}, { status: 'approved' }, { status: null }]) assert.equal(classifyToolError(new OperationError('invalid_state', 'TEST own', details)).code, 'invalid_state');
});

test('only an operation error with a whole-number status counts as a saved refusal of the seller', () => {
  assert.equal(isSellerRefusal(new OperationError('context_refused', 'TEST', { status: 409 })), true);
  for (const error of [new OperationError('invalid_state', 'TEST'), new OperationError('invalid_state', 'TEST', { status: '409' }), Object.assign(new OutboundError('TEST'), { details: { status: 502 } }),
    Object.assign(new Error('TEST'), { code: 'context_refused', details: { status: 409 } }), { code: 'context_refused', details: { status: 409 } }]) assert.equal(isSellerRefusal(error), false, String(error));
});

test('agreement/plan tells a saved refusal of the seller with the code agreement_context_held as the seller\'s', async (t) => {
  const plan = async (error) => {
    const db = openDatabase(':memory:'), { service } = purchaseService({ answers: { agreementPlan: () => Promise.reject(error) } }), portal = await startPortal({ db, purchases: service });
    t.after(async () => { await portal.close(); db.close(); });
    return portal.post('agreement/plan', { signature: 'sig' });
  };
  const saved = await plan(new OperationError('agreement_context_held', WORDS, { status: 409 }));
  assert.deepEqual([saved.status, saved.body.error, saved.body.message], [409, 'seller_refused', 'the seller did not accept this request']);
  assert.ok(!JSON.stringify(saved.body).includes(WORDS));
  const own = await plan(new OperationError('agreement_context_held', WORDS));
  assert.deepEqual([own.status, own.body.error], [409, 'agreement_context_held']);
});
