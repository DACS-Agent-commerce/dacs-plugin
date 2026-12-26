import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError } from '@kynesyslabs/dacs-client';
import { classifyToolError } from '../src/mcp/error-classifier.mjs';
import { isSellerRefusal, startPlan } from '../src/portal/start-disposition.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { purchaseOperation, purchaseService, startPortal } from './helpers/portal-world.mjs';

test('the page and tool distinguish a local refusal from a saved seller answer with the same code', async (t) => {
  const code = 'context_challenge_expired';
  const protocol = { bootstrapEnd: { kind: 'failed-bootstrap', code, status: 409 } };
  const operation = { ...purchaseOperation('op-relay', 'agreement_rejected'), state: { protocol } };
  const local = new OperationError(code, 'The challenge expired here.');
  const seller = new OperationError(code, 'TEST seller message', { status: 409 });
  let refusal = local;
  const { service } = purchaseService({ operation, answers: { agreementPlan() { throw refusal; } } });
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const portal = await startPortal({ db, purchases: service });
  t.after(() => portal.close());

  for (const [error, expected, message, cause] of [
    [local, code, local.message, undefined],
    [seller, 'seller_refused', 'the seller did not accept this request', code],
  ]) {
    refusal = error;
    const { status, body } = await portal.post('agreement/plan', { signature: 'TEST' });
    assert.deepEqual([status, body.error, body.message, body.cause], [409, expected, message, cause]);
    const tool = classifyToolError(error);
    assert.deepEqual([tool.code, tool.message, tool.cause], [expected, message, cause]);
    assert.equal(isSellerRefusal(error), error === seller);
    assert.deepEqual(startPlan(protocol), { kind: 'failed', code, freshPurchase: true });
  }
});
