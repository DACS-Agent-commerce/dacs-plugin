// The session chain reader passes the asking purchase's operationId to createConfirmedCopyReader.
// A cancelled purchase of the same wallet, nonce, payee, and price that wrongly reports purchase A's hash
// neither hides A's saved signed copy nor receives A's copy itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { transaction } = await import('../src/store/database.mjs');
const { saveConfirmedPaymentCopy } = await import('../src/wallet/confirmed-payment-copy.mjs');
const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { saveRow } = await import('./helpers/switch-on-world.mjs');

test('a hash wrongly reported on another cancelled purchase with the same nonce, payee, and price neither hides the copy from A nor gives it to B', async (t) => {
  const p = await paidPurchase(t, { retained: false });
  const { db, services } = p.w.h.app;
  const { accountId, wallet, operationId: opA, signed } = p;
  const coordsA = services.coordinates.get(opA);
  const opAData = services.ops.get(accountId, opA);

  // Save A's confirmed payment copy alongside A's signed pay grant.
  const tx = { content: signed.content, signature: signed.signature, hash: signed.hash, status: '', blockNumber: null };
  const canonicalHash = sha256Hex(canonicalize(tx));
  transaction(db, () => {
    const now = () => Date.now();
    const relay = services.switchOn.relayAccess.mint({ operationId: opA, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, opA, accountId, wallet, tx.hash, now(), now() + 60_000, tx.hash, canonicalHash);
    saveConfirmedPaymentCopy({ db, operationId: opA, capabilityHash: relay.capabilityHash, wallet, hash: tx.hash, canonicalHash, transaction: tx, now });
  });

  // Create a second (cancelled) purchase B of the same wallet with the same nonce, payee, and price, wrongly reporting A's hash.
  const termsB = { ...opAData.terms, protocol: { ...opAData.terms.protocol, jobId: 'job-wrong-report-b' } };
  const savedB = services.ops.createIdempotent({
    accountId,
    idempotencyKey: 'key-wrong-report-b',
    kind: 'purchase',
    request: { key: 'key-wrong-report-b' },
    status: 'cancelled',
    terms: termsB,
    termsHash: sha256Hex(canonicalize(termsB)),
    state: opAData.state,
    expiresAt: opAData.expiresAt,
  });
  const opB = savedB.operation.id;
  db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(opAData.handoffExpiresAt, 'job-wrong-report-b', opB);
  saveRow(p.w.h, { operationId: opB, accountId, wallet });
  services.coordinates.save({
    operationId: opB,
    kind: 'dem-transfer',
    network: coordsA.network,
    from: coordsA.from,
    nonceFence: coordsA.nonceFence,
    expectedNonce: coordsA.expectedNonce,
    target: coordsA.target,
    amountOs: coordsA.amountOs,
    payload: coordsA.payload,
  });
  assert.equal(services.coordinates.reportHash(opB, signed.hash), true);

  // Confirm B cannot use A's copy.
  const resB = await services.purchases.verifyDeal({ accountId, operationId: opB, attachOnly: true });
  assert.notEqual(resB.verification?.outcome, 'verified');
  assert.equal(services.ops.get(accountId, opB).status, 'cancelled');
  assert.equal(services.coordinates.get(opB).verifiedAt, null);

  // Confirm A still gets its own saved copy and settles despite B's wrong report.
  const resA = await p.verify();
  assert.equal(resA.verification?.outcome, 'verified');
  assert.equal(services.ops.get(accountId, opA).status, 'settled_verified');
  assert.deepEqual(p.node.sent, []);
});
