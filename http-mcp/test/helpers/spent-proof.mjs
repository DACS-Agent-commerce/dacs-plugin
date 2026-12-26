// The whole proof that a fetched Agreement request is spent, in the form the server reads it from the chain, for tests of what follows
// from it, and the gate that ends its purchase over a test's own stores.
import { endRetired } from '../../src/sdk/unsent-agreement.mjs';
import { createSignedLaneReader } from '../../src/wallet/signed-relay-admission.mjs';

/** The proof for the saved request of a purchase: another transaction with its account number in block 11, and its address empty at 12. */
export function spentProof(db, operationId = 'purchase') {
  const { request_bytes: bytes } = db.prepare('SELECT request_bytes FROM agreement_create_deliveries WHERE operation_id = ?').get(operationId);
  const { nonce, to } = JSON.parse(Buffer.from(bytes).toString('utf8')).transaction.content;
  return { nonce: { planned: nonce, transaction: { hash: 'b1'.repeat(32), blockNumber: 11 } }, absence: { storageAddress: to, blockNumber: 12 } };
}

/** The delivery's gate `endRetired` over `db` and its operation store. */
export function endGate({ db, ops, now }) {
  const signedLane = createSignedLaneReader({ db });
  return purchase => endRetired({ ...purchase, ops, signedLane, now });
}
