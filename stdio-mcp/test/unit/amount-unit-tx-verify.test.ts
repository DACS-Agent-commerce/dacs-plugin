/**
 * DemosChain.getTx asks the network for its amount unit via osDenominationActive().
 * True keeps OS integers, false converts numeric DEM amounts to OS, and unstated
 * units report "unit unknown" — never a wrong number.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DemosChain } from '../../src/chain.js';
import { SecretGuard } from '../../src/secrets.js';
import { ADDR_B } from '../helpers.js';

const HASH = 'ab'.repeat(32);
const BLOCK = 7;

function chainWithUnit(amount: unknown, unit: unknown) {
  const c = new DemosChain('http://127.0.0.1:1', new SecretGuard());
  (c as any).demos = {
    getNetworkInfo: async () => (unit instanceof Error ? Promise.reject(unit) : unit),
    nodeCall: async (method: string) =>
      method === 'getTransactionStatus'
        ? { state: 'included', blockNumber: BLOCK }
        : { hash: HASH, blockNumber: BLOCK, status: 'confirmed', content: { type: 'native', from: '0x' + '11'.repeat(32), to: ADDR_B, amount } },
  };
  return c;
}

test('getTx handles osDenominationActive true, false, and not stated', async () => {
  const tTrue = await chainWithUnit('5000000000', { forks: { osDenomination: { activated: true } } }).getTx(HASH);
  assert.equal(tTrue.osDenominationActive, true);
  assert.equal(tTrue.content?.amount, '5000000000');

  const tFalse = await chainWithUnit(5, { forks: { osDenomination: { activated: false } } }).getTx(HASH);
  assert.equal(tFalse.osDenominationActive, false);
  assert.equal(tFalse.content?.amount, '5000000000');

  for (const bad of [{}, { forks: {} }, { forks: { osDenomination: { activated: 'yes' } } }, null, new Error('down')]) {
    const tUnknown = await chainWithUnit(5, bad).getTx(HASH);
    assert.equal(tUnknown.osDenominationActive, null);
    assert.equal(tUnknown.content?.amount, 'unit unknown');
  }
});

test('unreadable amount is never shown as 0', async () => {
  for (const badAmount of [null, '5.5', { value: 5 }, '', NaN, Infinity]) {
    const c = chainWithUnit(badAmount, { forks: { osDenomination: { activated: false } } });
    const tx = await c.getTx(HASH);
    assert.equal(tx.osDenominationActive, false);
    assert.notEqual(tx.content?.amount, '0', `amount ${String(badAmount)} must not become 0`);
    assert.ok(tx.content?.amount === undefined || tx.content.amount === 'unit unknown');
  }
});

test('getTx unit check shares the read deadline of the reads before it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = new DemosChain('http://127.0.0.1:1', new SecretGuard());
  (c as any).demos = {
    getNetworkInfo: () => new Promise(() => {}),
    nodeCall: async (method: string) => {
      await new Promise((resolve) => setTimeout(resolve, 4_000));
      return method === 'getTransactionStatus'
        ? { state: 'included', blockNumber: BLOCK }
        : { hash: HASH, blockNumber: BLOCK, status: 'confirmed', content: { type: 'native', from: '0x' + '11'.repeat(32), to: ADDR_B, amount: 5 } };
    },
  };
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  let settled = false;
  const reading = c.getTx(HASH).then((v) => { settled = true; return v; });
  await flush();
  t.mock.timers.tick(4_000);
  await flush();
  t.mock.timers.tick(4_000);
  await flush();
  t.mock.timers.tick(1_999);
  await flush();
  assert.equal(settled, false, 'should still be waiting with 1 ms left in shared 10 s deadline');
  t.mock.timers.tick(1);
  const tx = await reading;
  assert.equal(tx.osDenominationActive, null);
  assert.equal(tx.content?.amount, 'unit unknown');
});
