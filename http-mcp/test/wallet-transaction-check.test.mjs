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

  test(`the pinned ${kind} request reads its chain authority after the purchase answer`, async t => {
    const w = await transactionWallet(t, kind);
    try {
      w.session.setRelayAccess('a'.repeat(43));
      w.phase = phase => phase === 'give-back' ? { givenBack: true, ended: true } : { binding: w.observe(), leaseId: 'c0ffee00'.repeat(4) };
      let before;
      const answer = await w.send({ ...w.effect, purpose: kind === 'pay' ? 'payment' : 'agreementCreate',
        approvalRefresh() { before = w.reads; w.changed = true; return true; } });
      assert.ok(Number.isInteger(before) && w.reads > before, JSON.stringify({ before, after: w.reads, events: w.events, code: answer.error?.code, reason: answer.error?.message }));
      assert.equal(answer.success, false);
      assert.equal(w.events.includes('sign'), false);
      assert.deepEqual([w.inputs, w.posts], [[], []]);
    } finally { w.restore(); }
  });
}
