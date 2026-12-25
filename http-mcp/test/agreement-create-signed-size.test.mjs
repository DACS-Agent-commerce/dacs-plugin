// The copy that the wallet measures before it signs an Agreement CREATE, against the transaction that the installed SDK
// really signed for the same plan: the same fields at every level, never smaller and at most 64 bytes larger, before and
// after the denomination fork.
import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';
import { widestSignedAnchor } from '../public/portal/embedded-wallet/sdk-provider.mjs';

const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
// The kind of every value and every key, in place of the value.
const shape = (value) => {
  if (Array.isArray(value)) return value.map(shape);
  if (value === null || typeof value !== 'object') return value === null ? 'null' : typeof value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shape(value[key])]));
};

for (const activated of [false, true]) for (const largest of [false, true]) for (const height of [41, Number.MAX_SAFE_INTEGER]) {
  test(`the measured copy of ${largest ? 'the largest' : 'an'} Agreement CREATE ${activated ? 'after' : 'before'} the denomination fork at ${height === 41 ? 'a low' : 'the highest'} block fits what the SDK signs`, async (t) => {
    const w = await transactionWallet(t, 'create', { largest });
    w.height = height;
    w.network.forks.osDenomination = { activationHeight: activated ? 0 : null, activated, currentHeight: height };
    const answer = await w.send();
    assert.equal(answer.success, true, JSON.stringify(answer));
    // The wallet's own record holds the plan and the debit it approved beside the signed transaction.
    const { approved, signedTransaction } = new Map(w.journal.snapshot()).get(w.nonceLane);
    assert.equal(typeof signedTransaction.content.gcr_edits[0].amount, activated ? 'string' : 'number');
    const debit = Object.fromEntries(Object.entries(approved.debit).map(([key, os]) => [key, BigInt(os)]));
    const measured = widestSignedAnchor({ ...approved, storageFeeOs: BigInt(approved.storageFeeOs) }, debit, approved.transaction.content.from, activated);
    assert.deepEqual(shape(measured), shape(signedTransaction));
    const over = bytes(measured) - bytes(signedTransaction);
    assert.ok(over >= 0 && over <= 64, `the copy is ${over} bytes larger than the signed transaction`);
    if (height !== 41) assert.equal(over, 0, 'only the block height can make the copy larger');
    w.restore();
  });
}
