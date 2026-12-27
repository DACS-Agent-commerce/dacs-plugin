import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';

for (const kind of ['pay', 'create']) {
  test(`an unpinned ${kind} request checks the transaction without a purpose label`, async t => {
    const w = await transactionWallet(t, kind, { profile: 'devnet-agreement' });
    try {
      for (const effect of [null, {}, { operationId: 'purchase' }, { purpose: 'other' }, { purpose: kind === 'pay' ? 'payment' : 'agreementCreate' }]) {
        const answer = await w.send(effect);
        assert.equal(answer.error?.code, 'approval_consumed');
        assert.deepEqual([w.prompts, w.inputs, w.posts], [[], [], []]);
      }
      const prompts = [];
      const answer = await w.send({ operationId: 'purchase', approvalRefresh() { prompts.push(w.prompts.length); return false; } });
      assert.equal(answer.error?.code, 'approval_consumed', answer.error?.message);
      assert.deepEqual([prompts, w.inputs, w.posts], [[1], [], []]);
    } finally { w.restore(); }
  });
}
