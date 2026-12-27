import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { payment } = await import('./helpers/lease-return.mjs');
const { createLeaseReturn } = await import('../src/wallet/lease-return.mjs');
const { createRecoveryReaders } = await import('../src/sdk/purchase-recovery.mjs');
const { createSignedLaneReader, hasPayGrant } = await import('../src/wallet/signed-relay-admission.mjs');
const { restartHeldText } = await import('../src/sdk/purchase-refusals.mjs');

test('restart offers a cancellation check for a completed return without a payment review', async t => {
  const { w } = await payment(t), { db, accounts, rows } = w.parts(), now = w.clock.now;
  const lane = { operationId: w.id, kind: 'pay', accountId: 'buyer' };
  const returns = createLeaseReturn({ db, now, giveBackLease: async () => ({ ended: true }) });
  rows.advance(w.id, 'recovering', 1);
  rows.advance(w.id, 'recovered', 2);
  const signedLane = createSignedLaneReader({ db, now });
  const reader = createRecoveryReaders({ db, accounts, signedLane, hasPayGrant });
  const text = () => restartHeldText(reader.readRestartProof(w.id, { checkCancel: true }));
  assert.doesNotMatch(text(), /ask to cancel/);
  assert.deepEqual(returns.giveBack(lane), { givenBack: true });
  assert.doesNotMatch(text(), /ask to cancel/);
  assert.deepEqual(await returns.endLease(lane), { ended: true });
  assert.match(text(), /ask to cancel/);
  db.prepare('INSERT INTO returned_payment_reviews VALUES (?,?)').run(w.id, 'ab'.repeat(32));
  assert.doesNotMatch(text(), /ask to cancel/);
  assert.equal(w.parts().status(w.id), 'payment_handoff');
});
