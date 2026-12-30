// A node double that holds storage CREATEs. It includes a CREATE only when it is broadcast or written by another party, one
// block each, and then answers the client's reads for its transaction, block, program and writer nonce.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { sha256Hex } from '@kynesyslabs/dacs';

const FIRST_BLOCK = 8, PROGRAM_PATH = '/storage-program/';
const ok = response => ({ result: 200, response });

/** `readNode` serves `openHeldTransport`. `include` adds a signed CREATE, `holds` tells whether one is included. */
export function createStorageNode(clock) {
  const blocks = [];
  const byHash = hash => blocks.find(({ signed }) => signed.hash === hash);
  const programs = () => blocks.map(({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  });
  const nonceOf = address => Math.max(0, ...blocks.filter(({ signed }) => signed.content.from === address).map(({ signed }) => signed.content.nonce));
  function include(signed) {
    assert.equal(sha256Hex(JSON.stringify(signed.content)), signed.hash);
    assert.equal(signed.content.nonce, nonceOf(signed.content.from) + 1);
    blocks.push({ signed: structuredClone(signed), number: FIRST_BLOCK + blocks.length, timestamp: Math.floor(clock.now() / 1000) });
  }
  function readBlock(blockNumber) {
    const block = blocks[blockNumber - FIRST_BLOCK];
    return block && ok({ number: blockNumber, status: 'confirmed', hash: sha256Hex('block-' + blockNumber), content: { timestamp: block.timestamp, ordered_transactions: [block.signed.hash] },
      validation_data: { chainIdentity: block.signed.content.chainIdentity } });
  }
  function readNode({ pathname }, call) {
    if (pathname.startsWith(PROGRAM_PATH)) return programs().find(({ storageAddress }) => pathname === PROGRAM_PATH + storageAddress) ?? { success: false };
    if (call.extra === 'confirmTx') return ok({ data: { valid: true, transaction: call.data, gas_operation: null, reference_block: FIRST_BLOCK - 1 } });
    if (call.extra === 'broadcastTx') { include(call.data.response.data.transaction); return ok({}); }
    const { message, data } = call, found = data?.hash && byHash(data.hash);
    if (message === 'getNetworkInfo') return ok({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } });
    if (message === 'getAddressNonce') return ok(nonceOf(data.address));
    if (message === 'searchStoragePrograms') return ok(programs().filter(({ programName }) => programName === data.query).map(({ storageAddress, programName }) => ({ storageAddress, programName })));
    const checkedThroughBlock = FIRST_BLOCK + blocks.length - 1;
    if (message === 'getTransactionStatus') return found ? ok({ state: 'included', blockNumber: found.number })
      : { result: 404, response: { state: 'unknown', checkedThroughBlock }, require_reply: false, extra: { reason: 'not_found' } };
    if (message === 'getTxByHash') return found ? ok({ ...found.signed, blockNumber: found.number, status: 'confirmed' })
      : { result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock } };
    if (message === 'getBlockByNumber') return readBlock(data.blockNumber);
  }
  return { readNode, include, nonceOf, holds: ({ hash, signature }) => isDeepStrictEqual(byHash(hash)?.signed.signature, signature) };
}
