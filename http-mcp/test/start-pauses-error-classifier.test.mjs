// classifyToolError checks SellerRefusedError before OperationError, AccountError,
// NotConfiguredError, OutboundError and SellerUnavailableError.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NotConfiguredError, SellerRefusedError } from '@kynesyslabs/dacs-client';
import { OperationError } from '../src/operations.mjs';
import { classifyToolError } from '../src/mcp/error-classifier.mjs';

function withHasInstance(Ctor, target, run) {
  const previous = Object.getOwnPropertyDescriptor(Ctor, Symbol.hasInstance);
  Object.defineProperty(Ctor, Symbol.hasInstance, {
    configurable: true,
    value: (value) => value === target || Object.prototype.isPrototypeOf.call(Ctor.prototype, value),
  });
  try {
    return run();
  } finally {
    if (previous) Object.defineProperty(Ctor, Symbol.hasInstance, previous);
    else delete Ctor[Symbol.hasInstance];
  }
}

test('classifyToolError classifies a SellerRefusedError as seller_refused even when it also matches OperationError', () => {
  const seller = new SellerRefusedError('sdk_purchases_off', 'TEST seller refusal', 409);
  const result = withHasInstance(OperationError, seller, () => classifyToolError(seller));
  assert.equal(result.code, 'seller_refused');
  assert.equal(result.message, 'the seller refused this request');
  assert.equal(result.fixed, true);
  assert.equal(result.cause, 'sdk_purchases_off');
  assert.ok(result.details?.sellerMessage?.text?.includes('TEST seller refusal'));
});

test('classifyToolError classifies a SellerRefusedError as seller_refused even when it also matches NotConfiguredError', () => {
  const seller = new SellerRefusedError('listing_withdrawn', 'TEST seller refusal', 409);
  const result = withHasInstance(NotConfiguredError, seller, () => classifyToolError(seller));
  assert.equal(result.code, 'seller_refused');
  assert.equal(result.message, 'the seller refused this request');
  assert.equal(result.fixed, true);
  assert.equal(result.cause, 'listing_withdrawn');
});
