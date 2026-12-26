import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DemosChain } from '../../src/chain.js';
import { verifyArtifact } from '../../src/dacs/verify.js';
import { RECEIPT_KIND } from '../../src/receipts.js';
import { SecretGuard } from '../../src/secrets.js';

const hash = 'ab'.repeat(32);
const from = '0x' + '11'.repeat(32);
const to = '0x' + '22'.repeat(32);

function reader(activated: boolean | undefined, amount: bigint | string | number) {
  let calls = 0;
  const sdk = {
    getNetworkInfo: async () => {
      calls++;
      return { forks: { osDenomination: { activated } } };
    },
    nodeCall: async (method: string) => {
      if (method === 'getAddressInfo') return { balance: amount, nonce: 1 };
      if (method === 'getTransactionStatus') return { state: 'included', blockNumber: 7 };
      return { hash, blockNumber: 7, status: 'confirmed', content: { type: 'native', from, to, amount } };
    },
  };
  const chain = new DemosChain('http://127.0.0.1:1', new SecretGuard());
  Object.assign(chain, { client: async () => sdk });
  return { chain, calls: () => calls };
}

test('balances use the stated unit for integer amounts', async () => {
  for (const activated of [true, false]) {
    for (const amount of [5n, '5', 5]) {
      const { chain, calls } = reader(activated, amount);
      assert.equal((await chain.addressInfo(from)).balanceOs, activated ? 5n : 5_000_000_000n);
      assert.equal(calls(), 1);
    }
  }
});

test('a balance without a stated unit reports unit unknown', async () => {
  const { chain, calls } = reader(undefined, 5n);
  await assert.rejects(chain.addressInfo(from), /unit unknown/);
  assert.equal(calls(), 1);
});

test('the transaction read uses one unit answer for the displayed amount', async () => {
  for (const activated of [true, undefined, false]) {
    for (const amount of ['5', '9007199254740993', 5]) {
      const { chain, calls } = reader(activated, amount);
      const tx = await chain.getTx(hash);
      assert.equal(calls(), 1);
      assert.equal(tx.osDenominationActive, activated ?? null);
      const expected = activated ? String(amount) : String(amount) + '000000000';
      assert.equal(tx.content?.amount, activated === undefined ? 'unit unknown' : expected);
    }
  }
});

test('the receipt chain check uses the transaction unit answer once', async () => {
  const doc = { kind: RECEIPT_KIND, chain: { tx_hash: hash, from, to, amount_os: '5000000000' } };
  for (const activated of [true, undefined, false]) {
    const { chain, calls } = reader(activated, '5');
    const report = await verifyArtifact(doc, chain);
    const check = report.checks.find(c => c.check === 'chain-tx');
    assert.equal(calls(), 1);
    assert.equal(check?.decision, activated === undefined ? 'indeterminate' : activated ? 'fail' : 'pass');
    if (activated === undefined) assert.match(check?.detail ?? '', /unit unknown/);
  }
});
