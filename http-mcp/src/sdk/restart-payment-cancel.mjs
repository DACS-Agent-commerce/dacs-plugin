// The part of the cancel after a restart that ends a handed-out payment which stopped before signing (restart-readback.mjs).
//
// The payment's one signed grant is closed for good first, in a transaction of its own; the database then refuses every lease.
// The wallet is freed second, in the transaction that checks this close again. When anything stops in between, the payment is
// closed and the wallet still held, and the next cancel goes on from there.
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { transaction } from '../store/database.mjs';
import { transferDigest } from '../wallet/signed-relay-admission.mjs';

export const PAYMENT_CANCEL_REASON = 'cancelled after restart; the payment was never released for signing and its grant is closed';
// The client's lists in the wallet journal: its claims on transfers and the payments it keeps as cancelled.
const CLAIMS = { prefix: 'devnet/transfer-claims/', mark: 'transferClaims', version: 'dacs-chatgpt-plugin/native-transfer-claims/v1', list: 'claims' };
const CANCELLED = { prefix: 'devnet/cancelled-payments/', mark: 'cancelledPayments', version: 'dacs-chatgpt-plugin/cancelled-native-payments/v2', list: 'transfers' };
const HANDED_OUT = ['payment_handoff', 'payment_uncertain'], RESOLVED = ['observed', 'failed'];
const UNREADABLE = 'the wallet journal is unreadable', SIGNED = 'the wallet journal holds a signed transaction that may be this payment or came before it';
const CLAIMED = 'the wallet journal holds a claim on this payment';
// A wallet address as the client writes the payer of each transaction that it retains.
const PAYER = /^0x[0-9a-f]{64}$/;

/** Whether a purchase with this status has its payment handed out and not settled. */
export const paymentIsOut = (status) => HANDED_OUT.includes(status);

// The records of `wallet` in one of these lists, or null when a list is not in the form this version knows.
function listed(entries, { prefix, mark, version, list }, wallet) {
  const kept = entries.filter(([key]) => key.startsWith(prefix) && key.includes(wallet)).map(([, value]) => value);
  return kept.every((value) => value?.[mark] === version && Array.isArray(value[list]) && value[list].every((record) => Number.isSafeInteger(record?.nonce)))
    ? kept.flatMap((value) => value[list]) : null;
}

/**
 * What the wallet journal's `entries` say against ending the payment of `wallet` at `nonce`, or null: a claim at this nonce, also
 * one that has ended, a retained write of this payer that has this nonce or a later one or is not resolved yet, and signed bytes
 * at such a nonce in the dispatch history. What cannot be read counts too.
 */
function signOfPayment(entries, { wallet, lane, nonce }) {
  const reaches = (tx) => !(Number(tx.content.nonce) < nonce), claims = listed(entries, CLAIMS, wallet);
  if (!claims) return UNREADABLE;
  if (claims.some((claim) => claim.nonce === nonce)) return CLAIMED;
  for (const [key, value] of entries) {
    if (key.startsWith('devnet/native-')) {
      const tx = value?.signedTransaction, payer = tx?.content?.from;
      if (typeof payer !== 'string' || !PAYER.test(payer)) return UNREADABLE;
      if (payer === wallet && (reaches(tx) || !RESOLVED.includes(value.stage))) return SIGNED;
    } else if (key.startsWith(`eb/${encodeURIComponent(lane)}/`) && value?.state === 'signed') {
      let tx;
      try { tx = JSON.parse(Buffer.from(value.bytes, 'base64').toString('utf8')); } catch { return UNREADABLE; }
      if (!Number.isSafeInteger(Number(tx?.content?.nonce))) return UNREADABLE;
      if (reaches(tx)) return SIGNED;
    }
  }
  return null;
}

/**
 * Returns `cancelPayment`. `closePayment()` gives the server's closing action, and `payerNonce(wallet)` resolves the number of
 * the wallet's last transaction as the chain answers it.
 *
 * `cancelPayment` runs under the purchase's own journal lock and takes the payer's lane lock inside it, as the client does.
 * `read()` returns the held purchase after every check that each cancel makes, `end(status, reason, message)` ends it inside the
 * caller's transaction, `refuse(detail)` throws, and `done(result)` gets the result once it is saved. It frees the wallet only
 * when the payer's nonce is still the saved one, the journal shows no sign of the payment, and `closePayment` closes the grant.
 */
export function createRestartPaymentCancel({ db, ops, closePayment, payerNonce }) {
  const savedPayment = db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?');

  return async function cancelPayment({ accountId, operationId, wallet, journal, read, end, refuse, done }) {
    const { terms } = read(), saved = savedPayment.get(operationId);
    if (!saved) refuse('the saved payment is missing');
    let digest;
    try { digest = transferDigest(JSON.parse(saved.payload).content); } catch { refuse('the saved payment is unreadable'); }
    // The chain is asked before the locks, as the client's own cancel does.
    let last;
    try { last = await payerNonce(wallet); } catch { refuse('the number of the wallet\'s last transaction could not be read'); }
    if (last !== saved.nonce_fence) {
      refuse(last > saved.nonce_fence ? 'the wallet has sent a transaction since this payment was handed out' : 'the number of the wallet\'s last transaction is not the one saved with this payment');
    }
    const { network } = terms, chainIdentity = terms.domain?.chainIdentity, lane = nativeWalletLaneKey({ network, chainIdentity }, wallet);

    await journal.withWalletLock(lane, async () => {
      const entries = await journal.entries().catch(() => refuse(UNREADABLE));
      const sign = signOfPayment(entries, { wallet, lane, nonce: saved.expected_nonce });
      if (sign) refuse(sign);
      // The client's own cancellation entry of this purchase, if it keeps one. A payment that is still open closes only without it.
      const ownEntry = (listed(entries, CANCELLED, wallet) ?? refuse(UNREADABLE)).find((entry) => entry.operationId === operationId) ?? null;
      const input = { operationId, accountId, payer: wallet, network, chainIdentity, payloadHash: saved.payload_hash, payloadDigest: digest, nonceFence: saved.nonce_fence, ownEntry };
      const ask = (step, answer) => {
        let given;
        try { given = closePayment()({ step, ...input }); } catch (error) { if (error?.code !== 'payment_close_refused') throw error; }
        if (given !== answer) refuse('nothing shows that this payment was never released for signing');
      };
      // The stop, the pause, the buyer and the recovery row are read again in the same turn as the close, and again with the free.
      read();
      ask('close', 'closed');
      done(transaction(db, () => {
        const { row } = read();
        ask('finish', 'checked');
        ops.record(operationId, 'payment_close_checked', { payloadHash: saved.payload_hash });
        return end(row.status, PAYMENT_CANCEL_REASON, `Cancelled ${operationId}. Its payment was never released for signing, and it can no longer be signed or sent here.`);
      }));
    });
  };
}
