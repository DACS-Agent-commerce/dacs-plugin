// A purchase that already exists, for tests of what a reader shows. It is saved through the app's own operation store with
// the arguments the client gives that store, so it never shows that a purchase can be prepared.
import { purchaseArgs } from './switch-on-world.mjs';

/** How long the approval window of a purchase built by purchaseArgs lasts. */
const WINDOW_MS = 3_600_000;

/**
 * Saves an Agreement purchase of `user` in `status`, under the idempotency key `key`, with the approval window ending at
 * `approvalExpiresAt` (an ISO time, one hour from now by default). Its link stays open as long as the store itself gives it,
 * or until `handoffExpiresAt`. With `txHash` it also has payment coordinates and that reported transaction. Its terms name
 * the domain the server is bound to. Returns `{ id, token, operation }`: its link token and the row as saved.
 */
export function savedPurchase(h, user, { key = 'saved', status = 'agreement_pending', approvalExpiresAt = new Date(Date.now() + WINDOW_MS).toISOString(),
  handoffExpiresAt, txHash } = {}) {
  const { ops, coordinates } = h.app.services;
  const args = purchaseArgs(h, user, { key, at: Date.parse(approvalExpiresAt) - WINDOW_MS });
  const { operation: { id, accountId, terms }, handoffToken: token } = ops.createIdempotent({ ...args, status });
  if (handoffExpiresAt) h.app.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(handoffExpiresAt, id);
  if (txHash) {
    coordinates.save({ operationId: id, kind: 'purchase', network: terms.network, from: terms.buyer.wallet, target: terms.seller.payee,
      nonceFence: 0, expectedNonce: 1, payload: {} });
    coordinates.reportHash(id, txHash);
  }
  return { id, token, operation: ops.get(accountId, id) };
}
