import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';

for (const [name, payBy, signs] of [
  ['before its end', () => performance.now() + 60_000, true],
  ['at its end', () => performance.now(), false],
  ['with an end that cannot be read', () => NaN, false],
]) test(`the pinned wallet compares the end of a payment itself at key use: ${name}`, async t => {
  const w = await transactionWallet(t, 'pay');
  try {
    w.session.setRelayAccess('a'.repeat(43));
    w.phase = phase => phase === 'give-back' ? { givenBack: true, ended: true } : { binding: w.observe(), leaseId: 'c0ffee00'.repeat(4) };
    const answer = await w.send({ ...w.effect, approvalRefresh: () => true, payBy: payBy() });
    assert.equal(w.inputs.length, signs ? 1 : 0, answer.error?.message);
    if (!signs) assert.deepEqual([answer.success, answer.error?.code, w.posts], [false, 'approval_consumed', []]);
  } finally { w.restore(); }
});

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

  test(`the pinned ${kind} request checks its chain authority before the purchase answer`, async t => {
    const w = await transactionWallet(t, kind);
    try {
      w.session.setRelayAccess('a'.repeat(43));
      w.phase = phase => phase === 'give-back' ? { givenBack: true, ended: true } : { binding: w.observe(), leaseId: 'c0ffee00'.repeat(4) };
      let before, checks = 0;
      w.onRead = () => {
        if (w.events.includes('signature')) { before = w.reads; w.changed = true; }
      };
      const answer = await w.send({ ...w.effect, approvalRefresh() { checks++; return true; } });
      assert.ok(Number.isInteger(before));
      assert.equal(checks, 0);
      assert.equal(answer.success, false);
      assert.equal(w.events.includes('sign'), false);
      assert.deepEqual([w.inputs, w.posts], [[], []]);
    } finally { w.restore(); }
  });

  test(`the pinned ${kind} signer verifies the fixed identity at key use`, async t => {
    const w = await transactionWallet(t, kind);
    try {
      w.session.setRelayAccess('a'.repeat(43));
      w.phase = phase => phase === 'give-back' ? { givenBack: true, ended: true } : { binding: w.observe(), leaseId: 'c0ffee00'.repeat(4) };
      let before;
      const answer = await w.send({ ...w.effect,
        approvalRefresh() { before = w.reads; w.genesis = 'f'.repeat(64); return true; } });
      assert.ok(Number.isInteger(before) && w.reads > before);
      assert.equal(answer.success, false);
      assert.equal(w.events.includes('sign'), true);
      assert.deepEqual([w.inputs, w.posts], [[], []]);
    } finally { w.restore(); }
  });
}
