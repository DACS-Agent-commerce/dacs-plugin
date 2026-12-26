import assert from 'node:assert/strict';
import test from 'node:test';
import { OperationError, SellerRefusedError, SellerUnavailableError } from '@kynesyslabs/dacs-client';
import { WireError } from '@kynesyslabs/dacs/wire';
import { createPurchaseViewMapper } from '../../src/buyer-adapter.mjs';
import { outcomeOf } from '../../src/outcomes.mjs';
import { createBuyerServer } from '../../src/server.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

const ORDER = ['commitment_unverified', 'agreement_unverified'];
const WIRE = [
  'discovery_status_invalid', 'discovery_content_type_invalid', 'discovery_json_rejected', 'discovery_invalid',
  'discovery_signer_wrong', 'discovery_signature_invalid', 'discovery_endpoint_mismatch', 'discovery_listing_missing',
  'discovery_capabilities_unsupported', 'discovery_expired', 'peer_signature_invalid',
];
const TEXT = 'seller supplied detail';

async function buyTool(t) {
  const now = Date.now(), id = 'pur_' + 'a'.repeat(16);
  const operation = { id, status: 'awaiting_approval', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString(),
    terms: { protocol: {}, domain: { chainIdentity: 'c'.repeat(64) } }, state: { protocol: { stage: 'seller-committed' } } };
  const view = createPurchaseViewMapper({ readers: { history: () => [{ type: 'awaiting_approval' }] }, guard: {}, guards: { effectsStoppedReason: () => null },
    clock: { now: () => now }, handoffTtlMs: 60_000, outcomeOf, heldStep: () => null });
  let clientResult;
  const unused = () => assert.fail('unexpected request');
  const buyer = { buy: unused, resume: () => view(operation, { clientResult }), status: unused };
  const call = await connectTools(t, createBuyerServer({ directoryClient: { search: unused }, getListing: unused, projectListing: unused, buyer }));
  return async (error, expected) => {
    clientResult = error;
    const result = await call('dacs_buy', { purchaseId: id });
    expectResult(result, result.structuredContent);
    assert.deepEqual([result.structuredContent.outcome.class, result.structuredContent.outcome.code], ['unknown', expected], error.code);
    assert.ok(!JSON.stringify(result).includes(TEXT));
    const supplied = error.answerCode ?? error.code;
    if (expected !== supplied) assert.ok(!JSON.stringify(result).includes(supplied), supplied);
  };
}

test('dacs_buy keeps the codes of the order, discovery and peer checks', async t => {
  const check = await buyTool(t);
  for (const code of ORDER) await check(new OperationError(code, TEXT), code);
  for (const code of WIRE) await check(new WireError(code, 503, TEXT), code);
});

test('dacs_buy gives seller replies their own result even when they use the words of a client check', async t => {
  const check = await buyTool(t);
  for (const code of [...ORDER, ...WIRE]) {
    for (const error of [
      new SellerRefusedError(code, TEXT, 409),
      new SellerRefusedError(code, TEXT, 503, 'failed-bootstrap'),
      Object.assign(new Error(TEXT), { status: 503, code }),
      new OperationError(code, TEXT, { status: 503 }),
      Object.assign(new Error(TEXT), { name: 'WireError', status: 503, code }),
      Object.assign(new WireError(code, 503, TEXT), { answerClass: 'definite' }),
      Object.assign(new WireError(code, 503, TEXT), { answerClass: 'settled' }),
    ]) await check(error, 'buyer_operation_refused');
    await check(new SellerUnavailableError(TEXT, 'status-5xx', { code }), 'seller_unavailable');
  }
});
