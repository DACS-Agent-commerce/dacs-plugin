// A node and a Directory on this machine with one fixed answer for each planned request. Each request is counted by name. One that no row
// names gets an error and is kept in `unexpected`, and the test fails on it. A pass here says nothing about a live node or Directory.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DEC16_TESTNET } from '../../../src/admission.mjs';
import { BLOCK_ONE_HASH } from '../block-one.mjs';
import { signEnrollmentAnswer } from '../enrollment-proof-fixture.mjs';
import { NODE_VERSION } from '../node-version.mjs';
import { addressForClaim } from '../../../src/listing.mjs';
import { LOCATOR, record, row, signedListing } from '../../buyer/fixtures/listing.mjs';

const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5', MAX_BODY = 1024 * 1024;
const NODE_ERROR = { result: 400, response: 'error', require_reply: false, extra: '' };
const accepted = response => ({ result: 200, require_reply: false, extra: '', response });
const sha256Hex = text => createHash('sha256').update(text).digest('hex');
export const ENROLL_BLOCK = Object.freeze({ height: 1200, blockHash: 'c'.repeat(64) });
const FIRST_BLOCK = 10;

/** The child runs on the real clock, so the Listing is valid today. */
const listing = signedListing({ validity: { notBefore: 1_700_000_000_000, notAfter: 4_000_000_000_000 } }), claim = listing.seller.identity.presentedBy;
export const coords = Object.freeze({ listingId: listing.listingId, version: listing.listingVersion, seller: claim });

function block(number) {
  if (number === 0) return { ...NODE_ERROR, extra: 'Block number not provided' };
  const hashes = [DEC16_TESTNET.chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
  return accepted({ id: number + 1, number, hash: hashes[number], status: 'confirmed', proposer: '', next_proposer: '',
    validation_data: {}, attrs: {}, content: { previousHash: hashes[number - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
      per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } });
}

const txOf = data => data?.response?.data?.transaction ?? data;
const txKey = data => txOf(data)?.hash ?? JSON.stringify(txOf(data));
const programOf = ({ signed: { hash, content } }) => {
  const { data, metadata, programName, storageAddress } = content.data[1];
  return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
};

/** `[name, answer, txType]` for a request to the node, or null. */
function nodeAnswer({ method, url, body, headers }, state, target) {
  if (method === 'GET' && url.pathname === `/storage-program/${target.locator}`) return ['storage program', { success: true, storageAddress: target.locator, data: target.listing, owner: target.sellerAddress }];
  if (method === 'GET' && url.pathname.startsWith('/storage-program/')) {
    const storageAddress = url.pathname.slice('/storage-program/'.length);
    const prog = state.blocks.map(programOf).find(item => item.storageAddress === storageAddress);
    return prog ? ['storage program accepted', prog] : null;
  }
  if (method !== 'POST' || url.pathname !== '/') return null;
  const { method: kind, params } = JSON.parse(body), { message, extra, data } = params?.[0] ?? {};
  if (kind === 'execute') {
    const txType = txOf(data)?.content?.type ?? null;
    if (extra === 'confirmTx') {
      const key = txKey(data);
      if (state.seenConfirms.has(key)) return null;
      state.seenConfirms.add(key);
      state.confirms++;
      return ['confirmTx', accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: data } }), txType];
    }
    if (extra === 'broadcastTx') {
      const key = txKey(data);
      if (state.seenBroadcasts.has(key)) return null;
      state.seenBroadcasts.add(key);
      state.broadcasts++;
      state.nonce++;
      const number = Math.max(state.height + 1, FIRST_BLOCK);
      state.blocks.push({ signed: structuredClone(txOf(data)), number, timestamp: Math.floor(Date.now() / 1000) });
      state.height = number;
      return ['broadcastTx', accepted({ data: { valid: true, message: 'fixture', gas_operation: null, transaction: data } }), txType];
    }
    return null;
  }
  if (kind !== 'nodeCall') return null;
  if (message === 'getBlockByNumber' && data.blockNumber === 0) {
    if (headers['x-dacs-test-reader'] === 'enrollment') return ['block 0 enrollment', accepted({ number: 0, status: 'confirmed', hash: DEC16_TESTNET.chainIdentity })];
    return ['block 0', block(0)];
  }
  if (message === 'getBlockByNumber' && [1, 2].includes(data.blockNumber)) return [`block ${data.blockNumber}`, block(data.blockNumber)];
  // The client's own reader asks for the first block by its text.
  if (message === 'getBlockByNumber' && data.blockNumber === '0') return ['block 0 as text', accepted({ number: 0, hash: DEC16_TESTNET.chainIdentity })];
  if (message === 'getBlockByNumber' && data.blockNumber === state.enrollBlock.height) {
    return ['enrollment block', accepted({ number: state.enrollBlock.height, hash: state.enrollBlock.blockHash })];
  }
  if (message === 'getBlockByNumber') {
    const blk = state.blocks.find(({ number }) => number === data.blockNumber);
    if (!blk) return null;
    return ['accepted block', accepted({ number: blk.number, status: 'confirmed', hash: sha256Hex('block-' + blk.number),
      content: { timestamp: blk.timestamp, ordered_transactions: [blk.signed.hash] },
      validation_data: { chainIdentity: blk.signed.content.chainIdentity } })];
  }
  if (message === 'getLastBlockNumber') return ['getLastBlockNumber', accepted(state.height)];
  if (message === 'getAddressNonce') return ['getAddressNonce', accepted(state.nonce)];
  if (message === 'getAddressInfo') return ['getAddressInfo', accepted({ balance: String(10n ** 20n) })];
  if (message === 'getNetworkParameters') return ['getNetworkParameters', accepted({ networkFee: state.networkFee, rpcFee: state.rpcFee, additionalFee: 0 })];
  if (message === 'getNetworkInfo') return ['getNetworkInfo', accepted({ chainId: 1, nodeVersion: NODE_VERSION, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } })];
  if (message === 'getStorageProgram' && data.storageAddress === target.locator) {
    const bodyValue = target.custom ? accepted({ storageAddress: target.locator, owner: target.sellerAddress, data: target.listing }) : { result: 200, response: record(target.listing) };
    return ['getStorageProgram', bodyValue];
  }
  if (message === 'getStorageProgram') {
    const prog = state.blocks.map(programOf).find(item => item.storageAddress === data?.storageAddress);
    return prog ? ['getStorageProgram accepted', accepted(prog)] : null;
  }
  if (message === 'getParticipantEnrollmentProof') {
    if (data?.version !== 1) return null;
    const request = { ...data };
    delete request.version;
    state.proofs.push(request);
    return ['getParticipantEnrollmentProof', signEnrollmentAnswer({ request, block: state.enrollBlock })];
  }
  if (message === 'searchStoragePrograms') {
    const found = state.blocks.map(programOf).filter(({ programName }) => programName === data.query)
      .map(({ storageAddress, programName }) => ({ storageAddress, programName }));
    return ['searchStoragePrograms', accepted(found)];
  }
  if (message === 'getTransactionStatus') {
    const found = state.blocks.find(({ signed }) => signed.hash === data.hash);
    return ['getTransactionStatus', accepted(found ? { state: 'included', blockNumber: found.number } : { state: 'unknown' })];
  }
  if (message === 'getTxByHash') {
    const found = state.blocks.find(({ signed }) => signed.hash === data.hash);
    return ['getTxByHash', accepted(found ? { ...found.signed, blockNumber: found.number, status: 'confirmed' } : null)];
  }
  return null;
}

/** The same for the Directory. */
function directoryAnswer({ method, url }, _state, target) {
  if (method !== 'GET') return null;
  const targetListing = target.listing, targetClaim = target.claim;
  const summary = row(targetListing, {
    anchor: { kind: 'storage-program', locator: target.locator },
    catalogObservedAt: Date.now() - 60_000,
    ...(target.custom && { offering: { title: targetListing.offering.title }, pricing: { kind: 'fixed' } }),
  });
  const { pathname, searchParams: query } = url;
  if (pathname === `/api/dacs/sellers/${encodeURIComponent(targetClaim)}`) {
    const identity = target.custom ? targetListing.seller.identity : { bundleVersion: 1, presentedBy: targetClaim, claims: [{ ref: targetClaim }], presentation: {} };
    return ['seller', { identity, reputation: {}, deals: [], listings: [summary] }];
  }
  if (pathname === '/api/dacs/listings' && query.get('primaryClaim') === targetClaim && query.get('profile') === 'dacs-v0.1' && query.get('limit') === '50' && query.size === 3) {
    const item = target.custom ? summary : { ...summary, offering: targetListing.offering, pricing: targetListing.pricing };
    return ['listings', { listings: [item] }];
  }
  if (pathname === `/api/dacs/listings/${targetListing.listingId}/${targetListing.listingVersion}` && query.get('seller') === targetClaim) return ['listing', targetListing];
  return null;
}

export async function requestBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY) {
      request.resume();
      throw new Error('request body too large');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function listen(t, server) {
  server.keepAliveTimeout = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

export function startSellerDouble(t, errors, handle) {
  return listen(t, createServer(async (request, response) => {
    try {
      await handle(await requestBody(request), response);
    } catch (error) {
      errors.push(error?.message ?? String(error));
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ close: true }));
    }
  }));
}

/** Starts both doubles for the length of the test. `counts` and `unexpected` are live. */
export async function startDoubles(t, { enrollBlock = ENROLL_BLOCK, beforeNodeAnswer = null, customListing = null } = {}) {
  const target = customListing
    ? { custom: true, listing: customListing.listing, locator: customListing.locator, sellerAddress: customListing.sellerAddress, claim: customListing.listing.seller.identity.presentedBy }
    : { custom: false, listing, locator: LOCATOR, sellerAddress: addressForClaim(claim), claim };
  const counts = {}, unexpected = [];
  const state = { nonce: 7, height: FIRST_BLOCK, networkFee: 1, rpcFee: 0, confirms: 0, broadcasts: 0, blocks: [], proofs: [], seenConfirms: new Set(), seenBroadcasts: new Set(), enrollBlock };
  async function start(name, answerFor) {
    const server = createServer(async (request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      let found;
      try { found = answerFor({ method: request.method, url, body: await requestBody(request), headers: request.headers }, state, target); } catch { found = null; }
      const label = found ? `${name}: ${found[0]}` : `${name}: unexpected`;
      if (found) counts[label] = (counts[label] ?? 0) + 1; else unexpected.push(label);
      if (found && name === 'node' && beforeNodeAnswer) await beforeNodeAnswer(found[0], { counts, state, txType: found[2] ?? null });
      response.writeHead(found || name === 'node' ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(found ? found[1] : name === 'node' ? NODE_ERROR : { error: 'not_found' }));
    });
    return listen(t, server);
  }
  return { node: await start('node', nodeAnswer), directory: await start('directory', directoryAnswer), counts, unexpected, state };
}
