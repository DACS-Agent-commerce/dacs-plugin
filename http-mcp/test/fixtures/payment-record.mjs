// The whole saved record of one payment, for tests that put a purchase straight behind its handout: the approval, the payment, the
// events of the handout, and the pay grant with the admissions that came before the wallet's signature.
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createHandoutMarks } from '../../src/wallet/payment-handout-mark.mjs';
import { RELAY_PHASES } from '../../src/wallet/relay-access.mjs';

function recordApproval({ db, services: { ops } }, { operationId, accountId, wallet }) {
  const at = new Date().toISOString(), challenge = 'approval-' + operationId;
  db.prepare("INSERT INTO challenges VALUES (?,?,'approve',null,'{}','approval',?,?,null,null)").run(challenge, 'nonce-' + operationId, at, at);
  db.prepare("INSERT INTO approvals VALUES (?,?,?,?,?,'fixture',?)").run('approved-' + operationId, operationId, challenge, wallet, ops.get(accountId, operationId).termsHash, at);
}
function recordHandoff({ services: { ops, coordinates } }, { operationId }) {
  const { nonceFence, expectedNonce, payloadHash } = coordinates.get(operationId);
  ops.record(operationId, 'payment_handoff', { nonceFence, expectedNonce, payloadHash });
}

/** Hands out the first payment of the purchase after a mark. Its grant is still to come. */
export function recordMarkedHandout(app, purchase) {
  const { operationId, accountId, wallet } = purchase, { ops, coordinates } = app.services, { terms } = ops.get(accountId, operationId);
  recordApproval(app, purchase);
  assert.ok(createHandoutMarks({ db: app.db, now: Date.now }).mark(operationId));
  const { payee } = terms.seller, { amountOs } = terms.price;
  coordinates.save({ operationId, kind: 'dem-transfer', network: terms.network, from: wallet, nonceFence: 0, expectedNonce: 1, target: payee, amountOs,
    payload: { content: { type: 'native', from: wallet, to: payee, amount: amountOs, nonce: 1 } } });
  recordHandoff(app, purchase);
}

/** Records on the pay grant of a purchase that the relay let its wallet sign: the two admissions and the lease. */
export function recordPaymentSigning(db, operationId) {
  const at = Date.now();
  assert.equal(db.prepare(`UPDATE signed_relay_grants SET lane_stage='signed', first_signed_phase='bind', signed_at=?, lease_hash=?
    WHERE operation_id=? AND kind='pay'`).run(at, sha256Hex('lease' + operationId), operationId).changes, 1);
  for (const phase of ['bind', 'signature']) {
    assert.equal(db.prepare(`INSERT INTO signed_relay_auth SELECT ?,capability_hash,approved_hash,?,?
      FROM signed_relay_grants WHERE operation_id=? AND kind='pay'`).run(sha256Hex('pay' + operationId + phase), phase, at, operationId).changes, 1);
  }
}

/** Saves what stands beside the payment of a purchase that is already paid: its approval, its handout and its signed pay grant. */
export function recordSignedPayment(app, purchase) {
  const { operationId, accountId, wallet } = purchase, { coordinates, switchOn } = app.services;
  recordApproval(app, purchase);
  recordHandoff(app, purchase);
  const relay = switchOn.relayAccess.mint({ operationId, phases: RELAY_PHASES });
  app.db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
    VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', ?)`).run(relay.capabilityHash, operationId, accountId, wallet, coordinates.get(operationId).payloadHash, Date.now() + 60_000);
  recordPaymentSigning(app.db, operationId);
}
