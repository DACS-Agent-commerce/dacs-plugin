// Cancellation of a handed-out payment after a restart (restart-readback.mjs).
//
// Before signing, the payment's one signed grant is closed for good first, in a transaction of its own; the database then refuses every lease.
// The wallet is freed second, in the transaction that checks this close again. When anything stops in between, the payment is
// closed and the wallet still held, and the next cancel goes on from there.
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createCoordinateStore } from '@kynesyslabs/dacs-client';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { transaction } from '../store/database.mjs';
import { verifyDemosSignature } from '../wallet/demos-signature.mjs';
import { savedGrant } from '../wallet/relay-record.mjs';
import { answeredPaymentMatches, resultRecorded } from '../wallet/confirmed-payment-copy.mjs';
import { createConfirmedHashReader, transferDigest } from '../wallet/signed-relay-admission.mjs';
import { readNode } from './chain-reader.mjs';

export const FAILED_PAYMENT_REASON = 'cancelled after restart on the recorded failure of the signed payment';
export const failedPaymentText = id => `Cancelled ${id}. The payment failed on the chain. No goods were paid for. The transaction fee may have been spent.`;
export const PAYMENT_CANCEL_REASON = 'cancelled after restart; the payment was never released for signing and its grant is closed';
// The client's lists in the wallet journal: its claims on transfers and the payments it keeps as cancelled.
const CLAIMS = { prefix: 'devnet/transfer-claims/', mark: 'transferClaims', version: 'dacs-chatgpt-plugin/native-transfer-claims/v1', list: 'claims' };
const CANCELLED = { prefix: 'devnet/cancelled-payments/', mark: 'cancelledPayments', version: 'dacs-chatgpt-plugin/cancelled-native-payments/v2', list: 'transfers' };
const HANDED_OUT = ['payment_handoff', 'payment_uncertain'], RESOLVED = ['observed', 'failed'];
const UNREADABLE = 'the wallet journal is unreadable', SIGNED = 'the wallet journal holds a signed transaction that may be this payment or came before it';
const CLAIMED = 'the wallet journal holds a claim on this payment';
// A wallet address as the client writes the payer of each transaction that it retains.
const PAYER = /^0x[0-9a-f]{64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const SIGNED_ROW_KEYS = ['operationId', 'lane', 'kind', 'paidWrite', 'debitOs', 'pinVersion', 'artifactHash', 'bytes', 'passId', 'state'];
const PASS_ID = /^p([1-9][0-9]*)$/;
const CLAIM_KEYS = ['leaseId', 'nonce', 'to', 'amountOs', 'payloadDigest', 'expiresAt'];
const CLAIM_KEYS_CONFIRMED = [...CLAIM_KEYS, 'confirmTxAt'];
const LEASE_ID = /^[a-f0-9]{32}$/;
const LEASE_HASH = /^[a-f0-9]{64}$/;
const validUsed = nonce => Number.isSafeInteger(nonce) && nonce > 0;
const validIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const passNumber = value => {
  const match = typeof value === 'string' && PASS_ID.exec(value);
  const n = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(n) ? n : null;
};

function ownEndedClaim(claim, { leaseHash, nonce, payee, amountOs, payloadDigest, at }) {
  if (typeof claim !== 'object' || claim === null || Array.isArray(claim)) return false;
  const keys = Object.keys(claim), expected = Object.hasOwn(claim, 'confirmTxAt') ? CLAIM_KEYS_CONFIRMED : CLAIM_KEYS;
  if (keys.length !== expected.length || !expected.every((name) => Object.hasOwn(claim, name))) return false;
  if (typeof claim.leaseId !== 'string' || !LEASE_ID.test(claim.leaseId) || sha256Hex(claim.leaseId) !== leaseHash) return false;
  if (!validIso(claim.expiresAt) || !(Date.parse(claim.expiresAt) <= at)) return false;
  if (Object.hasOwn(claim, 'confirmTxAt') && !validIso(claim.confirmTxAt)) return false;
  return claim.nonce === nonce && claim.to === payee && claim.amountOs === amountOs && claim.payloadDigest === payloadDigest;
}

function ownSignedRow(key, value, { lane, copy, leaseHash }) {
  const prefix = `eb/${encodeURIComponent(lane)}/`;
  if (!key.startsWith(prefix) || value?.state !== 'signed' || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== SIGNED_ROW_KEYS.length || !SIGNED_ROW_KEYS.every((name) => Object.hasOwn(value, name))) return false;
  if (value.lane !== lane || value.kind !== 'native' || value.paidWrite !== true || passNumber(value.passId) === null
    || typeof value.operationId !== 'string' || !value.operationId || sha256Hex(value.operationId) !== leaseHash
    || typeof value.debitOs !== 'string' || !DECIMAL.test(value.debitOs)
    || typeof value.pinVersion !== 'string' || !value.pinVersion
    || typeof value.artifactHash !== 'string' || typeof value.bytes !== 'string') return false;
  if (key !== `${prefix}${value.artifactHash}/${value.passId}/signed`) return false;
  let raw, tx;
  try {
    raw = Buffer.from(value.bytes, 'base64');
    if (raw.toString('base64') !== value.bytes) return false;
    tx = JSON.parse(raw.toString('utf8'));
  } catch { return false; }
  return sha256Hex(raw) === value.artifactHash
    && sha256Hex(JSON.stringify(tx?.content)) === copy.hash && isDeepStrictEqual(tx, copy)
    && raw.toString('utf8') === JSON.stringify(tx);
}

// Wallet tuples retain the address even in encoded dispatch keys. Native intents are keyed by hash alone.
function walletRecords(entries, wallet, intent) {
  return new Map(entries.filter(([key, value]) => {
    const content = value?.signedTransaction?.content;
    if (key.startsWith('devnet/native-') && (typeof content?.from !== 'string' || !PAYER.test(content.from))) throw new Error(UNREADABLE);
    return key === intent || key.includes(wallet) || content?.from === wallet || content?.from_ed25519_address === wallet
      || (typeof value?.lane === 'string' && value.lane.includes(wallet));
  }));
}

/** Whether a purchase with this status has its payment handed out and not settled. */
export const paymentIsOut = (status) => HANDED_OUT.includes(status);

/** SQL predicate (for `operations` aliased as `o`) true when a transaction hash was reported for the purchase. */
export const REPORTED_HASH_SQL = `EXISTS (SELECT 1 FROM purchase_wallet_reports WHERE operation_id = o.id AND tx_hash IS NOT NULL)
  OR EXISTS (SELECT 1 FROM write_coordinates WHERE operation_id = o.id AND reported_tx_hash IS NOT NULL)`;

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
function signOfPayment(entries, { wallet, lane, nonce, ownClaim }) {
  const reaches = (tx) => !(Number(tx.content.nonce) < nonce), claims = listed(entries, CLAIMS, wallet);
  if (!claims) return UNREADABLE;
  if (claims.some((claim) => claim.nonce === nonce && !ownClaim?.(claim))) return CLAIMED;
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

// The client checks the retained transaction, the node's nonce rule, the second failure read and
// membership of the hash in the confirmed block. Require an explicit recorded result for this block too.
async function failedProof({ source, terms, wallet, copy, saved, last, keepUsed, lane, operationId, leaseHash, payloadDigest }) {
  const { hash, content, signature } = copy, { network, domain: { chainIdentity } } = terms;
  const bound = value => value?.network === network && value.chainIdentity === chainIdentity;
  if (!LEASE_HASH.test(leaseHash ?? '') || !bound(source.pins) || !bound(await source.observeBinding()) || content.from !== wallet
    || content.from_ed25519_address !== wallet) return null;
  const intent = 'devnet/native-transfer/' + hash, journal = source.journal;
  for (const key of [intent, lane]) {
    const row = await journal.get(key);
    if (row?.hash !== hash || row.nonce !== saved.expected_nonce || !bound(row.networkBinding)
      || !['broadcast-started', 'broadcast-accepted', 'failed'].includes(row.stage) || !isDeepStrictEqual(row.signedTransaction, copy)) return null;
  }
  const status = await readNode(source, 'getTransactionStatus', { hash }), block = status?.blockNumber;
  if (!['included', 'failed'].includes(status?.state) || !Number.isSafeInteger(status.resultCommittedInBlock)
    || resultRecorded({ ...status, state: 'included' }, block) !== true) return null;
  const body = await readNode(source, 'getTxByHash', { hash });
  if (body?.hash !== hash || body.blockNumber !== block || body.status !== 'failed'
    || !answeredPaymentMatches(body, content, hash)
    || (Object.hasOwn(body, 'signature') && !isDeepStrictEqual(body.signature, signature))) return null;
  const info = await readNode(source, 'getNetworkInfo', {});
  const signed = message => verifyDemosSignature({ address: wallet, message, signature: signature.data });
  if (!signed(hash) && !(info?.forks?.signatureDomain?.activated === true && Number.isSafeInteger(info.chainId)
    && info.chainId >= 0 && signed(`demos-tx:v1:${info.chainId}:${hash}`))) return null;
  const fence = saved.nonce_fence;
  const result = await source.binding({ phase: 'readback', address: wallet, hash, failedNonceFence: fence, keepUsed,
    ...(last === fence ? {} : { numberUsed: last }) });
  if (result?.disposition !== 'failed' || !result.resolved || result.hash !== hash || result.nonce !== saved.expected_nonce
    || (last !== fence && result.usedByFailure !== true)) return null;
  const failed = await journal.get(intent);
  if (failed.stage !== 'failed' || failed.failure?.blockNumber !== block || failed.failure.nonceFence !== fence
    || !isDeepStrictEqual(failed, await journal.get(lane)) || !isDeepStrictEqual(failed.signedTransaction, copy)) return null;
  const key = CANCELLED.prefix + JSON.stringify([network, chainIdentity, wallet]);
  const previous = await journal.get(key), prior = previous?.transfers ?? [];
  const own = prior.filter(t => t.operationId === operationId);
  if (own.length > 1) return null;
  // Ask the client for one fresh entry on the in-memory copy, keeping the durable list intact on a retry.
  if (own.length) await journal.put(key, { ...previous, transfers: prior.filter(t => t.operationId !== operationId) });
  // Only the two retained rows and the exact own-lane signing rows of this failed transaction are resolved by the proof.
  const unissued = async () => {
    const all = await journal.entries(), at = Date.now();
    const ownRows = all.filter(([name, value]) => ownSignedRow(name, value, { lane, copy, leaseHash }));
    const numbers = ownRows.map(([, value]) => passNumber(value.passId)).sort((a, b) => a - b);
    const contiguous = numbers.every((n, index) => n === index + 1);
    const sameRun = contiguous && ownRows.every(([, value]) => value.operationId === ownRows[0][1].operationId
      && value.debitOs === ownRows[0][1].debitOs && value.pinVersion === ownRows[0][1].pinVersion);
    const skip = new Set([intent, lane, ...(sameRun ? ownRows.map(([name]) => name) : [])]);
    const ownClaim = (claim) => ownEndedClaim(claim, { leaseHash, nonce: content.nonce, payee: content.to, amountOs: String(content.amount), payloadDigest, at });
    return !signOfPayment(all.filter(([name]) => !skip.has(name)), { wallet, lane, nonce: content.nonce, ownClaim });
  };
  const cancelled = await source.cancelNativeTransfer({ address: wallet, operationId, payload: JSON.parse(saved.payload), unissued });
  if (!cancelled.cancelled) return null;
  const list = await journal.get(key), matches = list.transfers.filter(t => t.operationId === operationId), [entry] = matches;
  if (matches.length !== 1 || own.some(t => !validIso(t.cancelledAt) || !isDeepStrictEqual(t, { ...entry, cancelledAt: t.cancelledAt }))) return null;
  return { intent, failed, key, list: own.length ? null : { ...list, transfers: [...prior, entry] },
    proof: { txHash: hash, txStatus: 'failed', blockNumber: block, resultCommittedInBlock: status.resultCommittedInBlock,
      nonceFence: fence, txNonce: content.nonce, usedByFailure: result.usedByFailure === true } };
}

/**
 * Returns `cancelPayment`. `closePayment()` gives the server's closing action, and `payerNonce(wallet)` resolves the number of
 * the wallet's last transaction as the chain answers it.
 *
 * `cancelPayment` runs under the purchase's own journal lock and takes the payer's lane lock inside it, as the client does.
 * `read()` returns the held purchase after every check that each cancel makes, `end(status, reason, message)` ends it inside the
 * caller's transaction, `refuse(detail)` throws, and `done(result)` gets the result once it is saved. A confirmed grant
 * needs its own failure proof. Before signing the grant closes only at the saved fence with a clear journal.
 */
export function createRestartPaymentCancel({ db, ops, closePayment, payerNonce, openSource }) {
  const confirmedHash = createConfirmedHashReader({ db }), coordinates = createCoordinateStore({ db });
  const savedPayment = db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?');

  return async function cancelPayment({ accountId, operationId, wallet, journal, beforeClose, read, end, refuse, done }) {
    const initial = read(), { terms } = initial, saved = savedPayment.get(operationId);
    if (!saved) refuse('the saved payment is missing');
    let digest;
    try { digest = transferDigest(JSON.parse(saved.payload).content); } catch { refuse('the saved payment is unreadable'); }
    // The chain is asked before the locks, as the client's own cancel does.
    let last;
    try { last = await payerNonce(wallet); } catch { refuse('the number of the wallet\'s last transaction could not be read'); }
    const hash = confirmedHash(operationId);
    // Without a source for the failure proof, a confirmed payment stays as it is and nothing is saved for it.
    if (hash && !openSource) refuse('the outcome of this payment is unknown');
    const reported = initial.row.status === 'broadcast_reported';
    if (reported && (!hash || saved.reported_tx_hash !== hash)) refuse('the outcome of this payment is unknown');
    if (!hash && last !== saved.nonce_fence) {
      refuse(last > saved.nonce_fence ? 'the wallet has sent a transaction since this payment was handed out' : 'the number of the wallet\'s last transaction is not the one saved with this payment');
    }
    const { network } = terms, chainIdentity = terms.domain?.chainIdentity, lane = nativeWalletLaneKey({ network, chainIdentity }, wallet);

    await journal.withWalletLock(lane, async () => {
      const entries = await journal.entries().catch(() => refuse(UNREADABLE));
      if (hash) {
        const unknown = () => refuse('the outcome of this payment is unknown');
        const input = { step: 'failure', operationId, accountId, payer: wallet, network, chainIdentity, payloadHash: saved.payload_hash,
          payloadDigest: digest, nonceFence: saved.nonce_fence, ownEntry: null };
        const fence = saved.nonce_fence;
        // Look again under the write lock at every boundary, including the last status update.
        function checked(expected) {
          const { row, rec } = read();
          if (!isDeepStrictEqual(row, initial.row) || !isDeepStrictEqual(rec, initial.rec)
            || !isDeepStrictEqual(savedPayment.get(operationId), expected)
            || coordinates.unresolvedForSender(wallet, operationId, [...HANDED_OUT, 'broadcast_reported']).length
            || db.prepare('SELECT 1 FROM wallet_nonce_consumptions WHERE lower(from_address)=lower(?) AND network=? AND nonce=? AND (tx_hash<>? OR operation_id<>?)')
              .get(wallet, network, saved.expected_nonce, hash, operationId)
            || db.prepare('SELECT 1 FROM purchase_wallet_reports WHERE operation_id=? AND tx_hash IS NOT NULL AND tx_hash<>?').get(operationId, hash)
            || coordinates.verifiedOwnerOf(hash) !== null
            || ops.history(operationId).some(({ data }) => data.txHash != null && data.txHash !== hash)) unknown();
          const copy = closePayment()(input);
          if (copy?.hash !== hash) unknown();
          return copy;
        }
        const highest = () => ops.history(operationId).reduce((max, { data }) => {
          if (Object.hasOwn(data, 'usedNonce') && !validUsed(data.usedNonce)) unknown();
          const numbers = [data.nonce, data.usedNonce].filter(value => value != null);
          if (!numbers.every(value => Number.isSafeInteger(value) && value >= 0)) unknown();
          return Math.max(max, ...numbers);
        }, fence);
        const keepUsed = nonce => transaction(db, () => {
          if (!validUsed(nonce)) unknown();
          checked(saved);
          if (nonce > highest()) ops.record(operationId, 'cancel_deferred', { usedNonce: nonce });
        });
        try {
          const copy = transaction(db, () => checked(saved));
          if (saved.verified_at !== null || (saved.reported_tx_hash !== null && saved.reported_tx_hash !== hash)
            || (saved.reported_tx_hash === null ? saved.reported_at !== null : !Number.isFinite(Date.parse(saved.reported_at)))
            || !Number.isSafeInteger(last) || last < fence
            || !listed(entries, CLAIMS, wallet) || !listed(entries, CANCELLED, wallet)) unknown();
          if (saved.observation !== null) {
            const seen = JSON.parse(saved.observation);
            const status = seen.observation?.status;
            const unfinished = saved.reported_tx_hash === hash && seen.txStatus == null && seen.slotConsumed === false
              && (['pending', 'not-found', 'unavailable', 'malformed'].includes(status)
                || (status === 'included' && seen.observation?.sourceDisposition === 'failed'));
            if (seen.txHash !== hash || (seen.observation?.txHash != null && seen.observation.txHash !== hash)
              || (seen.txStatus !== 'failed' && !unfinished) || seen.slotConsumed || seen.signedByAlternateKey) unknown();
          }
          if (last > fence) keepUsed(last);
          if (highest() !== last || last > saved.expected_nonce) unknown();
          const source = await openSource(journal, entries, terms);
          if (!source) unknown();
          // A missing, second or incomplete grant gives no lease hash, and the proof below is then refused before it asks the node.
          const leaseHash = savedGrant(db, operationId, 'pay')?.lease_hash;
          let result;
          try { result = await failedProof({ source, terms, wallet, copy, saved, last, keepUsed, lane, operationId, leaseHash, payloadDigest: digest }); }
          finally { await source.close(); }
          if (!result || !isDeepStrictEqual(walletRecords(entries, wallet, result.intent),
            walletRecords(await journal.entries(), wallet, result.intent))) unknown();
          const { intent, failed, key, list, proof } = result;
          const recheck = expected => {
            if (!isDeepStrictEqual(checked(expected), copy) || highest() !== (proof.usedByFailure ? saved.expected_nonce : fence)) unknown();
          };
          // Store the proof first. An interruption leaves the purchase held and the next cancel rechecks it.
          const observed = transaction(db, () => {
            recheck(saved);
            if (!saved.reported_tx_hash && !coordinates.reportHash(operationId, hash)) unknown();
            if (!coordinates.recordObservation(operationId, proof, false)) unknown();
            return savedPayment.get(operationId);
          });
          if (list) {
            read();
            await journal.put(key, list);
          }
          read();
          await journal.put(intent, failed);
          read();
          await journal.put(lane, failed);
          done(transaction(db, () => {
            recheck(observed);
            ops.record(operationId, 'payment_failure_checked', proof);
            return end(initial.row.status, FAILED_PAYMENT_REASON, failedPaymentText(operationId), { proof: { txHash: hash, nonceFence: fence } });
          }));
        } catch (error) {
          if (['writes_stopped', 'recovery_held', 'not_found'].includes(error?.code)) throw error;
          unknown();
        }
        return;
      }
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
      // The final chain observation follows the nonce and journal reads under both locks.
      if (beforeClose) await beforeClose();
      // The stop, the buyer and the recovery row are read again in the same turn as the close, and again with the free.
      read();
      ask('close', 'closed');
      done(transaction(db, () => {
        const { row } = read();
        ask('finish', 'checked');
        // The client reads the fence in both events before it lets this buyer order the Listing again without a review.
        const nonceFence = saved.nonce_fence;
        ops.record(operationId, 'payment_close_checked', { payloadHash: saved.payload_hash, nonceFence });
        return end(row.status, PAYMENT_CANCEL_REASON, `Cancelled ${operationId}. Its payment was never released for signing, and it can no longer be signed or sent here.`, { proof: { nonceFence } });
      }));
    });
  };
}
