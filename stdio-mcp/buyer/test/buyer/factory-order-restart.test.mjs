// Stop at the client's own committed row. The keyless factory must decide before replacing the exited Agreement lock.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFactoryWorld, forget, observed, settle } from '../helpers/factory-world.mjs';
import { journalOf, killedAt, movableClock, purchasesOf, takeLockAway } from '../helpers/order-saved-world.mjs';

const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
test.beforeEach(forget);

for (const stage of ['request-taken', 'handoff-issued']) test(`restart with the keyless purchase source after ${stage}`, async t => {
  const saved = await killedAt(t, stage);
  movableClock(t);
  const w = await createFactoryWorld(t, { from: saved }), [{ id, terms, state }] = purchasesOf(w);
  takeLockAway(w);
  const slot = () => journalOf(w).useIntents[id]['1:anchor-create'], before = slot(), amounts = w.reserved();
  const { from, to } = JSON.parse(before.originalRequest).params[0].transaction.content;
  const key = 'sr2/wallet/' + JSON.stringify([terms.network, terms.domain.chainIdentity, from, to]);
  const holder = journal => journal.inspectLocks().find(row => row.key === 'plugin/agreement/' + id);
  const wallet = openDurableWalletJournal({ path: w.keystorePath + '.wallet-journal.sqlite', mode: 'open' });
  let lock, row;
  try {
    lock = holder(wallet);
    row = await wallet.get(key);
    assert.ok((await wallet.entries()).some(([, record]) => record.stage === 'handoff-issued'));
  } finally { wallet.close(); }
  const taken = stage === 'request-taken';
  assert.deepEqual([state.protocol.walletAnchorClaimed, before.writeState, lock?.holder, row?.stage], [true, 'claimed', 'exited', taken ? stage : undefined]);
  if (!taken) assert.equal(row, undefined);
  assert.deepEqual([saved.signed.transactions, amounts.map(item => item.stage).sort()], [0, ['anchor', 'payment']]);

  async function check(factory) {
    const { readers, adapter, reconciliation } = await factory.get();
    const journal = observed.calls.createRecoveryReaders.at(-1).args[0].durableJournal;
    const { sourceCapability } = observed.calls.buildPurchaseService.at(-1).args[0].dacsProtocol.walletAgreement;
    assert.equal(sourceCapability.rpc, undefined);
    const claim = readers.history(id).find(event => event.type === 'protocol_wallet_anchor_claimed').data;
    if (taken) {
      assert.equal(claim.requestHash, row.requestHash);
      const next = await settle(adapter.buy({ ...w.request, newPurchase: true }));
      assert.deepEqual([next.code, next.error?.details?.blockingPurchaseId], ['purchase_wallet_blocked', id]);
      assert.deepEqual([readers.operation(id).status, slot(), holder(journal), await journal.get(key)], ['agreement_pending', before, lock, row]);
    } else {
      const current = slot();
      assert.deepEqual([readers.operation(id).status, current.writeState, current.closed, current.unsigned?.purchaseId], ['cancelled', 'unsent', true, id]);
      assert.equal(reconciliation.heldStep(id), null);
      assert.deepEqual(await journal.get(key), { stage: 'key-closed', requestHash: claim.requestHash });
    }
    const { transactions, confirms, broadcasts } = w.effects();
    assert.deepEqual([w.reserved(), transactions, confirms, broadcasts], [amounts, 0, 0, 0]);
    await factory.close();
  }
  await check(w.factory);
  await check(w.openFactory().factory);
});
