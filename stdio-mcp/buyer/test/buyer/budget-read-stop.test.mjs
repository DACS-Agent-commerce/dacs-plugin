import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SpendLedger } from '../../dist/spend.js';
import { createKeystoreWalletActions } from '../../src/wallet-seam.mjs';
import { fullEntry, openStoredWallet, purchaseId, storeWorld } from './store-fixture.mjs';

test('a stop during the saved purchase read leaves both reservation stores unchanged', async t => {
  const { dir, journal, keystorePath, journalBytes } = await storeWorld(t);
  const id = purchaseId('stop'), entry = fullEntry(id), stop = join(dir, 'STOP');
  await journal.update(doc => { doc.entries[id] = entry; doc.active = id; });
  const dailyCapOs = 100_000_000_000n;
  new SpendLedger(dir, dailyCapOs).setUserLimit(dailyCapOs);
  const { wallet } = await openStoredWallet(t, options => createKeystoreWalletActions({
    ...options, stateDir: dir, config: { network: 'testnet', writesEnabled: true, keystorePath, dailyCapOs },
    admitTestnet: () => assert.fail('unexpected admission'),
  }), keystorePath);
  const check = () => wallet.checkBudget({ price: { amount: '1' }, payee: entry.payee }, entry.feeCeilingOs, 1_000_000_000n, id);
  const get = wallet.store.getPurchase;
  const read = t.mock.method(wallet.store, 'getPurchase', async (...args) => {
    const record = await get(...args);
    assert.deepEqual(record, entry);
    writeFileSync(stop, '');
    return record;
  });
  const before = journalBytes();
  const code = await check().then(() => null, error => error.code);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(journalBytes(), before);
  assert.deepEqual(wallet.ledger.keyedAll(), []);
  assert.equal(code, 'funded_purchase_unavailable');

  read.mock.restore();
  unlinkSync(stop);
  await check();
  await check();
  assert.deepEqual(wallet.ledger.keyedAll().map(row => row.stage).sort(), ['anchor', 'payment']);
});
