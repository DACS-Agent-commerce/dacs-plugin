// Two open purchases of one wallet carry the same payment hash, nonce, payee and price, and the signed copy of that payment is saved
// for one of them. Each way of reading a payment back settles the asking purchase with its own copy and with no other purchase's.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { endSession, openForReading, transportHeld } = await import('./helpers/no-transport-world.mjs');
const { keepRelayCopy } = await import('./helpers/node-change-world.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { saveRow } = await import('./helpers/switch-on-world.mjs');

/** Saves another open purchase of the buyer of `p` with the terms and the payment of `p`, whose hash is reported for it. Returns its id. */
function otherPurchase({ w, accountId, wallet, operationId, signed }) {
  const { db, services: { coordinates, ops } } = w.h.app, { terms: { protocol, ...rest }, state, expiresAt, handoffExpiresAt } = ops.get(accountId, operationId);
  const key = 'TEST-other', terms = { ...rest, protocol: { ...protocol, jobId: key } };
  const { operation: { id } } = ops.createIdempotent({ accountId, idempotencyKey: key, kind: 'purchase', request: { key }, status: 'broadcast_reported', terms, termsHash: sha256Hex(canonicalize(terms)), state, expiresAt });
  db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(handoffExpiresAt, key, id);
  saveRow(w.h, { operationId: id, accountId, wallet });
  const { network, from, nonceFence, expectedNonce, target, amountOs, payload } = coordinates.get(operationId);
  coordinates.save({ operationId: id, kind: 'dem-transfer', network, from, nonceFence, expectedNonce, target, amountOs, payload });
  assert.equal(coordinates.reportHash(id, signed.hash), true);
  return id;
}

const check = (p) => p.verify();
const ways = [
  { name: 'the page\'s check', ask: check },
  { name: 'the page\'s check in a session without a seller transport', transport: false, ask: check },
  { name: 'the page\'s report of the wallet\'s answer', reported: false, ask: ({ services, accountId, wallet, operationId, signed }) => services().purchases.reportWalletResult({ accountId, operationId,
    token: services().ops.handoffTokenFor(operationId), address: wallet, txHash: signed.hash }) },
];
for (const { name, transport = true, reported = true, ask } of ways) {
  for (const own of [true, false]) test(`${name} settles the purchase ${own ? 'with its own copy' : 'only with a copy of its own'}`, async (t) => {
    const client = {}, p = await paidPurchase(t, { retained: false, reported, client }), other = otherPurchase(p), { ops, coordinates } = p.services();
    keepRelayCopy({ ...p, operationId: own ? p.operationId : other });
    if (!transport) {
      await endSession(p);
      client.transportRefusal = transportHeld();
      await openForReading(p);
    }
    const { verification } = await ask(p);
    assert.equal(verification.outcome === 'verified', own, JSON.stringify(verification));
    const { status, hash, verified } = await p.state();
    assert.deepEqual([status === 'settled_verified', hash, verified], [own, p.signed.hash, own]);
    // Reporting the owner's hash proves no separate payment of the other purchase ended.
    const pending = coordinates.get(other);
    assert.deepEqual([ops.get(p.accountId, other).status, pending.reportedTxHash, pending.verifiedAt, p.node.sent],
      ['broadcast_reported', p.signed.hash, null, []]);
  });
}
