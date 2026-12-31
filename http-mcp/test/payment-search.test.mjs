// Owner-only ChatGPT payment search after the 7-day link ends.
// Single input (purchase ID only), no txHash, fixed answers, never opens a
// wallet, never reopens a purchase, believes found payments only on client proof,
// and stays unreachable while PURCHASE_PATH_HELD is true.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as client from '@kynesyslabs/dacs-client';
import { SCOPES } from '../src/auth/scopes.mjs';
import {
  PAYMENT_SEARCH_ANSWERS,
  PAYMENT_SEARCH_TOOL,
  SEND_FOUND_PAYMENT_CLAIM,
  classifyPaymentSearchResult,
  createPaymentSearchHandler,
  isPaymentSearchEnabled,
  paymentSearchInputSchema,
  registerPaymentSearchTool,
} from '../src/mcp/payment-search.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';

const PUR_ID = 'pur_0123456789abcdef';
const TX_HASH = 'd'.repeat(64);
const OWNER = { id: 'acct_owner' };

function makePrincipal(allowed = OWNER) {
  return (_ctx, scope) => {
    if (scope !== SCOPES.PURCHASES_WRITE) return { denied: { isError: true, content: [{ type: 'text', text: 'wrong scope' }] } };
    if (!allowed) return { denied: { isError: true, content: [{ type: 'text', text: 'denied' }], _meta: { 'mcp/www_authenticate': ['Bearer'] } } };
    return { account: allowed };
  };
}

function makeFakeServer() {
  const registered = new Map();
  return {
    registered,
    registerTool(name, spec, handler) {
      registered.set(name, { spec, handler });
    },
  };
}

test('payment search stays switched off and unreachable while PURCHASE_PATH_HELD is true', () => {
  assert.equal(purchasePathHeld(), true);
  assert.equal(SEND_FOUND_PAYMENT_CLAIM, false);
  // An SDK without the name counts as one where it is off.
  assert.equal(client.SEND_FOUND_PAYMENT_CLAIM ?? false, SEND_FOUND_PAYMENT_CLAIM);
  assert.equal(isPaymentSearchEnabled({ sdkPurchases: 'on', twoSidedPaymentSearch: true }), false);
  assert.equal(isPaymentSearchEnabled({ sdkPurchases: 'on', twoSidedPaymentSearch: true }, { held: false }), true);
  assert.equal(isPaymentSearchEnabled({ sdkPurchases: 'on', twoSidedPaymentSearch: false }, { held: false }), false);
  assert.equal(isPaymentSearchEnabled({ sdkPurchases: 'off', twoSidedPaymentSearch: true }, { held: false }), false);

  const server = makeFakeServer();
  const added = registerPaymentSearchTool(server, {
    config: { sdkPurchases: 'on', twoSidedPaymentSearch: true },
    services: {},
    principal: makePrincipal(),
    guard: (_name, fn) => fn,
    oauth: (scope) => [{ type: 'oauth2', scopes: [scope] }],
  });
  assert.equal(added, false);
  assert.equal(server.registered.size, 0);
});

test('the payment search input schema accepts purchase ID only and rejects txHash or extra fields', () => {
  assert.equal(paymentSearchInputSchema.safeParse({ operationId: PUR_ID }).success, true);
  assert.equal(paymentSearchInputSchema.safeParse({ operationId: PUR_ID, txHash: TX_HASH }).success, false);
  assert.equal(paymentSearchInputSchema.safeParse({ operationId: PUR_ID, token: 'secret' }).success, false);
  assert.equal(paymentSearchInputSchema.safeParse({ operationId: PUR_ID, resume: true }).success, false);
  assert.equal(paymentSearchInputSchema.safeParse({ operationId: 'pub_0123456789abcdef' }).success, false);
  assert.equal(paymentSearchInputSchema.safeParse({ operationId: 'not-a-purchase' }).success, false);
});

test('payment search registers owner-only single-input tool when explicitly enabled in tests', () => {
  const server = makeFakeServer();
  const added = registerPaymentSearchTool(server, {
    config: { sdkPurchases: 'on', twoSidedPaymentSearch: true },
    services: {},
    principal: makePrincipal(),
    guard: (_name, fn) => fn,
    oauth: (scope) => [{ type: 'oauth2', scopes: [scope] }],
    enabled: true,
  });
  assert.equal(added, true);
  assert.ok(server.registered.has(PAYMENT_SEARCH_TOOL));
  const { spec } = server.registered.get(PAYMENT_SEARCH_TOOL);
  assert.deepEqual(Object.keys(spec.inputSchema.shape), ['operationId']);
  assert.deepEqual(spec._meta.securitySchemes, [{ type: 'oauth2', scopes: [SCOPES.PURCHASES_WRITE] }]);
});

test('the owner can search after 7-day link expiry without token, wallet, or claim', async () => {
  const calls = [];
  const walletCalls = [];
  const services = {
    ops: {
      get: (accountId, id) => (accountId === OWNER.id && id === PUR_ID
        ? { id: PUR_ID, accountId: OWNER.id, status: 'payment_uncertain' }
        : null),
    },
    wallet: {
      request: (...args) => { walletCalls.push(args); throw new Error('must never open wallet'); },
    },
    purchases: {
      async protocolRecheck(req) {
        calls.push(req);
        return {
          operation: { id: PUR_ID, accountId: OWNER.id, status: 'settled_verified', state: { protocol: { stage: 'completed' } } },
          verification: { outcome: 'verified', txHash: TX_HASH, note: 'UNTRUSTED SELLER TEXT' },
        };
      },
    },
  };
  const handler = createPaymentSearchHandler({ config: {}, services, principal: makePrincipal(OWNER), enabled: true });
  const res = await handler({ operationId: PUR_ID }, {});

  assert.deepEqual(calls, [{ accountId: OWNER.id, operationId: PUR_ID }]);
  assert.equal(Object.hasOwn(calls[0], 'token'), false);
  assert.equal(Object.hasOwn(calls[0], 'txHash'), false);
  assert.equal(Object.hasOwn(calls[0], 'resume'), false);
  assert.equal(walletCalls.length, 0);
  assert.equal(res.structuredContent.outcome, 'found_paid');
  assert.equal(res.structuredContent.paid, true);
  assert.equal(res.structuredContent.found, true);
  assert.equal(res.structuredContent.sendFoundPaymentClaim, false);
  assert.equal(res.structuredContent.answer, PAYMENT_SEARCH_ANSWERS.found_paid);
  assert.equal(res.content[0].text, PAYMENT_SEARCH_ANSWERS.found_paid);
  assert.doesNotMatch(JSON.stringify(res), /UNTRUSTED SELLER TEXT/);
});

test('payment search denies unauthenticated callers and hides non-owned/missing purchases equally', async () => {
  let recheckCalls = 0;
  const services = {
    ops: { get: (accountId, id) => (accountId === 'acct_other' && id === PUR_ID ? { id: PUR_ID, accountId: 'acct_other', status: 'payment_uncertain' } : null) },
    purchases: { protocolRecheck: async () => { recheckCalls++; return {}; } },
  };
  const unauth = createPaymentSearchHandler({ config: {}, services, principal: makePrincipal(null), enabled: true });
  const denied = await unauth({ operationId: PUR_ID }, {});
  assert.equal(denied.isError, true);
  assert.equal(recheckCalls, 0);

  const other = createPaymentSearchHandler({ config: {}, services, principal: makePrincipal(OWNER), enabled: true });
  const missing = await other({ operationId: PUR_ID }, {});
  assert.equal(missing.structuredContent.outcome, 'not_owner');
  assert.equal(missing.structuredContent.answer, PAYMENT_SEARCH_ANSWERS.not_owner);
  assert.equal(recheckCalls, 0);
});

test('payment search never reopens closed purchases and refuses extra txHash input at runtime', async () => {
  let recheckCalls = 0;
  const services = {
    ops: { get: (_accountId, id) => ({ id, accountId: OWNER.id, status: 'cancelled' }) },
    purchases: { protocolRecheck: async () => { recheckCalls++; return {}; } },
  };
  const handler = createPaymentSearchHandler({ config: {}, services, principal: makePrincipal(OWNER), enabled: true });

  const closed = await handler({ operationId: PUR_ID }, {});
  assert.equal(closed.structuredContent.outcome, 'not_applicable');
  assert.equal(closed.structuredContent.answer, PAYMENT_SEARCH_ANSWERS.not_applicable);
  assert.equal(recheckCalls, 0);

  const extra = await handler({ operationId: PUR_ID, txHash: TX_HASH }, {});
  assert.equal(extra.structuredContent.outcome, 'not_applicable');
  assert.equal(recheckCalls, 0);
});

test('payment search believes a found payment only on the client proof and gives fixed answers', async () => {
  // Unverified settled_verified or spoofed paid:true flag must NOT be treated as paid.
  assert.equal(classifyPaymentSearchResult({ operation: { status: 'settled_verified' }, paid: true }), 'payment_unconfirmed');
  assert.equal(classifyPaymentSearchResult({ operation: { status: 'settled_verified' }, verification: { outcome: 'transaction_unconfirmed' } }), 'payment_unconfirmed');
  assert.equal(classifyPaymentSearchResult({ operation: { status: 'settled_verified' }, verification: { outcome: 'mismatch_unproven' } }), 'payment_unconfirmed');
  assert.equal(classifyPaymentSearchResult({ operation: { status: 'settled_verified', state: { protocol: { stage: 'awaiting-delivery' } } }, verification: { outcome: 'verified' } }), 'found_delivery_open');
  assert.equal(classifyPaymentSearchResult({ operation: { status: 'payment_uncertain' }, verification: { outcome: 'not_matched_yet' } }), 'not_matched_yet');
  assert.equal(classifyPaymentSearchResult({ operation: { status: 'payment_uncertain' }, verification: { outcome: 'no_transaction_reported' } }), 'not_found');
  assert.equal(classifyPaymentSearchResult({ operation: { status: 'payment_uncertain' }, verification: { outcome: 'readback_only' } }), 'readback_only');
  assert.equal(classifyPaymentSearchResult({ operation: { status: 'payment_uncertain' }, verification: { outcome: 'unexpected_seller_string' } }), 'search_unavailable');

  // Thrown errors never leak raw message text.
  const failingServices = {
    ops: { get: (_accountId, id) => ({ id, accountId: OWNER.id, status: 'payment_uncertain' }) },
    purchases: { protocolRecheck: async () => { throw new Error('SECRET_INTERNAL_NODE_ERROR'); } },
  };
  const handler = createPaymentSearchHandler({ config: {}, services: failingServices, principal: makePrincipal(OWNER), enabled: true });
  const res = await handler({ operationId: PUR_ID }, {});
  assert.equal(res.structuredContent.outcome, 'search_unavailable');
  assert.equal(res.structuredContent.answer, PAYMENT_SEARCH_ANSWERS.search_unavailable);
  assert.doesNotMatch(JSON.stringify(res), /SECRET_INTERNAL_NODE_ERROR/);
});
