import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ended, payment } from './helpers/lease-return.mjs';
import { endCancelled, stoppedPayment } from './helpers/payment-close-world.mjs';

function writer(t, db) {
  const raw = new DatabaseSync(db.prepare('PRAGMA database_list').get().file);
  t.after(() => raw.close());
  assert.equal(raw.prepare("SELECT count(*) n FROM sqlite_temp_schema WHERE type='trigger'").get().n, 0);
  return raw;
}

function checkProof(raw, id) {
  const cancel = raw.prepare("UPDATE operations SET status='cancelled' WHERE id=?");
  const check = sql => {
    raw.exec('SAVEPOINT check_proof');
    try {
      if (sql) {
        raw.exec(sql);
        assert.throws(() => cancel.run(id), /native_payment_cancel_unproven/, sql);
      } else assert.equal(cancel.run(id).changes, 1);
    } finally { raw.exec('ROLLBACK TO check_proof; RELEASE check_proof'); }
  };
  check("DELETE FROM signed_relay_auth WHERE phase='bind'");
  check("UPDATE signed_relay_auth SET admitted_at=admitted_at+1 WHERE phase='bind'");
  check("DELETE FROM operation_events WHERE seq=1");
  check();
}

test('the stored cancellation proof checks the signing time, admissions and event sequence on a plain writer', async t => {
  const w = await stoppedPayment(t);
  w.bind();
  const parts = w.parts(), input = await w.input();
  assert.equal(parts.closePayment(input), 'closed');
  parts.ops.record(w.id, 'payment_close_checked', { payloadHash: input.payloadHash });
  checkProof(writer(t, parts.db), w.id);
});

test('both lease records permit the same payment close, journal check and cancellation exactly once', async t => {
  const { w, grant, giveBack, input, held } = await payment(t), parts = w.parts();
  const raw = writer(t, parts.db);
  const close = () => raw.exec("UPDATE signed_relay_grants SET expires_at=0 WHERE kind='pay'");
  await held();
  assert.throws(close, /cannot close/);
  assert.deepEqual(await giveBack(() => ({ ended: false, reason: 'in-use' })),
    { givenBack: true, ended: false, reason: 'in-use' });
  assert.throws(close, /cannot close/);
  await held();
  assert.deepEqual(await giveBack(() => ({ ended: true })), ended);
  assert.equal(parts.closePayment(input), 'closed');
  assert.equal(parts.closePayment(input), 'closed');
  assert.equal(grant().expires_at, 0);
  assert.equal(parts.one('SELECT 1 FROM relay_capabilities WHERE capability_hash=?', grant().capability_hash), undefined);
  assert.throws(close, /fixed/);
  await assert.rejects(w.second.submit(), { code: 'unresolved_payment' });
  assert.equal(endCancelled(parts, input).status, 'cancelled');
  assert.throws(() => endCancelled(parts, input), { code: 'payment_close_refused' });
  assert.equal(w.purchase.history('payment_close_checked').length, 1);
  assert.equal(w.purchase.history('cancelled').length, 1);
  await w.second.submit();
});
