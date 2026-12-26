import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SpendLedger } from '../../dist/spend.js';
import { createKeystoreWalletActions } from '../../src/wallet-seam.mjs';

const request = { purchaseId: 'purchase', priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n };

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
  });
}
