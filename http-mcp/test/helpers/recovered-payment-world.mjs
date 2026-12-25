// One handed-out payment as a restart finds it, and the cancel after a restart over copies of its store.
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { createRestartCancel } from '../../src/sdk/restart-readback.mjs';
import { copies, stoppedPayment } from './payment-close-world.mjs';

export const HASH = 'e5'.repeat(32);

/** Saves the pause of `operationId`, which is `'*'` for the general one, in the store of `copy`. */
export const pause = (copy, operationId, at = Date.now()) => copy.run('INSERT INTO stop_suspensions VALUES (?, ?, ?, ?)', operationId, new Date(at).toISOString(), 'TEST', 'TEST');

/**
 * A payment whose wallet bound its session and signed nothing (`bound: false` leaves out the bind), with a recovered row. `open()`
 * gives a copy of its store, and `cancel(copy, inputs)` is the cancel over that copy, with `inputs` in place of its own ones.
 */
export async function recoveredPayment(t, { bound = true } = {}) {
  const w = await stoppedPayment(t), { id, buyer, clock, payload, transfer } = w, { rows, one } = w.parts();
  if (bound) w.bind();
  rows.advance(id, 'recovering', 1);
  rows.advance(id, 'recovered', 2);
  const open = copies(t, w.opened.db, { now: clock.now }), { network, chainIdentity } = await w.input(), { address } = buyer;
  const laneKey = nativeWalletLaneKey({ network, chainIdentity }, address), nonce = payload.content.nonce, clean = [];
  function cancel(copy, { entries = clean, held = new Map([[id, 'recovery_readback_only']]), locks = [], payerNonce = async () => nonce - 1, now = clock.now, ...inputs } = {}) {
    const journal = { entries: async () => (typeof entries === 'function' ? entries() : entries), async withWalletLock(key, work) { locks.push(key); return work(); } };
    return createRestartCancel({ db: copy.db, ops: copy.ops, accounts: copy.accounts, held, starts: null, journalOf: () => journal, currentBindingDigest: () => copy.state.binding,
      stopped: () => false, now, closePayment: () => copy.closePayment, payerNonce, ...inputs })({ accountId: 'buyer', operationId: id, wallet: address });
  }
  const native = (stage, at = nonce) => ({ stage, hash: HASH, nonce: at, signedTransaction: { hash: HASH, content: { ...payload.content, nonce: at } } });
  return { w, id, address, open, cancel, one, clock, laneKey, native, nonce, transfer, claimsKey: `devnet/transfer-claims/${JSON.stringify([network, chainIdentity, address])}`,
    claim: (expiresAt, nonceOf = nonce) => ({ transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [{ leaseId: 'ab'.repeat(16), ...transfer, nonce: nonceOf, expiresAt: new Date(expiresAt).toISOString() }] }) };
}
