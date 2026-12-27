import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createRecoveryReaders } = await import('../src/sdk/purchase-recovery.mjs');
const { restartHeldText } = await import('../src/sdk/purchase-refusals.mjs');
const { AUTH_RETENTION_MS } = await import('../src/wallet/relay-record.mjs');
const { createSignedLaneReader, hasPayGrant } = await import('../src/wallet/signed-relay-admission.mjs');
const { recoveredPayment, HASH } = await import('./helpers/recovered-payment-world.mjs');

test('restart guidance describes a confirmed payment after its admissions expire', async t => {
  const { id, open } = await recoveredPayment(t), { db, accounts } = open();
  const { expires_at: expiry } = db.prepare("UPDATE signed_relay_grants SET lease_hash=?, confirmed_hash=?, confirmed_canonical_hash=? WHERE operation_id=? AND kind='pay' RETURNING expires_at").get(HASH, HASH, HASH, id);
  db.prepare("DELETE FROM signed_relay_auth WHERE capability_hash IN (SELECT capability_hash FROM signed_relay_grants WHERE operation_id=? AND kind='pay')").run(id);
  const signedLane = createSignedLaneReader({ db, now: () => expiry + AUTH_RETENTION_MS + 1 });
  const readers = createRecoveryReaders({ db, accounts, signedLane, hasPayGrant });
  const proof = readers.readRestartProof(id, { checkCancel: true });
  assert.match(restartHeldText(proof), /The payment was handed out\./);
  assert.equal(proof.canCancelPayment, undefined);
});
