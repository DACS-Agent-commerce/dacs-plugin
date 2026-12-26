// Synchronous checks on parsed relay requests. The transport verifies the transaction
// signature in the node's domain. Here we verify the wallet headers and bind the
// original signed content to the retained payment or storage request.
import { isDeepStrictEqual } from 'node:util';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import * as createLimits from '../../public/portal/agreement-create-limits.mjs';
import { verifyDemosSignature } from './demos-signature.mjs';

const MAX_BYTES = 65536;
const CREATE_MAX_BYTES = createLimits.AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES ?? 204800;
const MAX_HEADER_BYTES = 512;
const AUTH_WINDOW_MS = 120000;
const STORAGE_CHUNK_BYTES = 10240;
const MAX_ARTIFACT_BYTES = 24576;
const OS_PER_DEM = 1000000000n;
const HASH = /^[a-f0-9]{64}$/;
const decimal = (value) => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => record(value) && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
const ok = Object.freeze({ ok: true });
const refused = (cause) => ({ ok: false, cause });
const invalidBody = () => refused('signed_relay_body_invalid');
const mismatch = () => refused('signed_relay_request_mismatch');
const invalidTx = () => refused('signed_relay_transaction_invalid');

function options(input) {
  if (!record(input)) throw new TypeError('signed_relay_input_invalid');
  return input;
}

function comparison(input) {
  const { wallet, feeCeilingOs } = options(input);
  if (typeof wallet !== 'string' || !decimal(feeCeilingOs)) throw new TypeError('signed_relay_input_invalid');
  return input;
}

const bare = (address) => address.toLowerCase().replace(/^0x/, '');

/** Returns whether two wallet strings match ignoring case and one prefix. Never throws. */
export function sameWallet(a, b) {
  return typeof a === 'string' && typeof b === 'string' && bare(a) === bare(b);
}

const bytes = (value) => typeof value === 'string' || value instanceof Uint8Array;

/** Checks the body first and then the retained bytes. Returns a refusal or throws for invalid options. */
export function checkSizes(input) {
  const { rawBody, retainedRequest, rawBodyLimit = MAX_BYTES } = options(input);
  if (!Number.isSafeInteger(rawBodyLimit) || rawBodyLimit < 1 || rawBodyLimit > CREATE_MAX_BYTES) throw new TypeError('signed_relay_input_invalid');
  for (const [value, cause, limit] of [[rawBody, 'signed_relay_body_too_large', rawBodyLimit], [retainedRequest, 'signed_relay_request_too_large', MAX_BYTES]]) {
    if (value == null) continue;
    if (!bytes(value)) return invalidBody();
    if (Buffer.byteLength(value) > limit) return refused(cause);
  }
  return ok;
}

/** Returns the verified identity, timestamp and replay hash or a refusal. Invalid server arguments throw. */
export function authenticateWallet(input) {
  const { headers, address, wallet, now } = options(input);
  if (typeof wallet !== 'string' || !Number.isFinite(now)) throw new TypeError('signed_relay_input_invalid');
  const { identity, timestamp, signature } = headers ?? {};
  const single = (value) => typeof value === 'string' && !value.includes(',') && Buffer.byteLength(value) <= MAX_HEADER_BYTES;
  if (![identity, timestamp, signature].every(single) || !sameWallet(address, wallet) || identity !== 'ed25519:' + address) {
    return refused('signed_relay_header_invalid');
  }
  if (!/^(0|[1-9][0-9]{0,15})$/.test(timestamp) || Math.abs(now - Number(timestamp)) > AUTH_WINDOW_MS) {
    return refused('signed_relay_timestamp_invalid');
  }
  const message = sha256Hex(identity + ':' + timestamp);
  if (!verifyDemosSignature({ address, message, signature })) return refused('signed_relay_signature_invalid');
  return { ok: true, authHash: sha256Hex(identity + '\n' + timestamp), identity, timestamp };
}

function validTransfer(value) {
  return exact(value, ['nonce', 'to', 'amountOs', 'payloadDigest'])
    && Number.isSafeInteger(value.nonce) && value.nonce >= 0 && typeof value.to === 'string'
    && decimal(value.amountOs) && typeof value.payloadDigest === 'string' && HASH.test(value.payloadDigest);
}

/** Returns a parsed bind, signature or claim, or a refusal. Invalid options throw. */
export function readBindingBody(input) {
  const { body } = options(input);
  const { address, phase } = body ?? {};
  if (!['bind', 'signature', 'broadcast'].includes(phase)) return refused('signed_relay_phase_refused');
  if (typeof address !== 'string') return invalidBody();
  const keys = ['address', 'phase'];
  if (phase === 'signature') {
    keys.push('binding');
    if (!record(body.binding)) return invalidBody();
    if (Object.hasOwn(body, 'transfer')) {
      keys.push('transfer');
      if (!validTransfer(body.transfer)) return invalidBody();
    }
  } else if (phase === 'broadcast') {
    keys.push('leaseId', 'hash');
    if (typeof body.leaseId !== 'string' || !/^[a-f0-9]{32}$/.test(body.leaseId)
      || typeof body.hash !== 'string' || !HASH.test(body.hash)) return invalidBody();
  }
  if (!exact(body, keys)) return invalidBody();
  return { ok: true, binding: null, transfer: null, leaseId: null, hash: null, ...body };
}

/** Returns success for a transfer matching the retained coordinate, else a refusal. Invalid options throw. */
export function checkTransfer(input) {
  const { transfer, coordinate } = options(input);
  return validTransfer(transfer) && transfer.nonce === coordinate?.expectedNonce
    && sameWallet(transfer.to, coordinate.target) && transfer.amountOs === coordinate.amountOs ? ok : invalidBody();
}

const TX_KEYS = ['content', 'signature', 'hash', 'status', 'blockNumber'];

/** Returns the signed transaction with its checked digest or a refusal. Invalid options throw. */
export function readSignedTransaction(input) {
  const { body } = options(input);
  const call = body?.params?.[0], phase = call?.extra;
  if (body?.method !== 'execute' || !['confirmTx', 'broadcastTx'].includes(phase)) return refused('signed_relay_phase_refused');
  if (!Array.isArray(body.params) || body.params.length !== 1) return invalidTx();
  const envelope = call.data?.response?.data;
  if (phase === 'broadcastTx' && envelope?.valid !== true) return invalidTx();
  const transaction = phase === 'confirmTx' ? call.data : envelope.transaction;
  if (!exact(transaction, TX_KEYS)) return invalidTx();
  const { content, signature, hash } = transaction;
  if (!record(content) || signature?.type !== 'ed25519' || typeof signature.data !== 'string'
    || typeof hash !== 'string' || !HASH.test(hash)) return invalidTx();
  try {
    if (sha256Hex(JSON.stringify(content)) !== hash) return invalidTx();
  } catch { return invalidTx(); }
  return { ok: true, phase, transaction, hash };
}

const FEE_KEYS = ['network_fee', 'rpc_fee', 'additional_fee', 'rpc_address'];
const feeShape = (fee) => exact(fee, FEE_KEYS) && fee.rpc_address === null;

// Numbers carry whole DEM. Decimal strings already count OS.
function os(value) {
  if (decimal(value)) return BigInt(value);
  return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * OS_PER_DEM : null;
}

function checkFees(fee, ceiling) {
  if (!feeShape(fee)) return mismatch();
  const amounts = [fee.network_fee, fee.rpc_fee, fee.additional_fee].map(os);
  return amounts.includes(null) || amounts.reduce((sum, amount) => sum + amount, 0n) > BigInt(ceiling)
    ? refused('signed_relay_fee_refused') : ok;
}

const CONTENT_KEYS = ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee'];
const CREATE_KEYS = [...CONTENT_KEYS, 'network', 'chainIdentity'];

// The block height the SDK signs into every transaction. A retained request
// that already names a height must name the signed one.
// This is a new signature: the height is required. Only the readback of our own
// saved record, in portal/signed-stage-proof.mjs, accepts an older one without it.
function heightMatches(retained, signed) {
  const height = signed.reference_block;
  return Number.isSafeInteger(height) && height >= 0
    && (!Object.hasOwn(retained, 'reference_block') || retained.reference_block === height);
}

function matchesBase(retained, signed, wallet, create) {
  const keys = create ? CREATE_KEYS : CONTENT_KEYS;
  const added = ['from_ed25519_address', 'gcr_edits', 'reference_block'];
  if (!create && Object.hasOwn(signed, 'custom_charges')) {
    if (signed.custom_charges !== null) return false;
    added.push('custom_charges');
  }
  const retainedKeys = [...keys,
    ...(record(retained) && create && Object.hasOwn(retained, 'from_ed25519_address') ? ['from_ed25519_address'] : []),
    ...(record(retained) && Object.hasOwn(retained, 'reference_block') ? ['reference_block'] : [])];
  if (!exact(retained, retainedKeys) || !exact(signed, [...keys, ...added]) || !heightMatches(retained, signed)) return false;
  if (create && Object.hasOwn(retained, 'from_ed25519_address') && !sameWallet(retained.from_ed25519_address, wallet)) return false;
  const fee = retained.transaction_fee;
  return feeShape(fee) && fee.network_fee === 0 && fee.rpc_fee === 0 && fee.additional_fee === 0
    && sameWallet(retained.from, wallet) && sameWallet(signed.from, wallet) && sameWallet(signed.from_ed25519_address, wallet)
    && signed.type === retained.type && Number.isSafeInteger(signed.nonce) && signed.nonce === retained.nonce
    && Number.isSafeInteger(signed.timestamp) && signed.timestamp === retained.timestamp
    && Array.isArray(signed.gcr_edits) && signed.gcr_edits.length === 4;
}

function accountEdit(edit, type, operation, account, amount, create) {
  return exact(edit, ['type', 'operation', 'isRollback', 'account', 'txhash', 'amount'])
    && edit.type === type && edit.operation === operation && edit.isRollback === false
    && sameWallet(edit.account, account) && typeof edit.txhash === 'string' && (!create || edit.txhash === '')
    && (type === 'nonce' ? edit.amount === 1 : os(edit.amount) === amount);
}

function editsMatch(content, debit, create) {
  const [first, second, gas, nonce] = content.gcr_edits;
  return accountEdit(first, 'balance', 'remove', content.from, debit, create)
    && (create ? storageEdit(second, content) : accountEdit(second, 'balance', 'add', content.to, debit, false))
    && accountEdit(gas, 'balance', 'remove', content.from, OS_PER_DEM, create)
    && accountEdit(nonce, 'nonce', 'add', content.from, null, create);
}

/** Checks a native send and its fee against a retained payload. Returns a refusal on mismatch. Invalid server arguments throw. */
export function comparePayment(input) {
  const { transaction, payload, expectedNonce, wallet, feeCeilingOs } = comparison(input);
  try {
    if (typeof payload !== 'string') return mismatch();
    const stored = JSON.parse(payload), signed = transaction.content;
    if (!exact(stored, TX_KEYS) || !matchesBase(stored.content, signed, wallet, false)) return mismatch();
    const { amount, to, data } = stored.content;
    const value = os(amount);
    if (signed.type !== 'native' || signed.nonce !== expectedNonce || signed.amount !== amount || value === null
      || !sameWallet(signed.to, to) || !isDeepStrictEqual(data, ['native', { nativeOperation: 'send', args: [to, amount] }])
      || JSON.stringify(signed.data) !== JSON.stringify(data) || !editsMatch(signed, value, false)) return mismatch();
    return checkFees(signed.transaction_fee, feeCeilingOs);
  } catch { return mismatch(); }
}

function storageEdit(edit, content) {
  if (!exact(edit, ['type', 'target', 'isRollback', 'txhash', 'context'])) return false;
  const { context } = edit, operation = content.data[1];
  return edit.type === 'storageProgram' && edit.target === content.to && edit.isRollback === false && edit.txhash === ''
    && exact(context, ['operation', 'sender', 'data']) && context.operation === 'CREATE_STORAGE_PROGRAM'
    && sameWallet(context.sender, content.from) && exact(context.data, ['variables', 'metadata'])
    && JSON.stringify(context.data.variables) === JSON.stringify(operation)
    && JSON.stringify(context.data.metadata) === JSON.stringify(operation.metadata);
}

const CREATE_KINDS = ['dacs-storage-anchor-create', 'devnet-agreement-storage-create'];
const REQUEST_KEYS = ['kind', 'profile', 'network', 'owner', 'artifactKind', 'jobId', 'logicalAddress', 'contentHash', 'envelopeHash', 'transaction'];
const zero = (amount) => amount === 0 || amount === '0';

function matchesCreate(retained, signed, wallet) {
  return matchesBase(retained, signed, wallet, true)
    && zero(retained.amount) && zero(signed.amount) && signed.type === 'storageProgram'
    && signed.from === retained.from && signed.to === retained.to && signed.network === retained.network
    && signed.chainIdentity === retained.chainIdentity && isDeepStrictEqual(signed.data, retained.data);
}

/** Checks a storage creation and its fees without rewriting the signed or retained bytes. Invalid server arguments throw. */
export function compareCreate(input) {
  const { transaction, requestBytes, wallet, feeCeilingOs } = comparison(input);
  try {
    if (!bytes(requestBytes)) return mismatch();
    const text = typeof requestBytes === 'string' ? requestBytes : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(requestBytes);
    const request = JSON.parse(text), signed = transaction.content;
    if (!exact(request, REQUEST_KEYS) || canonicalize(request) !== text || request.owner !== 'did:demos:agent:' + bare(wallet)
      || !exact(request.transaction, TX_KEYS) || !matchesCreate(request.transaction.content, signed, wallet)) return mismatch();
    const retained = request.transaction.content, operation = retained.data[1];
    if (!CREATE_KINDS.includes(request.kind) || request.network !== retained.network
      || !Array.isArray(retained.data) || retained.data.length !== 2 || retained.data[0] !== 'storageProgram'
      || operation.operation !== 'CREATE_STORAGE_PROGRAM' || operation.storageAddress !== retained.to
      || !record(operation.data) || !record(operation.metadata)) return mismatch();
    const storageBytes = Buffer.byteLength(canonicalize(operation.data));
    if (storageBytes > MAX_ARTIFACT_BYTES) return mismatch();
    const debit = BigInt(Math.max(1, Math.ceil(storageBytes / STORAGE_CHUNK_BYTES))) * OS_PER_DEM;
    if (!editsMatch(signed, debit, true)) return mismatch();
    return checkFees(signed.transaction_fee, feeCeilingOs);
  } catch { return mismatch(); }
}
