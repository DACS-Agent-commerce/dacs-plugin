import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { DemosChain } from '../../src/chain.js';
import { SecretGuard } from '../../src/secrets.js';
import { ADDR_B, harness } from '../helpers.js';

const hash = 'ab'.repeat(32);

function reader(activated: boolean, amount: unknown, account: unknown = { balance: amount }) {
  const sdk = {
    getNetworkInfo: async () => ({ forks: { osDenomination: { activated } } }),
    nodeCall: async (method: string, args: unknown) => {
      if (method === 'getAddressInfo') {
        assert.deepEqual(args, { address: ADDR_B });
        return account;
      }
      if (method === 'getTransactionStatus') return { state: 'included', blockNumber: 7 };
      return { hash, blockNumber: 7, status: 'confirmed', content: { amount } };
    },
  };
  const chain = new DemosChain('http://127.0.0.1:1', new SecretGuard());
  Object.assign(chain, { client: async () => sdk });
  return chain;
}

for (const activated of [true, false]) {
  const unit = activated ? 'OS' : 'DEM';
  test(`balance reads in ${unit} distinguish zero, large integers and unreadable values`, async () => {
    for (const amount of [0, '0', 0n, 9007199254740993n, '9007199254740993']) {
      const info = await reader(activated, amount).addressInfo(ADDR_B);
      assert.equal(info.balanceOs, BigInt(amount) * (activated ? 1n : 1_000_000_000n));
    }
    for (const amount of [null, undefined, {}, '', '05', '5.5', -1n, -1, NaN, Infinity, 2 ** 53, activated ? 0.5 : 1e-10]) {
      await assert.rejects(reader(activated, amount).addressInfo(ADDR_B), /balance could not be read/i, String(amount));
    }
  });

  test(`an absent account in ${unit} is distinct from an unreadable account`, async () => {
    const info = await reader(activated, null, null).addressInfo(ADDR_B);
    assert.equal(info.exists, false);
    assert.equal(info.balanceOs, 0n);
    for (const account of [false, 0, '', {}]) {
      await assert.rejects(reader(activated, null, account).addressInfo(ADDR_B), /balance could not be read/i);
    }
  });

  test(`transaction amounts in ${unit} require an exact value in OS`, async () => {
    for (const amount of [null, '5.5', -1, 2 ** 53, activated ? 0.5 : 1e-10]) {
      const tx = await reader(activated, amount).getTx(hash);
      assert.equal(tx.content?.amount, 'unit unknown', String(amount));
    }
  });
}

test('numeric DEM fractions use exact OS precision for both reads', async () => {
  for (const [amount, os] of [[1e-9, 1n], [1.000000001, 1_000_000_001n], [5.5, 5_500_000_000n]] as const) {
    const chain = reader(false, amount);
    assert.equal((await chain.addressInfo(ADDR_B)).balanceOs, os);
    assert.equal((await chain.getTx(hash)).content?.amount, String(os));
  }
});

test('a transaction read requires JSON content while balances accept bigint', async () => {
  for (const activated of [true, false]) {
    const chain = reader(activated, 9007199254740993n);
    const tx = await chain.getTx(hash);
    assert.equal(tx.state, 'pending');
    assert.equal(tx.executed, false);
    assert.equal(tx.content, undefined);
    assert.match(tx.detail ?? '', /execution read failed/);
    const digits = await reader(activated, '9007199254740993').getTx(hash);
    assert.equal(digits.content?.amount, activated ? '9007199254740993' : '9007199254740993000000000');
  }
});

test('balance and onboarding tools report an unreadable balance and distinguish a funded or empty account', async (t) => {
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  writeFileSync(h.config.keystorePath!, JSON.stringify({ address: ADDR_B }), { mode: 0o600 });
  h.chain.idents.set(ADDR_B, { web2: { github: [{ username: 'test' }] } });
  h.ledger.setUserLimit(10_000_000_000n);
  for (const activated of [true, false]) {
    for (const [amount, funded] of [['5.5', null], [0, false], [1, true]] as const) {
      const chain = reader(activated, amount);
      h.chain.addressInfo = address => chain.addressInfo(address);
      const balance = await h.call('demos_balance', { address: ADDR_B });
      const status = await h.call('demos_onboard_status');
      assert.equal(status.json.steps.funded, funded);
      if (funded === null) {
        assert.equal(balance.isError, true);
        assert.match(balance.text, /balance could not be read/i);
        assert.doesNotMatch(balance.text, /balance_os|balance_dem/);
        assert.match(status.json.note, /balance could not be read/i);
        assert.notEqual(status.json.next.tool, 'demos_onboard_fund');
        assert.equal(status.json.next.step, 'check balance');
        assert.equal(status.json.next.tool, 'demos_onboard_status');
        assert.equal('ready_card' in status.json, false);
      } else {
        assert.equal(balance.json.balance_os, String(amount * (activated ? 1 : 1e9)));
        assert.equal(status.json.next.step, funded ? 'ready' : 'fund (testnet)');
        assert.equal('ready_card' in status.json, funded);
      }
    }
  }
});
