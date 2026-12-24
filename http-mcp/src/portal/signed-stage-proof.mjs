// A stored signature shows that the linked wallet signed the bare hash or
// the signature-domain text for the chain id supplied by the caller.
// Neither form establishes that a node would accept the transaction.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { normalizeDemosAddress } from '../wallet/demos-signature.mjs';
import { verifyDemosTransactionSignature } from '../wallet/demos-transaction-signature.mjs';

const OS_PER_DEM = 1_000_000_000n;
const GAS_OS = OS_PER_DEM;
const STORAGE_CHUNK_BYTES = 10_240;
const DEBIT_KEYS = ['storageFeeOs', 'gasOs', 'networkFeeOs', 'rpcFeeOs', 'additionalFeeOs', 'totalOs'];
const CONTENT_KEYS = ['type', 'from', 'from_ed25519_address', 'to', 'amount', 'data', 'nonce', 'timestamp',
  'transaction_fee', 'network', 'chainIdentity', 'gcr_edits', 'reference_block'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const decimal = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);

function hasKeys(value, keys) {
  return object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function osOf(value, postFork) {
  if (postFork) return decimal(value) ? BigInt(value) : null;
  return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * OS_PER_DEM : null;
}

function readDebit(debit) {
  if (!hasKeys(debit, DEBIT_KEYS) || !DEBIT_KEYS.every(key => decimal(debit[key]))) return null;
  return Object.fromEntries(DEBIT_KEYS.map(key => [key, BigInt(debit[key])]));
}

// The block height the SDK signs into every transaction. A retained request
// that already names a height must name the signed one. A signature made by an
// older SDK has no height and gets no proof, which never means "not sent".
function heightMatches(c, r) {
  const height = c.reference_block;
  return Number.isSafeInteger(height) && height >= 0
    && (!Object.hasOwn(r, 'reference_block') || r.reference_block === height);
}

// `savedRecord: true` is for comparing our own saved record: an older record has no height,
// so a signed record without the member passes if the saved request names none either.
// It proves nothing new. Everywhere else the height is required.
function membersMatch(c, r, savedRecord) {
  if (savedRecord === true && !Object.hasOwn(c, 'reference_block') && !Object.hasOwn(r, 'reference_block')) {
    return hasKeys(c, CONTENT_KEYS.filter(key => key !== 'reference_block'));
  }
  return hasKeys(c, CONTENT_KEYS) && heightMatches(c, r);
}

function storageFeeOs(payload) {
  const bytes = Buffer.byteLength(canonicalize(payload), 'utf8');
  return BigInt(Math.max(1, Math.ceil(bytes / STORAGE_CHUNK_BYTES))) * OS_PER_DEM;
}

function contentMatches(c, r, wallet, savedRecord) {
  if (!Array.isArray(r.data) || r.data.length !== 2 || r.data[0] !== 'storageProgram') return false;
  const op = r.data[1];
  return object(op) && op.operation === 'CREATE_STORAGE_PROGRAM' && object(op.data) && object(op.metadata)
    && typeof r.to === 'string' && r.to === op.storageAddress && normalizeDemosAddress(r.from) === wallet
    && Number.isSafeInteger(r.nonce) && r.nonce >= 1 && Number.isSafeInteger(r.timestamp)
    && !Object.hasOwn(r, 'gcr_edits') && (!Object.hasOwn(r, 'from_ed25519_address') || r.from_ed25519_address === wallet)
    && membersMatch(c, r, savedRecord) && c.type === 'storageProgram' && c.type === r.type
    && c.from === wallet && c.from_ed25519_address === wallet && c.to === r.to
    && c.nonce === r.nonce && c.timestamp === r.timestamp && c.network === r.network && c.chainIdentity === r.chainIdentity
    && JSON.stringify(c.data) === JSON.stringify(r.data);
}

function storageEditMatches(edit, op, wallet) {
  const { context } = edit;
  return hasKeys(edit, ['type', 'target', 'isRollback', 'txhash', 'context'])
    && edit.type === 'storageProgram' && edit.target === op.storageAddress
    && hasKeys(context, ['operation', 'sender', 'data']) && context.operation === op.operation && context.sender === wallet
    && hasKeys(context.data, ['variables', 'metadata']) && JSON.stringify(context.data.variables) === JSON.stringify(op)
    && JSON.stringify(context.data.metadata) === JSON.stringify(op.metadata);
}

function editsMatch(edits, op, wallet, storage, postFork) {
  if (!Array.isArray(edits) || edits.length !== 4
    || !edits.every(edit => edit?.isRollback === false && edit.txhash === '')) return false;
  const [charge, create, gas, nonce] = edits;
  const forWallet = edit => hasKeys(edit, ['type', 'operation', 'isRollback', 'account', 'txhash', 'amount'])
    && edit.account === wallet;
  const removes = (edit, os) => forWallet(edit) && edit.type === 'balance' && edit.operation === 'remove'
    && osOf(edit.amount, postFork) === os;
  return removes(charge, storage) && storageEditMatches(create, op, wallet) && removes(gas, GAS_OS)
    && forWallet(nonce) && nonce.type === 'nonce' && nonce.operation === 'add' && nonce.amount === 1;
}

function feesMatch(fees, debit, storage, postFork) {
  return debit && debit.storageFeeOs === storage && debit.gasOs === GAS_OS && debit.additionalFeeOs === 0n
    && hasKeys(fees, ['network_fee', 'rpc_fee', 'additional_fee', 'rpc_address']) && fees.rpc_address === null
    && osOf(fees.network_fee, postFork) === debit.networkFeeOs && osOf(fees.rpc_fee, postFork) === debit.rpcFeeOs
    && osOf(fees.additional_fee, postFork) === debit.additionalFeeOs
    && debit.totalOs === storage + GAS_OS + debit.networkFeeOs + debit.rpcFeeOs + debit.additionalFeeOs;
}

// The wallet replaces retained fields in place, then appends any new ones.
// Each edit has its own insertion order. Storage sorts those keys away.
function signerText(r, wallet, storage, debit, postFork, height) {
  const amount = os => postFork ? String(os) : Number(os / OS_PER_DEM);
  const op = r.data[1];
  return JSON.stringify({
    ...r, amount: amount(0n), from: wallet,
    transaction_fee: {
      network_fee: amount(debit.networkFeeOs), rpc_fee: amount(debit.rpcFeeOs),
      additional_fee: amount(debit.additionalFeeOs), rpc_address: null,
    },
    from_ed25519_address: wallet,
    gcr_edits: [
      { type: 'balance', operation: 'remove', isRollback: false, account: wallet, txhash: '', amount: amount(storage) },
      { type: 'storageProgram', target: r.to, isRollback: false, txhash: '',
        context: { operation: op.operation, sender: wallet, data: { variables: op, metadata: op.metadata } } },
      { type: 'balance', account: wallet, operation: 'remove', amount: amount(GAS_OS), txhash: '', isRollback: false },
      { type: 'nonce', operation: 'add', account: wallet, amount: 1, txhash: '', isRollback: false },
    ],
    ...(height === undefined ? {} : { reference_block: height }),
  });
}

function signatureValid(hash, signature, publicKey, chainId) {
  const valid = networkInfo => verifyDemosTransactionSignature({ networkInfo, hash, signature, publicKey }) === 'valid';
  return valid({ forks: { osDenomination: { activated: true } } })
    || (chainId !== undefined && valid({ chainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } }));
}

/** Resolves true for a linked wallet's signed retained CREATE and approved debit. Any mismatch or error resolves false. */
export async function signedStageMatchesRetained(input) {
  try {
    const { stage, retained, hash, chainId } = input;
    const { signedTransaction: signed, approved } = stage.record;
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || stage.hash !== hash || signed.hash !== hash) return false;
    if (!hasKeys(signed, ['content', 'signature', 'hash', 'status', 'blockNumber'])
      || signed.status !== '' || signed.blockNumber !== null || !hasKeys(signed.signature, ['type', 'data'])
      || signed.signature.type !== 'ed25519' || typeof signed.signature.data !== 'string'
      || !/^(0x)?[0-9a-f]{128}$/.test(signed.signature.data)) return false;

    const r = retained.transaction.content;
    if (!object(approved) || approved.nonce !== r.nonce
      || !['contentHash', 'envelopeHash', 'logicalAddress'].every(key =>
        typeof retained[key] === 'string' && approved[key] === retained[key])) return false;
    const wallet = normalizeDemosAddress(input.wallet);
    const c = signed.content;
    if (!contentMatches(c, r, wallet, input.savedRecord)) return false;
    const postFork = typeof c.amount === 'string';
    if (osOf(c.amount, postFork) !== 0n) return false;

    const op = r.data[1];
    const storage = storageFeeOs(op.data);
    if (!editsMatch(c.gcr_edits, op, wallet, storage, postFork)) return false;
    const debit = readDebit(approved.debit);
    if (!feesMatch(c.transaction_fee, debit, storage, postFork)) return false;
    return sha256Hex(signerText(r, wallet, storage, debit, postFork, c.reference_block)) === hash
      && signatureValid(hash, signed.signature.data, wallet, chainId);
  } catch {
    return false;
  }
}
