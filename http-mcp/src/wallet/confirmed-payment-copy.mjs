// Saves, reads and compares the exact signed transaction copy of a confirmed native payment.
// The copy is stored as an operation event in the same SQLite database transaction as the grant's
// confirmation, preserving the exact key order of `transaction.content`, and verified against
// the grant's pinned content hash and canonical digest whenever it is read back.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { sameWallet } from './signed-relay-request.mjs';

/** The event that holds the copy. Its name says that a signed copy is saved, not that the payment was sent or is on the chain. */
export const CONFIRMED_PAYMENT_COPY_EVENT = 'payment_signed_copy_saved';

const HASH = /^[a-f0-9]{64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const OS_PER_DEM = 1000000000n;
const TX_KEYS = ['content', 'signature', 'hash', 'status', 'blockNumber'];
const RECORD_KEYS = ['capabilityHash', 'operationId', 'wallet', 'confirmedHash', 'canonicalHash', 'transaction'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const digest = (value) => sha256Hex(canonicalize(value));

/** Normalizes a canonical decimal OS string or non-negative whole-DEM integer to an OS decimal string, or null. */
export function osString(value) {
  if (typeof value === 'string' && DECIMAL.test(value)) return value;
  if (Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)) return String(BigInt(value) * OS_PER_DEM);
  return null;
}

function validSignedPayment(transaction, { wallet, hash, canonicalHash }) {
  if (!exactKeys(transaction, TX_KEYS) || !isObject(transaction.content) || !isObject(transaction.signature)) return false;
  if (transaction.content.type !== 'native' || !sameWallet(transaction.content.from, wallet)) return false;
  if (transaction.signature.type !== 'ed25519' || typeof transaction.signature.data !== 'string') return false;
  if (transaction.hash !== hash) return false;
  try {
    return sha256Hex(JSON.stringify(transaction.content)) === hash && digest(transaction) === canonicalHash;
  } catch {
    return false;
  }
}

/**
 * Saves the confirmed payment transaction into `operation_events` inside the caller's active database
 * transaction. Preserves the exact key order of `transaction.content` and refuses to replace an
 * existing copy or save bytes that differ from `hash` or `canonicalHash`.
 */
export function saveConfirmedPaymentCopy({ db, operationId, capabilityHash, wallet, hash, canonicalHash, transaction, now }) {
  if (db?.isTransaction !== true) throw new Error('confirmed_payment_copy_requires_transaction');
  if (typeof operationId !== 'string' || !operationId || typeof wallet !== 'string' || !wallet
    || typeof capabilityHash !== 'string' || !HASH.test(capabilityHash)
    || typeof hash !== 'string' || !HASH.test(hash)
    || typeof canonicalHash !== 'string' || !HASH.test(canonicalHash)
    || typeof now !== 'function') {
    throw new Error('confirmed_payment_copy_input_invalid');
  }
  if (!validSignedPayment(transaction, { wallet, hash, canonicalHash })) {
    throw new Error('confirmed_payment_copy_mismatch');
  }
  const existing = db.prepare('SELECT 1 FROM operation_events WHERE operation_id=? AND type=? LIMIT 1')
    .get(operationId, CONFIRMED_PAYMENT_COPY_EVENT);
  if (existing) throw new Error('confirmed_payment_copy_exists');
  const record = JSON.stringify({ capabilityHash, operationId, wallet, confirmedHash: hash, canonicalHash, transaction });
  const result = db.prepare(`INSERT INTO operation_events (operation_id, seq, at, type, data)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM operation_events WHERE operation_id=?`)
    .run(operationId, new Date(now()).toISOString(), CONFIRMED_PAYMENT_COPY_EVENT, record, operationId);
  if (result.changes !== 1) throw new Error('confirmed_payment_copy_save_failed');
}

/**
 * Reads and verifies the single confirmed payment copy saved for the named purchase and grant.
 * Returns the verified transaction object, or null when missing, duplicated, damaged or mismatched.
 */
export function readConfirmedPaymentCopy({ db, operationId, capabilityHash, wallet, confirmedHash, confirmedCanonicalHash }) {
  try {
    if (typeof db?.prepare !== 'function' || typeof operationId !== 'string' || !operationId
      || typeof wallet !== 'string' || !wallet
      || typeof capabilityHash !== 'string' || !HASH.test(capabilityHash)
      || typeof confirmedHash !== 'string' || !HASH.test(confirmedHash)
      || typeof confirmedCanonicalHash !== 'string' || !HASH.test(confirmedCanonicalHash)) {
      return null;
    }
    const rows = db.prepare('SELECT data FROM operation_events WHERE operation_id=? AND type=? ORDER BY seq')
      .all(operationId, CONFIRMED_PAYMENT_COPY_EVENT);
    if (rows.length !== 1) return null;
    const record = JSON.parse(rows[0].data);
    if (!exactKeys(record, RECORD_KEYS)) return null;
    if (record.capabilityHash !== capabilityHash || record.operationId !== operationId
      || !sameWallet(record.wallet, wallet) || record.confirmedHash !== confirmedHash
      || record.canonicalHash !== confirmedCanonicalHash) {
      return null;
    }
    return validSignedPayment(record.transaction, { wallet, hash: confirmedHash, canonicalHash: confirmedCanonicalHash })
      ? record.transaction
      : null;
  } catch {
    return null;
  }
}

const projectedDecimal = (actual, expected) => Number.isSafeInteger(actual) && actual >= 0 && !Object.is(actual, -0)
  && typeof expected === 'string' && DECIMAL.test(expected) && String(actual) === expected;

/** Compares a node's executed native transaction content with the retained signed content. */
export function executedPaymentMatches(actual, expected, hash, path = []) {
  const key = path.at(-1) ?? '';
  if (path.length === 1 && ['nonce', 'timestamp'].includes(key) && typeof actual === 'string' && DECIMAL.test(actual)
    && Number.isSafeInteger(expected) && expected >= 0 && actual === String(expected)) return true;
  if (path.length === 1 && key === 'amount' && projectedDecimal(actual, expected)) return true;
  if (path.length === 2 && path[0] === 'transaction_fee' && ['network_fee', 'rpc_fee', 'additional_fee'].includes(key)
    && projectedDecimal(actual, expected)) return true;
  if (path.length === 3 && path[0] === 'gcr_edits' && DECIMAL.test(path[1])
    && key === 'txhash' && expected === '' && actual === hash) return true;
  if (actual === expected) return true;
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object' || Array.isArray(actual) !== Array.isArray(expected)) return false;
  const members = Object.entries(actual), wanted = new Map(Object.entries(expected));
  return members.length === wanted.size
    && members.every(([member, value]) => wanted.has(member) && executedPaymentMatches(value, wanted.get(member), hash, [...path, member]));
}

/** Compares a transaction as the node answers it with its signed content. The node answers the signed reference block in `attrs`, beside the content. */
export function answeredPaymentMatches({ content, attrs }, signed, hash) {
  const beside = isObject(content) && !Object.hasOwn(content, 'reference_block') && Object.hasOwn(signed, 'reference_block');
  return executedPaymentMatches(beside ? { ...content, reference_block: attrs?.reference_block } : content, signed, hash);
}

/** Verifies an included observation's operational facts and finality against a confirmed payment copy. */
export function samePaymentFacts(seen, copy, hash) {
  if (!isObject(seen) || seen.status !== 'included' || seen.execution !== 'executed' || seen.txHash !== hash) return false;
  if (!Number.isSafeInteger(seen.blockNumber) || seen.blockNumber < 0) return false;
  if (!Number.isSafeInteger(seen.includedAt) || seen.includedAt < 0) return false;
  const content = copy?.content;
  if (!isObject(content) || !Number.isSafeInteger(seen.nonce) || seen.nonce !== content.nonce) return false;
  const expectedAmount = osString(content.amount);
  const expectedPayer = content.from_ed25519_address ?? content.from;
  return expectedAmount !== null && seen.amountOs === expectedAmount
    && sameWallet(seen.payer, expectedPayer) && sameWallet(seen.payee, content.to);
}

const isBlock = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

/**
 * Whether the node has recorded the result of the block that includes a transaction, read from its `getTransactionStatus`
 * answer: true, or false while the record is still to come. Null for an answer that names another block than `blockNumber`
 * or has any other form. A node that does not report `resultCommittedInBlock` is taken at its inclusion.
 */
export function resultRecorded(answer, blockNumber) {
  if (!isObject(answer) || answer.state !== 'included' || !isBlock(answer.blockNumber) || answer.blockNumber !== blockNumber) return null;
  const members = Object.keys(answer).length, { checkedThroughBlock: checked, resultCommittedInBlock: recorded } = answer;
  if (members === 2) return true;
  if (!isBlock(checked) || checked < blockNumber) return null;
  if (members === 3) return true;
  if (members !== 4 || !Object.hasOwn(answer, 'resultCommittedInBlock') || blockNumber === 0) return null;
  if (recorded === null) return checked === blockNumber ? false : null;
  return recorded === blockNumber + 1 && checked >= recorded ? true : null;
}

/** Checks that an observation and its fetched confirmed transaction body both match the saved signed copy. */
export function confirmedCopyMatchesChain({ seen, body, copy, hash }) {
  if (!samePaymentFacts(seen, copy, hash)) return false;
  if (!isObject(body) || Object.hasOwn(body, 'response')) return false;
  if (body.hash !== hash || body.status !== 'confirmed' || body.blockNumber !== seen.blockNumber) return false;
  return answeredPaymentMatches(body, copy.content, hash);
}
