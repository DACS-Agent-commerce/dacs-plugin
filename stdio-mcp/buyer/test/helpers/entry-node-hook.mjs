// Answers the node and Directory requests of one test process from a scenario file and counts them. Any other request is refused and recorded.
// Load it before the client, which keeps the fetch it finds. The scenario holds `seller`, `participants`, `listingPin`, the Directory `row`,
// the storage `programs` by locator, and the one `payment` that is allowed: `{payee, amountOs, feeCeilingOs}`.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {blockAt} from '../buyer/fixture-node.mjs';
import {signEnrollmentAnswer} from './enrollment-proof-fixture.mjs';
import {NODE_VERSION} from './node-version.mjs';
import {countNodeRequest, openBuyerTestCounts, recordBuyerTestEvent, recordUnexpectedRequest} from './test-counts.mjs';

const {NODE_ENV, DACS_BUYER_TEST_DIRECTORY: scenarioPath, DACS_BUYER_TEST_IDENTITY: identity = 'testnet', DACS_CHAIN_RPC_URL, DACS_DIRECTORY_ORIGIN: directory} = process.env;
if (NODE_ENV !== 'test' || !['testnet', 'mainnet'].includes(identity)) throw new Error('test node refused');
const node = DACS_CHAIN_RPC_URL ? new URL(DACS_CHAIN_RPC_URL).href : undefined;
const scenario = JSON.parse(readFileSync(scenarioPath, 'utf8')), nativeFetch = globalThis.fetch, stamps = new Set(), nonces = new Set();
const chainIdentity = identity === 'mainnet' ? createHash('sha256').update('another chain').digest('hex') : TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const MAX_BYTES = 1024 * 1024, OS_PER_DEM = 1_000_000_000n, GAS_OS = OS_PER_DEM, BLOCK = {height: 120345, blockHash: 'b'.repeat(64)};

const accepted = response => ({result: 200, response, require_reply: false, extra: ''});
const reads = {
  getBlockByNumber({blockNumber}) {
    if (blockNumber === BLOCK.height) return accepted({number: BLOCK.height, status: 'confirmed', hash: BLOCK.blockHash, content: {previousHash: 'a'.repeat(64)}});
    return [0, '0', 1, 2].includes(blockNumber) ? blockAt(blockNumber, chainIdentity) : undefined;
  },
  getLastBlockNumber: () => accepted(BLOCK.height),
  getAddressNonce: () => accepted(0),
  getNetworkParameters: () => accepted({networkFee: 1, rpcFee: 0, additionalFee: 0}),
  getNetworkInfo: () => accepted({chainId: 1, nodeVersion: NODE_VERSION, forks: {osDenomination: {activated: true}, signatureDomain: {activated: false}}}),
  getStorageProgram: ({storageAddress}) => accepted(Object.hasOwn(scenario.programs, storageAddress) ? scenario.programs[storageAddress] : null),
  getParticipantEnrollmentProof({version, ...request}) {
    const {participantClaim, nonce} = request, {seller: sellerClaim, participants, listingPin} = scenario;
    const {listingId, version: listingVersion, contentHash} = listingPin ?? {};
    const isExpected = version === 1 && typeof listingId === 'string' && listingId.length > 0 && listingId.length <= 256
      && Number.isSafeInteger(listingVersion) && listingVersion > 0 && typeof contentHash === 'string' && /^[0-9a-f]{64}$/.test(contentHash)
      && isDeepStrictEqual(listingPin, {listingId, version: listingVersion, contentHash})
      && isDeepStrictEqual(request, {sellerClaim, participantClaim, listingPin, nonce}) && participants.includes(participantClaim)
      && typeof nonce === 'string' && /^[0-9a-f]{64}$/.test(nonce) && !nonces.has(nonce);
    if (!isExpected) return undefined;
    nonces.add(nonce);
    return signEnrollmentAnswer({request, block: BLOCK});
  },
};

/** The payee as 0x and lowercase hex, or null. */
function addressOf(value) {
  const [, hex] = typeof value === 'string' ? /^(?:0x)?([0-9a-fA-F]{64})$/.exec(value) ?? [] : [];
  return hex ? `0x${hex.toLowerCase()}` : null;
}
/** The OS that a send pays: its argument is decimal OS or whole DEM, and the content repeats it. Null when the two differ or cannot be read. */
function amountOf(projected, argument) {
  if (typeof argument === 'string') return /^[1-9][0-9]*$/.test(argument) && (projected === argument || (Number.isSafeInteger(projected) && String(projected) === argument)) ? BigInt(argument) : null;
  return Number.isSafeInteger(argument) && argument > 0 && projected === argument ? BigInt(argument) * OS_PER_DEM : null;
}
/** One signed fee in OS: decimal OS or whole DEM. Null when it cannot be read. */
function feeOf(value) {
  if (typeof value === 'string') return /^(?:0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : null;
  return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * OS_PER_DEM : null;
}
/** Names the part of a native payment that is not the scenario's, or returns undefined. Gas plus the signed fees may equal the limit. */
function wrongPart({to, amount, data, transaction_fee: signed}) {
  const {payee, amountOs, feeCeilingOs} = scenario.payment, [kind, send] = Array.isArray(data) ? data : [], args = send?.args;
  if (kind !== 'native' || send?.nativeOperation !== 'send' || !Array.isArray(args) || args.length !== 2) return 'form';
  if (addressOf(to) !== payee || addressOf(args[0]) !== payee) return 'payee';
  if (amountOf(amount, args[1]) !== BigInt(amountOs)) return 'amount';
  const fees = ['network_fee', 'rpc_fee', 'additional_fee'].map(name => feeOf(signed?.[name]));
  return fees.includes(null) || fees.reduce((sum, fee) => sum + fee, GAS_OS) > BigInt(feeCeilingOs) ? 'fee' : undefined;
}

function refuse(name) {
  recordUnexpectedRequest(name);
  throw new Error('test request refused');
}
function reply(url, body) {
  const text = JSON.stringify(body);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('test answer too large');
  return Object.defineProperty(new Response(text, {headers: {'content-type': 'application/json'}}), 'url', {value: url});
}

/** The method and the one parameter of a node request. Any other text is refused. */
function parsed(text) {
  let body;
  try { body = JSON.parse(text); } catch { /* It is refused below. */ }
  const call = Array.isArray(body?.params) && body.params.length === 1 ? body.params[0] : null;
  return call !== null && typeof call === 'object' ? {body, method: body.method, call} : refuse('POST malformed');
}
/** Counts and records a node request before it is answered. A signed request is answered once: the same stamp again is a replay. */
function answerNode(text, headers) {
  const {body, method, call} = parsed(text), label = value => typeof value === 'string' && /^[A-Za-z]{1,64}$/.test(value) ? value : 'other';
  const stage = method === 'execute' ? {confirmTx: 'confirm', broadcastTx: 'broadcast'}[call.extra] : undefined;
  const name = `${label(method)}/${label(method === 'execute' ? call.extra : call.message)}`, authenticated = ['identity', 'timestamp', 'signature'].every(key => headers.get(key));
  countNodeRequest({authenticated, stage});
  recordBuyerTestEvent({kind: 'request', channel: 'node', name, authenticated});
  if (method === 'nodeCall' && call.message === 'getParticipantEnrollmentProof'
    && !isDeepStrictEqual(body, {method, params: [{message: call.message, data: call.data}]})) return refuse(name);
  if (method === 'nodeCall' && typeof call.message === 'string' && Object.hasOwn(reads, call.message)) return reads[call.message](call.data ?? {}) ?? refuse(name);
  if (!stage) return refuse(name);
  const transaction = stage === 'confirm' ? call.data : call.data?.response?.data?.transaction;
  const content = transaction?.signature?.data ? transaction.content : undefined;
  // A purchase sends a payment and storage writes. Only the payment names a payee and an amount.
  const part = content?.type === 'native' ? wrongPart(content) : content?.type === 'storageProgram' ? undefined : 'form';
  if (part) return refuse(`${name} ${part}`);
  const stamp = `${headers.get('identity')}:${headers.get('timestamp')}`;
  if (!authenticated || stamps.has(stamp)) return {result: 401, response: 'wallet_auth_replayed'};
  stamps.add(stamp);
  return accepted({data: {valid: true, message: 'fixture', gas_operation: null, transaction}});
}

function answerDirectory(pathname) {
  const {seller, row} = scenario, name = `GET ${pathname}`;
  recordBuyerTestEvent({kind: 'request', channel: 'directory', name, authenticated: false});
  if (pathname === '/api/dacs/listings') return {listings: [row]};
  if (pathname !== `/api/dacs/sellers/${encodeURIComponent(seller)}`) return refuse(name);
  return {identity: {bundleVersion: 1, presentedBy: seller, claims: [{ref: seller}], presentation: {}}, reputation: {ignored: true}, deals: [], listings: [row]};
}

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init), {method, url, headers} = request, {origin, pathname, hostname} = new URL(url);
  if (url === node && method === 'POST') {
    const text = await request.text();
    return Buffer.byteLength(text) > MAX_BYTES ? refuse('POST too large') : reply(url, answerNode(text, headers));
  }
  if (origin === directory && method === 'GET') return reply(url, answerDirectory(pathname));
  return ['127.0.0.1', '[::1]'].includes(hostname) ? nativeFetch(request) : refuse(`${method} ${origin}${pathname}`);
};
openBuyerTestCounts();
