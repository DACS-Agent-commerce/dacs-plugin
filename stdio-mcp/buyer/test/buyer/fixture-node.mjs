// A local stand-in for one Demos node. It listens on loopback only and answers with fixed data.
import {once} from 'node:events';
import {existsSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {NODE_VERSION} from '../helpers/node-version.mjs';

/** The endpoint the wallet and the admission are bound to. Requests to it are answered by the fixture. */
export const FIXTURE_ENDPOINT = 'https://rpc.example.invalid/';
const MAX_BODY_BYTES = 1024 * 1024;
const BLOCK_ONE_HASH = 'b'.repeat(64);
// The SDK admits the test network only with its reviewed second block.
const BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
const nativeFetch = globalThis.fetch;

const accepted = response => ({result: 200, response, require_reply: false, extra: ''});

/** Return a fetch that sends every request to the fixture and reports the address the caller asked for. */
export function routeToFixture(origin) {
  const {hostname} = new URL(origin);
  if (hostname !== '127.0.0.1') throw new Error('the fixture must be on loopback');
  return async (input, init) => {
    const {pathname, href} = new URL(input);
    const answer = await nativeFetch(new URL(pathname, origin), init);
    return Object.defineProperty(answer, 'url', {value: href});
  };
}

const settingsPath = countsPath => countsPath + '.settings';

/**
 * Change what the running node answers, from any process: `height` of the last block, `networkFee` in DEM, and `unavailable`,
 * which answers HTTP 503 to every request (`true`) or, after counting it, to one execute stage (`'confirmTx'`, `'broadcastTx'`).
 * Without a setting the node gives its fixed answers. `null` clears them all.
 */
export function setFixture(countsPath, settings) {
  if (settings === null) return rmSync(settingsPath(countsPath), {force: true});
  writeFileSync(settingsPath(countsPath) + '.tmp', JSON.stringify(settings));
  renameSync(settingsPath(countsPath) + '.tmp', settingsPath(countsPath));
}

/** Combine the node's network counts with the probe's key counts. Throws when either file is missing. */
export function readFixtureCounts(countsPath) {
  const [node, key] = ['.node', '.key'].map(part => JSON.parse(readFileSync(countsPath + part, 'utf8')));
  const {artifactSignatures, transactionSignatures, rpcSignatures} = key;
  return {artifactSignatures, transactionSignatures, rpcSignatures, dispatches: node.dispatches};
}

/** The node's answer to a read of one block. */
export function blockAt(number, chainIdentity) {
  // A live node refuses the number zero and answers the text "0" with the genesis hash, block one's predecessor.
  if (number === 0) return {result: 400, response: 'error', require_reply: false, extra: 'Block number not provided'};
  if (number === '0') return accepted({number: 0, hash: chainIdentity});
  const hashes = [chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO_HASH];
  return accepted({
    id: number + 1, number, hash: hashes[number], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
    content: {
      previousHash: hashes[number - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {},
      per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {},
    },
  });
}

/**
 * Start the node. `counts()` combines its counts with the key probe's, and `close()` stops it.
 * A signed request is answered once: the same identity and timestamp again is refused as a replay.
 */
export async function createFixtureNode({identityRecord, countsPath, port = 0}) {
  const network = {requests: 0, dispatches: 0}, stamps = new Set();
  const save = () => {
    writeFileSync(countsPath + '.node.tmp', JSON.stringify(network));
    renameSync(countsPath + '.node.tmp', countsPath + '.node');
  };
  const settings = () => existsSync(settingsPath(countsPath)) ? JSON.parse(readFileSync(settingsPath(countsPath), 'utf8')) : {};
  const reads = {
    getBlockByNumber: ({blockNumber}) => blockAt(blockNumber, identityRecord.chainIdentity),
    getLastBlockNumber: () => accepted(settings().height ?? 1),
    getAddressNonce: () => accepted(settings().nonce ?? 0),
    getNetworkParameters: () => accepted({networkFee: settings().networkFee ?? 1, rpcFee: 0, additionalFee: 0}),
    getNetworkInfo: () => accepted({chainId: 1, nodeVersion: NODE_VERSION, forks: {osDenomination: {activated: true}, signatureDomain: {activated: false}}}),
    searchStoragePrograms: () => accepted([]),
  };
  function answer({method, params}, headers) {
    const [call] = params;
    if (method === 'nodeCall' && Object.hasOwn(reads, call.message)) return reads[call.message](call.data);
    if (method !== 'execute') return {result: 400, response: 'error'};
    const stamp = `${headers.identity}:${headers.timestamp}`;
    if (!headers.signature || stamps.has(stamp)) return {result: 401, response: 'wallet_auth_replayed'};
    stamps.add(stamp);
    if (call.extra === 'broadcastTx') { network.dispatches++; save(); }
    const answered = accepted({data: {valid: true, message: 'fixture', gas_operation: null, transaction: call.data}});
    // A node names the write that it took into its pool. The broadcast carries the answer to the confirmation, with the signed transaction in it.
    return call.extra === 'broadcastTx' ? {...answered, extra: {hash: (call.data?.response?.data?.transaction ?? call.data).hash, disposition: 'mempool'}} : answered;
  }
  const server = createServer(async (request, response) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return request.destroy();
      chunks.push(chunk);
    }
    network.requests++;
    save();
    const found = request.method === 'POST', body = found ? JSON.parse(Buffer.concat(chunks)) : null, {unavailable} = settings();
    const reply = found && unavailable !== true ? JSON.stringify(answer(body, request.headers)) : '{}';
    const refused = unavailable === true || (unavailable && unavailable === body?.params?.[0]?.extra);
    response.writeHead(refused ? 503 : found ? 200 : 404, {'content-type': 'application/json'});
    response.end(refused ? '{}' : reply);
  });
  // Only the caller ends an idle connection. A node that stalls would otherwise close one with a request already waiting.
  server.keepAliveTimeout = 0;
  save();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    counts: () => readFixtureCounts(countsPath),
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}
