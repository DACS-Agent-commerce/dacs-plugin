import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createRecoveryReaders } = await import('../src/sdk/purchase-recovery.mjs');
const { restartHeldText } = await import('../src/sdk/purchase-refusals.mjs');
const { AUTH_RETENTION_MS } = await import('../src/wallet/relay-record.mjs');
const { createSignedLaneReader, hasPayGrant } = await import('../src/wallet/signed-relay-admission.mjs');
const { admissionOver, otherBuyer, payGrant, relayPayment } = await import('./helpers/payment-close-world.mjs');

test('restart guidance describes a confirmed payment after its admissions expire', async t => {
  const { s, p, id, parts, input } = await relayPayment(t), { network } = await input();
  await p.steps.lease(p.transfer);
  assert.equal((await p.steps.confirm(p.tx)).status, 200);
  const { expires_at: expiry, capability_hash } = parts().grant(id);
  const count = () => parts().one('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?', capability_hash).n;
  assert.equal(count(), 3);
  s.clock.at = expiry + AUTH_RETENTION_MS + 1;
  const { now } = s.clock, admission = admissionOver(s.w.db, { accounts: parts().accounts, now });
  payGrant({ db: s.w.db, admission, now }, await otherBuyer({ db: s.w.db, now, network, admission })).bind();
  assert.equal(count(), 0);
  await s.restart();
  const { db, accounts, rows } = parts(), signedLane = createSignedLaneReader({ db, now });
  rows.advance(id, 'recovering', 1);
  rows.advance(id, 'recovered', 2);
  const readers = createRecoveryReaders({ db, accounts, releaseRecord: s.w.delivery.releaseRecord, signedLane, hasPayGrant });
  const proof = readers.readRestartProof(id, { checkCancel: true });
  assert.match(restartHeldText(proof), /The payment was handed out\./);
  assert.equal(proof.canCancelPayment, undefined);
});
