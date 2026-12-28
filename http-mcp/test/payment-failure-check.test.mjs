import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { relayPayment, copies } = await import('./helpers/payment-close-world.mjs');
const { transaction } = await import('../src/store/database.mjs');

test('only the latest check of the confirmed failed payment accompanies cancellation', async t => {
  const { p, s, id, parts } = await relayPayment(t);
  p.leaseId = await p.steps.lease(p.transfer);
  assert.equal((await p.steps.confirm(p.tx)).status, 200);
  assert.equal(parts().grant(id).confirmed_hash, p.tx.hash);
  const copy = copies(t, s.w.db, { now: s.clock.now });
  for (const status of ['payment_handoff', 'payment_uncertain']) {
    const { db, run, ops } = copy();
    assert.equal(run('UPDATE operations SET status=? WHERE id=?', status, id).changes, 1);
    const failed = hash => run('UPDATE write_coordinates SET reported_tx_hash=?, observation=? WHERE operation_id=?',
      hash, JSON.stringify({ txHash: hash, txStatus: 'failed' }), id);
    assert.equal(failed(p.tx.hash).changes, 1);
    const mark = type => ops.record(id, type, {});
    const end = () => ops.transition(id, status, 'cancelled', {});
    const refused = () => assert.throws(end, /native_payment_cancel_unproven/);
    const history = () => ops.history(id).map(({ type }) => type);
    refused();
    mark('payment_close_checked');
    refused();
    mark('payment_failure_checked');
    mark('handoff_refused');
    refused();

    const before = history();
    assert.throws(() => transaction(db, () => {
      failed('c'.repeat(64));
      mark('payment_failure_checked');
      end();
    }), /native_payment_cancel_unproven/);
    assert.deepEqual(history(), before);
    transaction(db, () => {
      mark('payment_failure_checked');
      end();
    });
    assert.deepEqual(history().slice(-2), ['payment_failure_checked', 'cancelled']);
    assert.equal(db.prepare('SELECT status FROM operations WHERE id=?').get(id).status, 'cancelled');
  }
});
