/**
 * DemosChain.getTx and receipt verification (verifyArtifact) ask the network for
 * its amount unit via osDenominationActive(). True keeps OS integers, false
 * converts numeric DEM amounts to OS, and unstated units report "unit unknown"
 * or indeterminate — never accept and never a wrong number.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { DemosChain } from '../../src/chain.js';
import { verifyArtifact } from '../../src/dacs/verify.js';
import { SecretGuard } from '../../src/secrets.js';
import { ADDR_B, harness } from '../helpers.js';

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

test('verifyArtifact receipt check handles osDenominationActive true, false, and not stated', async (t) => {
  const h = await harness();
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '5' });
  const real = (await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code })).json.receipt;
  const issuer = (await h.call('demos_network_info')).json.safety.receipt_issuer;

  const makeChain = (amount: unknown, unit: unknown) => {
    const c = new DemosChain('http://127.0.0.1:1', new SecretGuard());
    (c as any).demos = {
      getNetworkInfo: async () => (unit instanceof Error ? Promise.reject(unit) : unit),
      nodeCall: async (method: string) =>
        method === 'getTransactionStatus'
          ? { state: 'included', blockNumber: BLOCK }
          : { hash: real.chain.tx_hash, blockNumber: BLOCK, status: 'confirmed', content: { type: 'native', from: real.chain.from, to: real.chain.to, amount } },
    };
    return c;
  };

  const okTrue = await verifyArtifact(real, makeChain(real.chain.amount_os, { forks: { osDenomination: { activated: true } } }), { expectedSigner: issuer });
  assert.equal(okTrue.decision, 'accept');

  const okFalse = await verifyArtifact(real, makeChain(5, { forks: { osDenomination: { activated: false } } }), { expectedSigner: issuer });
  assert.equal(okFalse.decision, 'accept');

  const unstated = await verifyArtifact(real, makeChain(5, {}), { expectedSigner: issuer });
  assert.equal(unstated.decision, 'indeterminate');
  assert.equal(unstated.checks.find((c) => c.check === 'chain-tx')?.decision, 'indeterminate');

  const failed = await verifyArtifact(real, makeChain(5, new Error('node down')), { expectedSigner: issuer });
  assert.equal(failed.decision, 'indeterminate');
  assert.equal(failed.checks.find((c) => c.check === 'chain-tx')?.decision, 'indeterminate');
});

test('unreadable amount is never shown as 0 and produces indeterminate receipt verification', async (t) => {
  const h = await harness();
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '5' });
  const real = (await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: h.channel.last().code })).json.receipt;
  const issuer = (await h.call('demos_network_info')).json.safety.receipt_issuer;

  for (const badAmount of [null, '5.5', { value: 5 }, '', NaN, Infinity]) {
    const c = chainWithUnit(badAmount, { forks: { osDenomination: { activated: false } } });
    const tx = await c.getTx(HASH);
    assert.equal(tx.osDenominationActive, false);
    assert.notEqual(tx.content?.amount, '0', `amount ${String(badAmount)} must not become 0`);
    assert.ok(tx.content?.amount === undefined || tx.content.amount === 'unit unknown');

    const receiptChain = new DemosChain('http://127.0.0.1:1', new SecretGuard());
    (receiptChain as any).demos = {
      getNetworkInfo: async () => ({ forks: { osDenomination: { activated: false } } }),
      nodeCall: async (method: string) =>
        method === 'getTransactionStatus'
          ? { state: 'included', blockNumber: BLOCK }
          : { hash: real.chain.tx_hash, blockNumber: BLOCK, status: 'confirmed', content: { type: 'native', from: real.chain.from, to: real.chain.to, amount: badAmount } },
    };
    const verdict = await verifyArtifact(real, receiptChain, { expectedSigner: issuer });
    assert.equal(verdict.decision, 'indeterminate', `receipt over ${String(badAmount)} must be indeterminate`);
    assert.equal(verdict.checks.find((ck) => ck.check === 'chain-tx')?.decision, 'indeterminate');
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
