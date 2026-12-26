// Whether an Agreement request that a wallet fetched can still reach the chain. `proveRequestSpent` reads that from the chain alone,
// and `createFetchedRequestCheck` ends the purchase on that proof when the server's own records show no signature either. Nothing
// here signs or sends. One node answers every read, and anything unread, partial or behind proves nothing.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { retireRequest } from '../portal/agreement-create-evidence.mjs';
import { resultRecorded } from '../wallet/confirmed-payment-copy.mjs';
import { verifyDemosTransactionSignature } from '../wallet/demos-transaction-signature.mjs';
import { readNode } from './chain-reader.mjs';
import { RECHECK_BOUNDS } from './restart-readback.mjs';

const asInteger = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : value;
const asDecimal = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0) ? String(value) : value;

// The SDK hashes the signed wire content in insertion order. Confirmation fields belong to the envelope.
function signedContentOf(content, hash, pins) {
  const matches = candidate => sha256Hex(JSON.stringify(candidate)) === hash;
  if (matches(content)) return content;

  // Execution can fill the edit hashes and render integers in another JSON type. Restore only those carriers in a copy.
  const wire = structuredClone(content), storage = wire.type === 'storageProgram';
  wire.nonce = asInteger(wire.nonce);
  wire.timestamp = asInteger(wire.timestamp);
  const edits = Array.isArray(wire.gcr_edits) ? wire.gcr_edits : [];
  for (const edit of edits) {
    if (edit.txhash === hash) edit.txhash = '';
    if (storage && edit.type === 'nonce') edit.amount = asInteger(edit.amount);
  }
  if (matches(wire)) return wire;

  // Storage CREATEs can carry decimal strings for amounts signed as legacy integers.
  for (const amount of storage ? [asDecimal, asInteger] : [asDecimal]) {
    wire.amount = amount(wire.amount);
    const fee = wire.transaction_fee;
    if (fee) {
      fee.network_fee = amount(fee.network_fee);
      fee.rpc_fee = amount(fee.rpc_fee);
      fee.additional_fee = amount(fee.additional_fee);
    }
    if (storage) for (const edit of edits) if (edit.type === 'balance') edit.amount = amount(edit.amount);
    if (matches(wire)) return wire;

    // The client appends both pins after the fee. The portal stores the payload in canonical order before signing.
    if (storage && wire.data?.[1]?.operation === 'CREATE_STORAGE_PROGRAM' && !Object.hasOwn(wire, 'network') && !Object.hasOwn(wire, 'chainIdentity')) {
      const entries = Object.entries(wire);
      const network = ['network', pins.network], identity = ['chainIdentity', pins.chainIdentity];
      if (entries[0][0] === 'amount') {
        entries.splice(1, 0, identity);
        entries.splice(entries.findIndex(([key]) => key === 'nonce'), 0, network);
      } else {
        entries.splice(entries.findIndex(([key]) => key === 'transaction_fee') + 1, 0, network, identity);
      }
      const bound = Object.fromEntries(entries);
      if (matches(bound)) return bound;
    }
  }
  return null;
}

/**
 * Resolves the proof that `request` can never be included, or null. `nonce` names an included transaction that `wallet` signed with
 * the request's own account number and that is not the request; `absence` names the block at which the request's address was read as
 * empty, that transaction's block or a later one. The transaction counts once its status names the block that committed its result and
 * its body, read after that, is confirmed in the same block. `source` is a keyless purchase source of the request's own chain. Never rejects.
 */
export async function proveRequestSpent({ source, request, wallet, signal }) {
  try {
    const { content: planned } = request.transaction, { nonce, to: storageAddress } = planned, { pins } = source;
    if (pins.network !== request.network || pins.chainIdentity !== planned.chainIdentity) return null;
    // The history of the wallet, whatever kind its transactions have. It only names the one to read.
    const { status, hash } = await source.chainReader().findTransferAtNonce(wallet, nonce, { signal });
    if (status !== 'found') return null;
    // The status is read first, so that the body below is the one after the result of its block was committed.
    const result = await readNode(source, 'getTransactionStatus', { hash }, signal);
    const { content: reported, signature, blockNumber, ...body } = await readNode(source, 'getTxByHash', { hash }, signal);
    if (body.hash !== hash || body.status !== 'confirmed') return null;
    const content = signedContentOf(reported, hash, pins);
    if (!content) return null;
    const networkInfo = await readNode(source, 'getNetworkInfo', {}, signal);
    if (content.from !== wallet || (content.from_ed25519_address ?? wallet) !== wallet
      || String(content.nonce) !== String(nonce) || content.to === storageAddress || canonicalize(content.data) === canonicalize(planned.data)
      || signature.type !== 'ed25519' || verifyDemosTransactionSignature({ networkInfo, hash, signature: signature.data, publicKey: wallet }) !== 'valid'
      || resultRecorded(result, blockNumber) !== true || !Object.hasOwn(result, 'resultCommittedInBlock')) return null;
    const { asOfBlock, proofs } = await readNode(source, 'getStorageProof', { storageAddresses: [storageAddress] }, signal);
    if (!Number.isSafeInteger(asOfBlock) || asOfBlock < blockNumber || proofs.length !== 1 || proofs[0].storageAddress !== storageAddress || proofs[0].record !== null) return null;
    return { nonce: { planned: nonce, transaction: { hash, blockNumber } }, absence: { storageAddress, blockNumber: asOfBlock } };
  } catch { return null; }
}

// Whether the wallet journal holds signed bytes of the request, in the wallet's lane or in the client's plan.
const hasSignedCopy = (entries, { logicalAddress, transaction: { content: { to } } }) => entries.some(([, value]) => value?.approved?.logicalAddress === logicalAddress
  || [value?.signedTransaction, value?.authorizedTransaction].some(signed => signed?.content?.to === to));

/**
 * Returns `readRequestProof(operationId)`, the proof above for the saved request of a purchase or null, and `retireFetched(operationId)`,
 * which resolves true once the purchase is over on that proof. The retire route asks for the first. The second runs at a No, a check and
 * a sign step of the purchase, and at every release of its wallet: a cancel in the chat, the next purchase, and the end or a view of another
 * purchase that ended unpaid. In one server one read of a purchase runs at a time, and after each the next one waits as a re-check after a
 * restart does. While `stopped()` is true nothing is read or saved. `openSource` opens a source that is closed again.
 */
export function createFetchedRequestCheck({ delivery, journalOf, recorderOf, openSource, stopped, now }) {
  const running = new Map(), limits = new Map(), { limit, basePauseMs, maxPauseMs } = RECHECK_BOUNDS;
  async function read({ request, wallet }) {
    let source;
    try {
      source = await openSource();
      const proof = await proveRequestSpent({ source, request, wallet });
      return proof && !hasSignedCopy(await journalOf().entries(), request) && !stopped() ? proof : null;
    } catch { return null; } finally { await source?.close(); }
  }
  async function readRequestProof(operationId) {
    if (running.has(operationId)) return running.get(operationId);
    const fetched = delivery.unsignedRequest(operationId), { tries, nextAt } = limits.get(operationId) ?? { tries: 0, nextAt: 0 };
    if (!fetched || !openSource || !journalOf() || stopped() || now() < nextAt) return null;
    const work = read(fetched).finally(() => {
      running.delete(operationId);
      limits.set(operationId, { tries: Math.min(tries + 1, limit), nextAt: now() + Math.min(maxPauseMs, basePauseMs * 2 ** tries) });
    });
    running.set(operationId, work);
    return work;
  }
  async function retireFetched(operationId) {
    if (delivery.forOperation(operationId)?.retirement === 'retired') return true;
    const fetched = delivery.unsignedRequest(operationId);
    if (!fetched || stopped()) return false;
    try {
      return (await retireRequest({ delivery, journal: journalOf(), recorder: recorderOf(), ...fetched, readRequestProof, mayRetire: proof => proof !== null && !stopped() })).state === 'retired';
    } catch { return false; }
  }
  return { readRequestProof, retireFetched };
}
