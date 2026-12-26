import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SpendLedger } from '../../dist/spend.js';
import { createKeystoreWalletActions } from '../../src/wallet-seam.mjs';

const request = { purchaseId: 'purchase', priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n };

test('the wallet validates the stop signal before reading the keystore', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'stop-signal-')), keystorePath = join(stateDir, 'missing-key');
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  for (const stopSignal of [null, {}, {aborted: false}, new AbortController()]) {
    const open = createKeystoreWalletActions({
      stateDir, config: { network: 'testnet', writesEnabled: true, keystorePath, dailyCapOs: 1n },
      admitTestnet: () => assert.fail('unexpected admission'), stopSignal,
    });
    await assert.rejects(open, { code: 'purchase_configuration_refused' });
  }
});

for (const purchaseId of [undefined, 'pur_ABCDEFGHIJKLMNOP']) {
  test(`a close stops the budget check ${purchaseId ? 'with' : 'without'} a purchase ID before reading purchase or budget records`, async t => {
    const stateDir = mkdtempSync(join(tmpdir(), 'budget-close-')), keystorePath = join(stateDir, 'key');
    t.after(() => rmSync(stateDir, { recursive: true, force: true }));
    writeFileSync(keystorePath, '', { mode: 0o600 });
    const close = new AbortController(), getPurchase = t.mock.fn();
    const wallet = await createKeystoreWalletActions({
      stateDir, config: { network: 'testnet', writesEnabled: true, keystorePath, dailyCapOs: 100_000_000_000n },
      admitTestnet: () => assert.fail('unexpected admission'), stopSignal: close.signal,
      purchaseStore: { getPurchase, savePurchase: assert.fail, listPurchases: assert.fail },
    });
    const terms = { price: { amount: '1' }, payee: '0x' + 'a'.repeat(64) };
    await wallet.checkBudget(terms, '300000000', 1n);
    const remaining = t.mock.method(wallet.ledger, 'remainingToday');
    const before = await wallet.journal.read();
    close.abort();
    await assert.rejects(wallet.checkBudget(terms, '300000000', 1n, purchaseId), { code: 'funded_purchase_unavailable' });
    assert.equal(getPurchase.mock.callCount(), 0);
    assert.equal(remaining.mock.callCount(), 0);
    assert.deepEqual(await wallet.journal.read(), before);
    assert.deepEqual(wallet.ledger.keyedAll(), []);
  });
}

for (const stage of ['anchor', 'payment']) {
  test(`a close before the ${stage} debit keeps only amounts already reserved`, async t => {
    const stateDir = mkdtempSync(join(tmpdir(), 'reservation-close-')), keystorePath = join(stateDir, 'key');
    t.after(() => rmSync(stateDir, { recursive: true, force: true }));
    writeFileSync(keystorePath, '', { mode: 0o600 });
    const dailyCapOs = 100_000_000_000n;
    new SpendLedger(stateDir, dailyCapOs).setUserLimit(dailyCapOs);
    const close = new AbortController();
    const { journal, ledger, lane } = await createKeystoreWalletActions({
      stateDir, config: { network: 'testnet', writesEnabled: true, keystorePath, dailyCapOs },
      admitTestnet: () => assert.fail('unexpected admission'), stopSignal: close.signal,
    });

    const method = stage === 'anchor' ? 'checkDebitLock' : 'reserveKeyed', original = ledger[method];
    t.mock.method(ledger, method, function (...args) {
      const result = original.apply(this, args);
      close.abort();
      return result;
    });
    const reserve = () => journal.withLock(owner => lane.reserveForPurchase(owner, request));
    await assert.rejects(reserve(), { code: 'writes_stopped' });
    const held = ledger.keyedAll();
    assert.deepEqual(held.map(r => [r.stage, r.released, r.settlements.length]), stage === 'anchor' ? [] : [['anchor', false, 0]]);
    const rows = (await journal.read()).reservations;
    assert.deepEqual(rows.map(r => [r.stage, r.state, r.code]), [
      stage === 'anchor' ? ['anchor', 'closed-refused', 'writes_stopped'] : ['anchor', 'open', undefined],
      ['payment', 'closed-refused', 'writes_stopped'],
    ]);
    await assert.rejects(reserve(), { code: 'writes_stopped' });
    assert.deepEqual(ledger.keyedAll(), held);
    const retried = (await journal.read()).reservations;
    assert.deepEqual(retried.slice(0, rows.length), rows);
    const refused = rows.filter(row => row.state === 'closed-refused');
    const contents = row => ({ ...row, intentId: undefined });
    assert.deepEqual(retried.slice(rows.length).map(contents), refused.map(contents));
    assert.equal(new Set(retried.map(row => row.intentId)).size, retried.length);
  });
}
