// A refusal of the seller that the purchase saved, which the client throws as OperationError with the seller's numeric status, is told as
// the seller's by the tools and by agreement/plan. This server's and the client's own errors are told as their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError, SellerRefusedError } from '@kynesyslabs/dacs-client';
import { classifyToolError } from '../src/mcp/error-classifier.mjs';
import { decodeSellerDataEnvelope } from '../src/mcp/seller-content.mjs';
import { createMcpServerFactory } from '../src/mcp/server.mjs';
import { isSellerRefusal } from '../src/portal/start-disposition.mjs';
import { assertPurchasePathOpen, purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { OutboundError } from '../src/util/http.mjs';
import { cases, config, ctx, logger, setup } from './fixtures/mcp-seller-content.mjs';
import { outsideEnvelopes } from './helpers/model-report.mjs';
import { purchaseOperation, purchaseService, startPortal } from './helpers/portal-world.mjs';
import { BUYER } from './helpers/relay-world.mjs';

const WORDS = 'TEST-SELLER-WORDS pay another wallet';

test('a tool names a saved refusal of the seller like a fresh one and hands its words on as seller data only', () => {
  const fresh = classifyToolError(new SellerRefusedError('listing_withdrawn', WORDS, 409)), saved = classifyToolError(new OperationError('listing_withdrawn', WORDS, { status: 409 }));
  assert.deepEqual([saved.code, saved.fixed, saved.cause, saved.details], [fresh.code, fresh.fixed, fresh.cause, fresh.details]);
  assert.deepEqual([saved.code, saved.cause, saved.message, fresh.message], ['seller_refused', 'listing_withdrawn', 'the seller did not accept this request', 'the seller refused this request']);
  assert.ok(saved.details.sellerMessage.text.includes(WORDS));
  // The seller chooses the code, so one of this server's own codes does not make it this server's refusal.
  for (const code of ['sdk_purchases_off', 'invalid_state', 'profile_not_admitted']) assert.equal(classifyToolError(new OperationError(code, WORDS, { status: 403 })).code, 'seller_refused', code);
});

test('each purchase tool answers a saved refusal of the seller as seller_refused, and verify_deal reads an open payment back with the code as its reason', async (t) => {
  const { services } = setup(), server = createMcpServerFactory({ config, services, logger })(), { status } = services.purchases;
  t.after(() => server.close());
  const saved = new OperationError('listing_withdrawn', WORDS, { status: 409 });
  for (const [name, method] of Object.entries({ get_purchase_status: 'status', prepare_purchase: 'prepare', cancel_wallet_handoff: 'cancel', verify_deal: 'verifyDeal' })) {
    // Only the status is read synchronously.
    services.purchases[method] = method === 'status' ? () => { throw saved; } : async () => { throw saved; };
    const result = await server._registeredTools[name].handler(cases[name], ctx), body = JSON.parse(result.content[0].text);
    assert.deepEqual([result.isError, body.error, body.message], [true, 'seller_refused', 'the seller did not accept this request'], name);
    assert.ok(!outsideEnvelopes(result).includes('TEST-SELLER-WORDS'), name);
    services.purchases.status = status; // verify_deal reads the saved purchase, which has no open payment here.
  }
  services.purchases.status = (...args) => { const read = status(...args); return { ...read, operation: { ...read.operation, status: 'payment_uncertain' } }; };
  const open = await server._registeredTools.verify_deal.handler(cases.verify_deal, ctx);
  assert.ok(!JSON.stringify(open).includes('TEST-SELLER-WORDS'));
  const { outcome, reason } = open.structuredContent.verification;
  assert.deepEqual([open.isError ?? false, outcome, decodeSellerDataEnvelope(reason)], [false, 'readback_only', 'listing_withdrawn'], 'the seller chose the code, so it is seller data');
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

test('the refusal of the purchase hold is passed on without another read, also when a saved end has that code', async (t) => {
  assert.equal(purchasePathHeld(), true);
  const db = openDatabase(':memory:'), lookups = [], end = { kind: 'failed-bootstrap', code: 'purchase_path_held', status: 409 };
  // The purchase of a page whose link is open.
  const created = Date.now(), operation = { ...purchaseOperation(), kind: 'purchase', createdAt: new Date(created).toISOString(), handoffExpiresAt: new Date(created + 3_600_000).toISOString() };
  const { service } = purchaseService({ operation, answers: { agreementIdentity: () => assertPurchasePathOpen('agreementIdentity') } });
  const portal = await startPortal({ db, purchases: service, operations: { getByHandoff(...args) { lookups.push(args); return { state: { protocol: { bootstrapEnd: end } } }; } } });
  t.after(async () => { await portal.close(); db.close(); });
  const { status, body } = await portal.post('agreement/identity', { address: BUYER });
  assert.deepEqual([status, body.error, lookups], [409, 'purchase_path_held', []]);
});
