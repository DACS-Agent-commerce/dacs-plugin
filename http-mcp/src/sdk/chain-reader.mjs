// The plugin's Demos chain reader. It reads identities itself and takes every
// other read from a chain reader passed in: the client's public testnet reader
// or a native transport's chainReader(). It holds no key and cannot sign,
// send or record payment evidence.
//
// The identity read is the one the pinned @kynesyslabs/dacs DemosAdapter makes
// through demosdk: a gcr_routine getIdentities POST, sent unsigned with the
// SDK's empty authentication headers. The answer is capped at the dacs CCI
// encoded-byte limit before decoding, a non-200 result is unavailable (never
// "no identities"), and the decoded value is bounded by
// assertDemosCciResponseBounds before it is returned.
import { DEMOS_CCI_RESPONSE_LIMITS, assertDemosCciResponseBounds } from '@kynesyslabs/dacs/identity';
import { fetchBoundedJson, OutboundError } from '../util/http.mjs';
import { confirmedCopyMatchesChain, resultRecorded } from '../wallet/confirmed-payment-copy.mjs';
import { normalizeDemosAddress } from '../wallet/demos-signature.mjs';

// The client keeps the authenticated body by observation identity. Use its own
// copy helper so the signed-copy verdict retains that proof without exposing it.
const { withDisposition } = await import(new URL('./dacs/transfer-record.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

const DEFAULT_TIMEOUT_MS = 10_000;
const SIMULATION_HEADER = 'x-dacs-simulation';
// Only a chain fixture on this machine may mark its answers simulated; a remote node's marker is ignored.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Returns whether `rpcUrl` targets this machine's loopback address. */
export function isLoopbackRpc(rpcUrl) {
  try {
    return LOOPBACK_HOSTS.has(new URL(rpcUrl).hostname);
  } catch {
    return false;
  }
}
const UNSIGNED_SDK_HEADERS = Object.freeze({ identity: 'ed25519:', signature: '', timestamp: '' });
const SIMULATED = 'simulated-fixture';
const PUBLIC_READ = 'public-chain-read';
export { PUBLIC_READ, SIMULATED, SIMULATION_HEADER };
// The reads the client's public reader offers; a native chainReader() offers them too.
const CHAIN_READS = Object.freeze(['readStorageProgram', 'getAddressBalance', 'getTransactionFees', 'networkIdentity', 'getAddressNonce',
  'observePurchaseTransfer', 'observeTransfer', 'getTransaction', 'findTransferAtNonce']);

const HASH = /^[a-f0-9]{64}$/;
export const NO_SIGNED_COPY_COMPARED = 'No signed copy was compared.';
const NO_SIGNED_COPY = Object.freeze({ status: 'unavailable', reason: 'no signed copy to compare with' });
const UNVERIFIED_COPY = Object.freeze({ status: 'unavailable', reason: 'confirmed payment readback unverified' });

/** Asks the node through the read-only `readRpc` of a purchase source. Resolves its answer; throws on a non-200 result. */
export async function readNode({ readRpc }, message, data, signal) {
  const answer = await readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal });
  if (answer?.result !== 200 || !Object.hasOwn(answer, 'response')) throw new Error(`${message} returned a non-200 result`);
  return answer.response;
}

// Node balances are integer OS or decimal DEM. Never round a JSON number.
function probeBalanceOs(value, encoding) {
  if (Number.isSafeInteger(value)) value = String(value);
  if (typeof value === 'string') {
    if (encoding === 'os-string' && /^(0|[1-9][0-9]{0,77})$/.test(value)) return BigInt(value);
    if (encoding === 'dem-number' && /^(0|[1-9][0-9]{0,68})(\.[0-9]{1,9})?$/.test(value)) {
      const [dem, fraction = ''] = value.split('.');
      return BigInt(dem + fraction.padEnd(9, '0'));
    }
  }
  throw new OutboundError('invalid', 'Invalid probe balance');
}

// Only the owner probe gets these three reads. Keep the SDK's pinned reads when
// present, including their refusals, without adding methods to the app's reader.
export function createProbeChainReader({ rpcUrl, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl, chain }) {
  const endpoint = new URL(rpcUrl);
  const source = {
    readRpc: (_path, body) => fetchBoundedJson(endpoint, {
      method: 'POST', body, fetchImpl, headers: UNSIGNED_SDK_HEADERS,
      expectedOrigin: endpoint.origin, timeoutMs, maxBytes: 256 * 1024,
    }),
  };
  return Object.freeze({
    getAddressNonce: chain?.getAddressNonce?.bind(chain) ?? ((address) => readNode(source, 'getAddressNonce', { address })),
    async getAddressBalance(address, { encoding }) {
      if (chain?.getAddressBalance) return chain.getAddressBalance(address, { encoding });
      const info = await readNode(source, 'getAddressInfo', { address });
      return probeBalanceOs(info?.balance, encoding);
    },
    getNetworkInfo: chain?.getNetworkInfo?.bind(chain) ?? (() => readNode(source, 'getNetworkInfo', {})),
  });
}

const RESULT_NOT_RECORDED = Object.freeze({ status: 'pending', reason: 'the result of the block that includes this payment is not recorded yet' });

function delegatedReads(chainReads, assertCurrent, confirmedCopy, transactionStatus) {
  if (chainReads === null) return {};
  const reads = {};
  for (const name of CHAIN_READS) {
    if (typeof chainReads[name] !== 'function') throw new TypeError(`the chain reads passed in have no ${name}`);
    reads[name] = async (...args) => { assertCurrent(); return chainReads[name](...args); };
  }
  const observeUncompared = reads.observeTransfer;
  reads.observeTransfer = async (...args) => {
    const seen = await observeUncompared(...args);
    if (seen?.status !== 'included' || Object.hasOwn(seen, 'sourceDisposition')) return seen;
    return Object.hasOwn(seen, 'reason') ? seen : { ...seen, reason: NO_SIGNED_COPY_COMPARED };
  };
  // A native reader names its comparison with the signed copy in `sourceDisposition`, and leaves it out when it has no copy.
  // When a confirmed payment copy reader is provided, compare the full confirmed transaction body and finality against it.
  const observe = reads.observePurchaseTransfer;
  reads.observePurchaseTransfer = async (...args) => {
    const seen = await observe(...args);
    if (seen?.status !== 'included' || Object.hasOwn(seen, 'sourceDisposition')) return seen;
    const hash = args[0], options = args[1];
    if (confirmedCopy === null || typeof hash !== 'string' || !HASH.test(hash)) return NO_SIGNED_COPY;
    let copy;
    try { copy = confirmedCopy(hash); } catch { copy = null; }
    if (!copy) return NO_SIGNED_COPY;
    // The status is read first, so that the body compared below is the one after the block's result was recorded.
    let recorded = null;
    assertCurrent();
    try { recorded = resultRecorded(await transactionStatus(hash, options), seen.blockNumber); } catch { /* A failed read says nothing about the result. */ }
    assertCurrent();
    options?.signal?.throwIfAborted?.();
    if (recorded !== true) return recorded === false ? RESULT_NOT_RECORDED : UNVERIFIED_COPY;
    let body = null;
    try { body = await reads.getTransaction(hash, options); } catch { /* A failed read leaves no body to compare. */ }
    // A session that ended or an abort throws here as it does in the first read, whether the second read answered or failed.
    assertCurrent();
    options?.signal?.throwIfAborted?.();
    return confirmedCopyMatchesChain({ seen, body, copy, hash }) ? withDisposition(seen, 'included') : UNVERIFIED_COPY;
  };
  return reads;
}

/**
 * Creates the Demos chain reader for identity reads, with the reads of
 * `chainReads` (the client's public reader or a native transport's
 * chainReader()) when one is passed. `assertCurrent` runs before each read,
 * `evidenceMode` included, and throws once the reader's session has ended. An
 * included transfer without `sourceDisposition` is answered `unavailable`
 * unless `confirmedCopy` returns a verified signed copy that matches the
 * observation's finality and full transaction body. That copy path first asks
 * `transactionStatus(hash, options)`, the node's `getTransactionStatus` answer,
 * and is `pending` until the result of the including block is recorded.
 *
 * Returns a frozen object: `network`, `rpcOrigin`, `pinnedIdentity` and
 * `observer` (from `chainReads`, else null), `evidenceMode`
 * (`simulated-fixture` once an answer from a loopback RPC, to this reader or
 * to `chainReads`, is marked simulated, else `public-chain-read`),
 * `getIdentities` and the delegated reads. `getIdentities(address, { timeoutMs })` resolves the
 * decoded `{ result: 200, response }` envelope and rejects OutboundError
 * `unavailable` (no answer, non-200 result) or `invalid` (oversized, malformed
 * or out-of-bounds answer).
 *
 * Throws TypeError when `chainReads` lacks one of the public reads or
 * `confirmedCopy` is neither a function nor null, or comes without a
 * `transactionStatus` function.
 */
export function createDemosChainReader({ rpcUrl, network, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch, chainReads = null, assertCurrent = () => {}, confirmedCopy = null, transactionStatus = null }) {
  if (confirmedCopy !== null && typeof confirmedCopy !== 'function') throw new TypeError('confirmedCopy must be a function or null');
  if (confirmedCopy !== null && typeof transactionStatus !== 'function') throw new TypeError('confirmedCopy needs a transactionStatus function');
  const endpoint = new URL(rpcUrl);
  const reads = delegatedReads(chainReads, assertCurrent, confirmedCopy, transactionStatus);
  const loopback = isLoopbackRpc(endpoint);
  let markedSimulated = false;

  const observingFetch = async (input, init) => {
    const response = await fetchImpl(input, init);
    if (loopback && response.headers.get(SIMULATION_HEADER)) markedSimulated = true;
    return response;
  };

  async function getIdentities(address, { timeoutMs: readTimeoutMs = timeoutMs } = {}) {
    assertCurrent();
    const envelope = await fetchBoundedJson(endpoint, {
      fetchImpl: observingFetch,
      method: 'POST',
      body: { method: 'gcr_routine', params: [{ method: 'getIdentities', params: [normalizeDemosAddress(address)] }] },
      headers: UNSIGNED_SDK_HEADERS,
      timeoutMs: Math.min(timeoutMs, readTimeoutMs),
      maxBytes: DEMOS_CCI_RESPONSE_LIMITS.maxEncodedBytes,
      expectedOrigin: endpoint.origin,
    });
    if (envelope === null || typeof envelope !== 'object' || envelope.result !== 200 || !Object.hasOwn(envelope, 'response')) {
      throw new OutboundError('unavailable', 'Demos RPC gcr_routine getIdentities returned a non-200 result');
    }
    try {
      assertDemosCciResponseBounds(envelope);
    } catch (error) {
      throw new OutboundError('invalid', `getIdentities response rejected: ${String(error?.message ?? error).slice(0, 120)}`, { cause: error });
    }
    return envelope;
  }

  return Object.freeze({
    ...reads,
    network,
    rpcOrigin: endpoint.origin,
    pinnedIdentity: chainReads?.pinnedIdentity ?? null,
    observer: chainReads?.observer ?? null,
    get evidenceMode() {
      assertCurrent();
      return markedSimulated || (loopback && chainReads?.evidenceMode === SIMULATED) ? SIMULATED : PUBLIC_READ;
    },
    getIdentities,
  });
}
