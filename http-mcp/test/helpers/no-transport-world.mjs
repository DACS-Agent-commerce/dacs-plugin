// Buyer sessions without a seller transport, over a world whose client refuses one while `client.transportRefusal` is set
// (paid-readback-world.mjs). `p` is `{ w, accountId, wallet, operationId }` of one purchase there.
import assert from 'node:assert/strict';
import { OperationError } from '@kynesyslabs/dacs-client';

/** The refusal that the client gives in place of a seller transport. */
export const transportHeld = () => new OperationError('profile_not_admitted', 'TEST transport held');

/** Links the wallet of `p` to its account again, as a new link of the same wallet does. Returns a function that brings the old link back. */
export function linkAgain({ w, accountId, wallet }, challengeId) {
  const { db, services } = w.h.app, old = { ...db.prepare('SELECT * FROM wallets WHERE address = ?').get(wallet) }, names = Object.keys(old);
  const unlink = () => db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet);
  unlink();
  services.accounts.linkWallet({ accountId, address: wallet, challengeId });
  return () => {
    unlink();
    db.prepare(`INSERT INTO wallets (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(old));
  };
}

const attach = ({ w, accountId, operationId }) => w.h.app.services.purchases.verifyDeal({ accountId, operationId, attachOnly: true });

/** Ends the open buyer session of `p`. The next use opens a new one, under the same wallet link. */
export async function endSession(p) {
  const restore = linkAgain(p, 'TEST-other-link');
  try { await assert.rejects(attach(p), { code: 'recovery_generation_changed' }); } finally { restore(); }
}

/** Opens a session for `p` by a passive lane read, which needs no seller transport. */
export async function openForReading({ w, operationId }) {
  const { ops, purchases } = w.h.app.services;
  await assert.rejects(purchases.nativePaymentLaneRead({ operationId, token: ops.handoffTokenFor(operationId), key: 'lane' }), { code: 'native_payment_lane_held' });
}
