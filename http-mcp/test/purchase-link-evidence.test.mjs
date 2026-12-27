import test from 'node:test';
import assert from 'node:assert/strict';
import { sellerContentForModel, sellerData } from '../src/mcp/seller-content.mjs';
import { modelPurchaseView } from '../src/mcp/purchase-model-view.mjs';

const txHash = 'ab'.repeat(32), blockNumber = 731, includedAt = '2025-07-08T00:00:00.000Z';
const receipt = {
  txHash, blockNumber, includedAt, amountOs: '1000000000', chainMode: 'public-chain-read', verifiedAt: includedAt,
  observationScope: 'single-rpc', finality: 'not-established', attribution: 'tuple-only', fulfillment: 'not-triggered',
  rpcOrigin: 'https://example.invalid', commitmentOnChain: false,
};
const evidence = {
  receipt, reportedTxHash: txHash, blockNumber, includedAt, paymentMode: receipt.chainMode,
  networkIdentity: 'genesis ' + 'cd'.repeat(32), commitment: 'ef'.repeat(32),
};

for (const project of [value => sellerContentForModel(value, { purchase: true }), modelPurchaseView]) {
  const view = project === modelPurchaseView ? 'report' : 'standard';
  test('the ' + view + ' purchase answer preserves payment fields and absent receipts', () => {
    assert.deepEqual(project({ evidence }).evidence, evidence);
    const failed = { ...evidence, receipt: null, networkIdentity: 'unbound', commitment: null };
    assert.deepEqual(project({ evidence: failed }).evidence, failed);
    assert.equal(project({ evidence: { ...evidence, blockNumber: 0 } }).evidence.blockNumber, 0);
  });

  test('the ' + view + ' purchase answer labels foreign evidence and receipt fields individually', () => {
    for (const [field, value] of Object.entries({
      reportedTxHash: 'invalid', blockNumber: -1, includedAt: 'soon', paymentMode: 'other', networkIdentity: 'other',
      commitment: 'invalid', extra: 'other', receipt: 'other',
    })) {
      const input = { ...evidence, [field]: value };
      assert.deepEqual(project({ evidence: input }).evidence, { ...input, [field]: sellerData(value) }, field);
      assert.equal(input[field], value);
    }
    for (const [field, value] of Object.entries({
      txHash: 'invalid', blockNumber: '731', amountOs: '0', rpcOrigin: 'https://example.invalid/path', verifiedAt: 'now',
      includedAt: 'soon', chainMode: 'other', observationScope: 'other', finality: 'other', attribution: 'other',
      fulfillment: 'other', commitmentOnChain: true, extra: 'other',
    })) {
      const input = { ...receipt, [field]: value };
      const answer = project({ evidence: { ...evidence, receipt: input } });
      assert.deepEqual(answer.evidence.receipt, { ...input, [field]: sellerData(value) }, field);
      assert.equal(input[field], value);
    }
  });
}
