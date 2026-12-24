// Drives the installed client in a process of its own, behind the hooks it was started with. It takes a list of steps and prints one JSON line:
// the counts before the first step, then for each step its value or refusal and the counts after it. Every key here is made for one run.
import {createHash, generateKeyPairSync, randomUUID, sign, verify} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {canonicalize} from '@kynesyslabs/dacs';
import {bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {createDirectoryClient} from '@kynesyslabs/dacs-client';
import {createNodeTransportOwner} from '@kynesyslabs/dacs-client/node-wallet';
import {openDurableWalletJournal} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {openStdioEnrollmentSource} from '../../src/enrollment-source.mjs';
import {readBuyerTestCounts} from './test-counts.mjs';

const {DACS_BUYER_TEST_COUNTS: countsPath, DACS_BUYER_TEST_DIRECTORY: scenarioPath, DACS_CHAIN_RPC_URL: endpoint, DACS_DIRECTORY_ORIGIN: origin} = process.env;
const {chainIdentity} = TP1_APPROVED_IDENTITY_RECORD, scenario = JSON.parse(readFileSync(scenarioPath, 'utf8'));
const {publicKey, privateKey} = generateKeyPairSync('ed25519'), identity = `ed25519:0x${publicKey.export({format: 'der', type: 'spki'}).subarray(-32).toString('hex')}`;
const signed = text => sign(null, Buffer.from(text), privateKey).toString('hex'), sha256 = text => createHash('sha256').update(text).digest('hex');
const boundaryPart = name => import(new URL(name, import.meta.resolve('@kynesyslabs/dacs-client/node-wallet')).href);
const cleanups = [];
let stamps = 0;

function openOwner(fetchImpl = globalThis.fetch) {
  const owner = createNodeTransportOwner({endpoint, transportAuthority: 'fixture', fetchImpl});
  cleanups.unshift(() => owner.close());
  return owner;
}
const wire = endpoint && openOwner();
async function post(body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const answer = await wire.fetchImpl(endpoint, {method: 'POST', headers: {'content-type': 'application/json', ...headers}, body: text});
  return answer.json();
}

/** The client's signing gate over a new journal, a stable reading of the approved network and no stop. */
async function openGate() {
  const owner = openOwner(), local = owner.currentLocal(), journal = openDurableWalletJournal({path: `${countsPath}.sqlite`, mode: 'create'});
  cleanups.unshift(() => journal.close());
  const [{createEffectBoundary}, {createEffectFence}, {createEffectHistory}] = await Promise.all(['./effect-boundary.mjs', './effect-fence.mjs', './effect-history.mjs'].map(boundaryPart));
  const binding = await bindTp1Profile({record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async scope => ({local, chainIdentity, provenance: 'fixture', sessionId: scope.sessionId, participants: []})});
  const fence = createEffectFence({acquire: () => owner.acquireConnectionFence(), currentLocal: () => sha256(canonicalize(owner.currentLocal()))});
  return {binding, boundary: createEffectBoundary({binding, currentLocal: owner.currentLocal, stopped: async () => false, feeCeilingOs: '18000000000', history: createEffectHistory({journal}), fence})};
}
let gate;

/**
 * The connection of the enrollment reader. The reader takes the refusal of block zero as `{result, response}` and block one without its `id`,
 * so those members are left out of the two answers. With `isChanged` the lowest bit of the last byte of the enrollment signature differs too.
 */
const readerFetch = isChanged => async (...request) => {
  const answer = await globalThis.fetch(...request), body = await answer.json();
  if (body.result === 400) for (const name of ['require_reply', 'extra']) delete body[name];
  if (body.response?.number === 1) delete body.response.id;
  if (isChanged && typeof body.response?.signature === 'string') {
    const bytes = Buffer.from(body.response.signature, 'base64url');
    bytes[bytes.length - 1] ^= 1;
    body.response.signature = bytes.toString('base64url');
  }
  return Object.defineProperty(Response.json(body), 'url', {value: answer.url});
};

const actions = {
  /** Sends a body as it is through the client's connection. */
  send: body => post(body),
  /** Sends a network read whose text is this many bytes long. */
  sized: ({bytes}) => post(JSON.stringify({method: 'nodeCall', params: [{message: 'getNetworkInfo'}]}).padEnd(bytes)),
  fetch: async ({url}) => (await fetch(url)).status,
  /** Asks a server on this machine, which no double stands in for. */
  async loopback() {
    const server = createServer((_, response) => response.setHeader('connection', 'close').end('local')).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try { return await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text(); } finally { server.close(); }
  },
  /** Signs a transaction with this content and sends it to be confirmed or broadcast, with signed headers unless `stamped` is false. */
  pay({stage, content, stamped = true, stamp = `${Date.now()}-${++stamps}`}) {
    const hash = sha256(JSON.stringify(content)), transaction = {hash, content, signature: {type: 'ed25519', data: signed(hash)}};
    const data = stage === 'confirmTx' ? transaction : {result: 200, response: {data: {valid: true, transaction}}};
    return post({method: 'execute', params: [{extra: stage, data}]}, stamped ? {identity, timestamp: stamp, signature: signed(stamp)} : {});
  },
  directory: async () => (await createDirectoryClient({origin}).search({})).listings,
  /** Signs a text through the gate, as an ordinary message unless another lane or kind is given. */
  async message({kind = 'signature', lane}) {
    gate ??= await openGate();
    const operationId = `wallet-message:${randomUUID()}`, bytes = Buffer.from('fixture message'), operation = {operationId, lane: lane ?? operationId, kind, paidWrite: false,
      pinVersion: gate.binding.profile.pinVersion};
    let calls = 0;
    const signature = await gate.boundary.signerFor(operation, {claim: 'fixture', sign: async given => { calls++; return sign(null, given, privateKey); }}).sign(bytes);
    return {calls, verified: verify(null, bytes, publicKey, signature)};
  },
  /** Reads the seller's enrollment through the client's reader under the pin of this process. */
  async enroll({changed = false}) {
    const owner = openOwner(readerFetch(changed)), {seller, listingPin, now} = scenario;
    const source = openStdioEnrollmentSource({owner, trustedNode: {chainIdentity, publicKey: process.env.DACS_TRUSTED_NODE_PUBLIC_KEY}, clock: {now: () => now}});
    const reader = await source.openEnrollmentReader(seller, listingPin);
    cleanups.unshift(() => reader.close());
    return reader.entriesFor(seller, {sessionId: null, signal: AbortSignal.timeout(20_000)});
  },
};

const seen = [readBuyerTestCounts(countsPath)];
try {
  for (const [name, input = {}] of JSON.parse(process.argv[2])) {
    const result = await actions[name](input).then(value => ({value}), error => ({refused: error.code ?? error.message}));
    seen.push({...result, counts: readBuyerTestCounts(countsPath)});
  }
} finally {
  for (const cleanup of cleanups) cleanup();
}
console.log(JSON.stringify(seen));
