// A testnet-tp1 payment whose network fee or nonce changed during the approval ends before it asks for its lease.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';

test('pay: a fee or a nonce that changed during the approval ends before the lease and leaves the purchase unused', async (t) => {
  for (const [name, code, change, restore] of [
    ['fee', 'payload_mismatch', (w) => { w.fee.rpcFee += 1; }, (w) => { w.fee.rpcFee -= 1; }],
    ['nonce', 'stale_plan', (w) => { w.nonce = 1; }, (w) => { w.nonce = 0; }],
  ]) {
    const w = await transactionWallet(t, 'pay');
    const nonce = w.nonce;
    w.onConsent = () => change(w);
    const answer = await w.send();
    assert.deepEqual([w.events.includes('signature'), w.events.includes('sign'), w.rows(), w.posts], [false, false, [], []], name);
    assert.deepEqual([answer.success, answer.error.code, answer.data.state], [false, code, 'held'], name);
    // The operation was not used up: with the approved values back it goes through.
    w.onConsent = undefined;
    restore(w);
    if (name === 'nonce') w.nonce = nonce;
    assert.equal((await w.send()).success, true, name);
    w.restore();
  }
});
