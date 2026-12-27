import test from 'node:test';
import assert from 'node:assert/strict';
import { transaction } from '../src/store/database.mjs';
import { RECHECK_BOUNDS } from '../src/sdk/restart-readback.mjs';
import { enabledApp } from './helpers/signed-app-world.mjs';
import { admissionOver, otherBuyer, payGrant } from './helpers/payment-close-world.mjs';

test('a returned payment keeps its review wait until its final status commits and across closed rechecks', async t => {
  let current = Date.now();
  t.mock.method(Date, 'now', () => current);
  const { portal } = await enabledApp(t);
  const { db, now, accounts, operations, restartCheck } = portal;
  const admission = admissionOver(db, { accounts, now });
  const buyer = await otherBuyer({ db, now, network: 'testnet', admission });
  const grant = payGrant({ db, admission, now }, buyer);
  grant.bind();
  grant.signature(buyer.transfer);
  grant.lease('ab'.repeat(16));
  db.prepare('UPDATE signed_relay_grants SET given_back_at=?, expires_at=? WHERE operation_id=?').run(now(), now(), buyer.id);
  const check = async () => (await restartCheck.recheck(operations.get(buyer.accountId, buyer.id))).outcome;
  assert.equal(await check(), 'unknown');
  assert.equal(await check(), 'recheck_paused');
  const end = () => operations.transition(buyer.id, 'payment_handoff', 'payment_failed');
  assert.throws(() => transaction(db, () => {
    end();
    throw new Error('rollback');
  }), /rollback/);
  await Promise.resolve();
  assert.equal(await check(), 'recheck_paused');
  end();
  await Promise.resolve();
  assert.equal(await check(), 'unknown');
  assert.equal(await check(), 'recheck_paused');
  current += RECHECK_BOUNDS.maxPauseMs;
  assert.equal(await check(), 'unknown');
});
