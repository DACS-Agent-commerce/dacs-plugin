import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { failureProof } from './helpers/payment-failure-proof.mjs';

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
    const failed = proof => run('UPDATE write_coordinates SET reported_tx_hash=?, observation=? WHERE operation_id=?',
      proof.txHash, JSON.stringify(proof), id);
    const proof = failureProof(p.tx.hash, p.tx.content.nonce);
    assert.equal(failed(proof).changes, 1);
    const mark = (type, data = {}) => ops.record(id, type, data);
    const end = () => ops.transition(id, status, 'cancelled', {});
    const refused = () => assert.throws(end, /native_payment_cancel_unproven/);
    const history = () => ops.history(id).map(({ type }) => type);
    refused();
    mark('payment_close_checked');
    refused();
    mark('payment_failure_checked', proof);
    mark('handoff_refused');
    refused();

    const before = history();
    assert.throws(() => transaction(db, () => {
      const other = failureProof('c'.repeat(64), p.tx.content.nonce);
      failed(other);
      mark('payment_failure_checked', other);
      end();
    }), /native_payment_cancel_unproven/);
    assert.deepEqual(history(), before);
    transaction(db, () => {
      mark('payment_failure_checked', proof);
      end();
    });
    assert.deepEqual(history().slice(-2), ['payment_failure_checked', 'cancelled']);
    assert.equal(db.prepare('SELECT status FROM operations WHERE id=?').get(id).status, 'cancelled');
  }
});
