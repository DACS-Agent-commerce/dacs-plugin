import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';
import { messages } from './helpers/tp1-messages.mjs';

for (const profile of ['testnet-tp1', 'devnet-agreement']) {
  for (const kind of ['pay', 'create']) {
    test(`${profile} ${kind} reads the current purchase after consent`, async t => {
      const w = await transactionWallet(t, kind, { profile });
      try {
        const reads = [];
        w.onConsent = () => {
          w.walletCheck = id => {
            reads.push(id);
            return { id, ready: false };
          };
        };
        const answer = await w.send();
        assert.equal(answer.error?.code, 'approval_consumed');
        assert.deepEqual(reads, ['purchase']);
        assert.deepEqual([w.inputs, w.confirms, w.posts], [[], [], []]);
      } finally { w.restore(); }
    });
  }
}

test('message approval needs an exact answer for the requested purchase', async t => {
  const w = await messages(t);
  const reads = [];
  w.walletCheck = id => {
    reads.push(id);
    return { id: 'another', ready: true };
  };
  assert.equal((await w.sign()).error?.code, 'approval_consumed');
  assert.deepEqual(reads, ['purchase']);
  assert.deepEqual([w.signatures, w.sent], [[], []]);
});
