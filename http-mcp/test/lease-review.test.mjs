import test from 'node:test';
import assert from 'node:assert/strict';
import * as relay from '../src/wallet/signed-relay-admission.mjs';
import { endCancelled } from './helpers/payment-close-world.mjs';
import { ended, payment } from './helpers/lease-return.mjs';

async function returned(t) {
  const { w, input, giveBack, held } = await payment(t);
  const { id: operationId, clock, opened } = w;
  assert.deepEqual(await giveBack(() => ({ ended: true })), ended);
  const hash = 'ad'.repeat(32), { payer, network, chainIdentity } = input;
  const { content } = w.payload, { nonce, to, amount } = content;
  const seen = { status: 'included', execution: 'executed', payer, payee: to, amountOs: String(amount), nonce, txHash: hash, blockNumber: 40 };
  const chain = { network, pinnedIdentity: chainIdentity, evidenceMode: 'public-chain-read',
    findTransferAtNonce: async (wallet, number) => wallet === payer && number === nonce ? { status: 'found', hash } : null,
    observeTransfer: async tx => tx === hash ? seen : null,
    getTransaction: async tx => tx === hash ? { status: 'confirmed', hash, blockNumber: 40, content } : null };
  const warnings = [], logger = { warn: (...args) => warnings.push(args) };
  const review = () => relay.createReturnedPaymentReview({ db: opened.db, chain, now: clock.now, logger });
  return { w, input, held, operationId, chain, seen, review, hash, warnings };
}

test('a late transfer is listed once against its cancelled purchase only after the pinned nonce, body and transfer agree', async t => {
  const { w, input, operationId, chain, seen, review, hash, warnings } = await returned(t);
  const parts = w.parts(), payments = review();
  assert.equal(parts.closePayment(input), 'closed');
  assert.equal(endCancelled(parts, input).status, 'cancelled');
  const purchases = () => parts.all("SELECT id,status FROM operations WHERE kind='purchase' ORDER BY id");
  const before = purchases(), row = { operationId };
  assert.deepEqual(payments.due().map(item => item.operationId), [operationId]);
  for (const change of [{ pinnedIdentity: 'different' }, { evidenceMode: 'simulated-fixture' },
    { findTransferAtNonce: () => ({ status: 'unknown' }) }, { observeTransfer: () => { throw new Error('offline'); } },
    ...[{ status: 'failed' }, { txHash: 'bb'.repeat(32) }, { payer: 'different' }, { payee: 'different' }, { nonce: 0 },
      { amountOs: '0' }].map(diff => ({ observeTransfer: () => ({ ...seen, ...diff }) })),
    { getTransaction: () => ({ status: 'confirmed', hash, blockNumber: 40, content: { ...w.payload.content, nonce: 0 } }) }]) {
    const saved = { ...chain };
    Object.assign(chain, change);
    assert.equal(await payments.check(row), 'unknown');
    assert.deepEqual(payments.list(), []);
    assert.deepEqual(warnings, []);
    Object.assign(chain, saved);
  }
  assert.deepEqual(await Promise.all([payments.check(row), review().check(row)]), ['payment_to_check', 'payment_to_check']);
  assert.equal(await review().check(row), 'payment_to_check');
  assert.deepEqual(warnings, [['returned_payment_found']]);
  assert.deepEqual(purchases(), before);
  assert.equal(parts.one('SELECT verified_at FROM write_coordinates WHERE operation_id=?', operationId).verified_at, null);
  w.reopen();
  assert.deepEqual(review().due(), []);
  assert.deepEqual(review().list().map(item => ({ ...item })), [{ operationId, txHash: hash }]);
});

test('a transfer observed before cancellation keeps the returned payment held', async t => {
  const { review, operationId, held } = await returned(t);
  assert.equal(await review().check({ operationId }), 'payment_to_check');
  await held();
});
