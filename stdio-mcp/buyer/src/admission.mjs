// Read-only testnet identity checks for the buyer. This module has no wallet,
// signer or broadcaster. The admission entry compares the approved record
// (a constant below, never read from env or from the node) with what the
// configured Demos node reports, and refuses with `testnet_admission_refused`
// on any difference. A mainnet or unknown chain reports a different block-one
// predecessor and is refused inside the binder as `identity_mismatch`.
//
// ---------------------------------------------------------------------------
// Ported from the earlier buyer runtime binder.
// ---------------------------------------------------------------------------

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';

// ---------------------------------------------------------------------------
// The network label alone cannot identify the approved testnet.
// The chain identity is the hash of block zero. When the node does not
// serve block zero, the documented fallback checks that hash against
// the previousHash field in the content of confirmed block one.
export const DEC16_TESTNET = Object.freeze({
  network: 'demos-testnet',
  chainIdentity: 'd59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc',
  pinVersion: 'dacs-demos-testnet-identity/2026-10-21',
});
export const DEC16_BLOCK_ONE_FALLBACK = Object.freeze({
  blockZeroUnavailable: 'literal-error',
  documentation: 'Demos testnet nodes do not serve block 0 (`getBlockByNumber` 0 returns 400). The chain identity is block 1\'s `content.previousHash`, checked against the approved DEC-16 record `dacs-demos-testnet-identity/2026-10-21`.',
});
/** Block one hash for test comparisons only. Admission uses its predecessor. */
export const DEC16_BLOCK_ONE_HASH = '4a9b8c965fad45d7495b2a9dfd61d19f3d87ea67846696cabe7a2ea0930141e9';
export const ADMISSION_REFUSED = 'testnet_admission_refused';

// ---------------------------------------------------------------------------

// Ported from the earlier buyer runtime binder.

//
// Read-only, injectable Demos network binding. This module has no fetch, wallet,
// signer or broadcaster and does not enable any payment profile.
//
// Integration contract: `expected` comes from independently reviewed source
// pins, never from the observed node or a global network label. `reader` is the
// trusted transport owner. Its getContext() returns the actual active network,
// exact endpoint, transportAuthority identifier and reconnect connectionId.
// getBlockByNumber(height, policy) must honor no-store/error-on-redirect, bound
// its decoded response and enforce its own transport cancellation policy, then
// return { value: <SDK getBlockByNumber material>, context, observedAt,
//          fromCache: false, redirected: false } for that actual request.
// `value` can be a direct block or the SDK {result:200,response:<block>} shape.
// A transport cannot establish its authority by copying the expected values;
// the caller must bind this receipt to its actual egress/connection state.
//
// Persist returned records in the operation journal. Recheck after endpoint or
// connection changes, and use beforeSignature/beforeBroadcast immediately at
// each respective consumer fence. They always read again. Recovery records are
// comparison material, not execution permits; recover() always observes anew.
// These methods do not make the later sign/broadcast atomic. The transport
// owner must hold its connection/endpoint fence through those external actions.
export const DEMOS_NETWORK_BINDING_VERSION = 'dacs-demos-network-binding/v1';
const HASH = /^(?:0x)?([0-9a-f]{64})$/;
const NETWORK = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const EXPECTED_KEYS = ['network', 'chainIdentity', 'pinVersion', 'endpoint', 'transportAuthority'];
const CONTEXT_KEYS = ['network', 'endpoint', 'transportAuthority', 'connectionId'];
const RECORD_KEYS = ['bindingVersion', 'bindingId', ...EXPECTED_KEYS, 'connectionId', 'source', 'observedAt', 'expiresAt'];

export class NetworkBindingError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'NetworkBindingError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new NetworkBindingError(code, message); };
const exactMatch = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value;

function record(value, code = 'malformed_observation') {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    fail(code, 'A plain data record is required');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some((key) => typeof key !== 'string' || !Object.hasOwn(descriptors[key], 'value'))) {
    fail(code, 'Accessor and symbolic data are not accepted');
  }
  return Object.fromEntries(Object.entries(descriptors).map(([key, entry]) => [key, entry.value]));
}

function exactKeys(value, keys, code) {
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    fail(code, 'The record schema is not exact');
  }
}

function identity(value, code = 'malformed_observation') {
  const match = typeof value === 'string' ? HASH.exec(value) : null;
  if (!match || match[0] !== value) fail(code, 'Chain identity must be canonical lowercase 64-hex material');
  return match[1];
}

function endpoint(value, code) {
  let parsed;
  try { parsed = new URL(value); } catch { fail(code, 'A canonical HTTPS endpoint is required'); }
  if (typeof value !== 'string' || parsed.href !== value || parsed.protocol !== 'https:'
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail(code, 'A canonical HTTPS endpoint without credentials, query or fragment is required');
  }
  return value;
}

function identifier(value, code) {
  if (!exactMatch(IDENTIFIER, value)) fail(code, 'A bounded authority or version identifier is required');
  return value;
}

function timestamp(value, code) {
  if (!Number.isSafeInteger(value) || value <= 0) fail(code, 'A positive safe-integer timestamp is required');
  return value;
}

function contextOf(value) {
  const context = record(value, 'transport_mismatch');
  exactKeys(context, CONTEXT_KEYS, 'transport_mismatch');
  if (!exactMatch(NETWORK, context.network)) fail('transport_mismatch', 'Transport network label is malformed');
  endpoint(context.endpoint, 'transport_mismatch');
  identifier(context.transportAuthority, 'transport_mismatch');
  identifier(context.connectionId, 'transport_mismatch');
  return Object.freeze(context);
}

function sameContext(left, right) {
  return CONTEXT_KEYS.every((key) => left[key] === right[key]);
}

function bindingId(expected) {
  return createHash('sha256').update(JSON.stringify([
    DEMOS_NETWORK_BINDING_VERSION, ...EXPECTED_KEYS.map((key) => expected[key]),
  ])).digest('hex');
}

function sdkValue(value) {
  if (value === 'error') return value;
  const data = record(value);
  if (Object.hasOwn(data, 'response')) {
    if (Object.hasOwn(data, 'result') && data.result !== 200) fail('unavailable', 'The SDK read did not return result 200');
    if (['hash', 'number', 'id', 'status', 'content', 'chainIdentity', 'genesisHash'].some((key) => Object.hasOwn(data, key))) {
      fail('ambiguous_observation', 'Block data conflicts with the SDK response envelope');
    }
    return data.response === 'error' ? 'error' : record(data.response);
  }
  if (Object.hasOwn(data, 'result')) fail('malformed_observation', 'The SDK result has no response');
  return data;
}

function exactHeight(block, height) {
  const heights = ['number', 'id'].filter((key) => Object.hasOwn(block, key)).map((key) => block[key]);
  if (heights.length === 0 || heights.some((value) => value !== height)
    || (height === 1 && block.number !== 1)) fail('wrong_block', 'Block height is absent, conflicting or incorrect');
  if (block.status !== 'confirmed') fail('wrong_block', 'The identity block is not confirmed');
}

function exactAliases(block, expectedIdentity) {
  for (const key of ['chainIdentity', 'genesisHash']) {
    if (Object.hasOwn(block, key) && identity(block[key]) !== expectedIdentity) {
      fail('conflicting_identity', 'Block identity aliases conflict');
    }
  }
}

/**
 * No default pin exists. fallback, when needed, must be exactly
 * { blockZeroUnavailable: 'literal-error', documentation: '<reviewed reference>' }.
 * SDK source documents this specific first-queryable-block-one convention.
 * A timeout, null, malformed block or non-200 result never enables fallback.
 */
export function createDemosNetworkBinder({ expected: input, reader, fallback = null, now = () => Date.now(), maxAgeMs = 10_000, timeoutMs = 10_000 } = {}) {
  const expected = record(input, 'unpinned_network');
  exactKeys(expected, EXPECTED_KEYS, 'unpinned_network');
  if (!exactMatch(NETWORK, expected.network)) fail('unpinned_network', 'An exact reviewed network label is required');
  expected.chainIdentity = identity(expected.chainIdentity, 'unpinned_network');
  identifier(expected.pinVersion, 'unpinned_network');
  endpoint(expected.endpoint, 'unpinned_network');
  identifier(expected.transportAuthority, 'unpinned_network');
  Object.freeze(expected);
  if (!reader || typeof reader.getContext !== 'function' || typeof reader.getBlockByNumber !== 'function'
    || typeof now !== 'function') fail('invalid_reader', 'An injectable read-only transport and clock are required');
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1 || maxAgeMs > 60_000) fail('invalid_policy', 'Read freshness must be between 1 and 60000 milliseconds');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) fail('invalid_policy', 'Observation timeout must be between 1 and 60000 milliseconds');
  let fallbackPolicy = null;
  if (fallback !== null) {
    fallbackPolicy = record(fallback, 'invalid_policy');
    exactKeys(fallbackPolicy, ['blockZeroUnavailable', 'documentation'], 'invalid_policy');
    if (fallbackPolicy.blockZeroUnavailable !== 'literal-error' || typeof fallbackPolicy.documentation !== 'string'
      || !fallbackPolicy.documentation.trim() || fallbackPolicy.documentation.length > 512) {
      fail('invalid_policy', 'The block-one fallback requires a documented literal-error policy');
    }
    Object.freeze(fallbackPolicy);
  }
  const id = bindingId(expected);
  let lastTurn = Promise.resolve();
  const clock = () => timestamp(now(), 'invalid_clock');
  const fresh = (observedAt, at) => {
    timestamp(observedAt, 'stale_observation');
    if (observedAt > at || at - observedAt > maxAgeMs) fail('stale_observation', 'The read is stale or from the future');
  };

  // One wall-clock deadline covers context reads and both possible block reads.
  // A timed-out injected operation is read-only and cannot yield a later fence.
  async function bounded(callback, deadline) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining < 1) fail('unavailable', 'The identity observation deadline expired');
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(callback),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new NetworkBindingError('unavailable', 'The identity observation deadline expired')), remaining);
        }),
      ]);
      if (performance.now() > deadline) fail('unavailable', 'The identity observation deadline expired');
      return result;
    } finally { clearTimeout(timer); }
  }

  async function context(deadline) {
    let actual;
    try { actual = await bounded(() => reader.getContext(), deadline); }
    catch (cause) { throw new NetworkBindingError('unavailable', 'Transport context is unavailable', { cause }); }
    const value = contextOf(actual);
    if (value.network !== expected.network || value.endpoint !== expected.endpoint
      || value.transportAuthority !== expected.transportAuthority) fail('transport_mismatch', 'The active transport differs from the reviewed network, endpoint or authority');
    return value;
  }

  async function read(height, connection, deadline) {
    const before = await context(deadline);
    if (!sameContext(before, connection)) fail('connection_changed', 'The transport reconnected during identity observation');
    const requestedAt = clock();
    let receipt;
    try {
      receipt = await bounded(() => reader.getBlockByNumber(height, Object.freeze({ cache: 'no-store', redirect: 'error' })), deadline);
    } catch (cause) { throw new NetworkBindingError('unavailable', 'The identity read is unavailable', { cause }); }
    const read = record(receipt);
    exactKeys(read, ['value', 'context', 'observedAt', 'fromCache', 'redirected'], 'malformed_observation');
    if (read.fromCache !== false) fail('cached_observation', 'Cached or unspecified-cache identity reads are rejected');
    if (read.redirected !== false) fail('redirected_observation', 'Redirected or unspecified-route identity reads are rejected');
    const readContext = contextOf(read.context);
    if (!sameContext(readContext, connection)) fail('transport_mismatch', 'The read receipt differs from the active transport');
    fresh(read.observedAt, clock());
    if (read.observedAt < requestedAt) fail('stale_observation', 'The identity read predates this request');
    const after = await context(deadline);
    if (!sameContext(after, connection)) fail('connection_changed', 'The transport changed during identity observation');
    return { value: sdkValue(read.value), observedAt: read.observedAt };
  }

  function persisted(value, { allowExpired = false } = {}) {
    const saved = record(value, 'binding_mismatch');
    exactKeys(saved, RECORD_KEYS, 'binding_mismatch');
    if (saved.bindingVersion !== DEMOS_NETWORK_BINDING_VERSION || saved.bindingId !== id
      || EXPECTED_KEYS.some((key) => saved[key] !== expected[key])) fail('binding_mismatch', 'The saved binding version or reviewed identity differs');
    identifier(saved.connectionId, 'binding_mismatch');
    const source = record(saved.source, 'binding_mismatch');
    exactKeys(source, ['kind', 'blockNumber', 'blockHash', 'fallbackDocumentation'], 'binding_mismatch');
    const hash = identity(source.blockHash, 'binding_mismatch');
    if ((source.kind === 'block-zero-hash' && (source.blockNumber !== 0 || hash !== expected.chainIdentity || source.fallbackDocumentation !== null))
      || (source.kind === 'confirmed-block-one-predecessor' && (source.blockNumber !== 1 || !fallbackPolicy
        || source.fallbackDocumentation !== fallbackPolicy.documentation))
      || !['block-zero-hash', 'confirmed-block-one-predecessor'].includes(source.kind)) {
      fail('binding_mismatch', 'The saved binding source differs from the configured read policy');
    }
    timestamp(saved.observedAt, 'binding_mismatch');
    timestamp(saved.expiresAt, 'binding_mismatch');
    if (saved.expiresAt !== saved.observedAt + maxAgeMs || saved.observedAt > clock()) fail('binding_mismatch', 'The saved binding timestamps are invalid');
    if (!allowExpired) fresh(saved.observedAt, clock());
    return saved;
  }

  // Overlapping calls take turns in call order. The wait counts against the
  // call's own deadline, and each call then makes its own fresh observation.
  async function observe(saved = undefined, recovery = false) {
    const deadline = performance.now() + timeoutMs;
    const previous = lastTurn;
    let endTurn;
    const turn = new Promise((resolve) => { endTurn = resolve; });
    // A call that stops waiting must not let a later one pass the running one.
    lastTurn = previous.then(() => turn);
    try {
      await bounded(() => previous, deadline);
      if (saved !== undefined) persisted(saved, { allowExpired: recovery });
      const connection = await context(deadline);
      const zero = await read(0, connection, deadline);
      let observedIdentity;
      let observedAt = zero.observedAt;
      let source;
      if (zero.value === 'error') {
        if (!fallbackPolicy) fail('unavailable', 'Block zero is unavailable and no reviewed block-one fallback is configured');
        const first = await read(1, connection, deadline);
        if (first.value === 'error') fail('unavailable', 'Block one is unavailable');
        exactHeight(first.value, 1);
        const content = record(first.value.content);
        observedIdentity = identity(content.previousHash);
        exactAliases(first.value, observedIdentity);
        if (Object.hasOwn(first.value, 'previousHash') && identity(first.value.previousHash) !== observedIdentity) {
          fail('conflicting_identity', 'Block predecessor aliases conflict');
        }
        observedAt = first.observedAt;
        source = { kind: 'confirmed-block-one-predecessor', blockNumber: 1, blockHash: identity(first.value.hash), fallbackDocumentation: fallbackPolicy.documentation };
        fresh(zero.observedAt, clock());
      } else {
        exactHeight(zero.value, 0);
        observedIdentity = identity(zero.value.hash);
        exactAliases(zero.value, observedIdentity);
        source = { kind: 'block-zero-hash', blockNumber: 0, blockHash: observedIdentity, fallbackDocumentation: null };
      }
      if (observedIdentity !== expected.chainIdentity) fail('identity_mismatch', 'The observed chain differs from the independently reviewed pin');
      if (!sameContext(await context(deadline), connection)) fail('connection_changed', 'The transport changed before the binding fence');
      fresh(observedAt, clock());
      const expiresAt = timestamp(observedAt + maxAgeMs, 'invalid_clock');
      return Object.freeze({
        bindingVersion: DEMOS_NETWORK_BINDING_VERSION, bindingId: id, ...expected,
        connectionId: connection.connectionId, source: Object.freeze(source), observedAt, expiresAt,
      });
    } finally { endTurn(); }
  }

  return Object.freeze({
    bind: () => observe(),
    recheck: (saved) => saved === undefined ? fail('binding_mismatch', 'Recheck requires a saved binding') : observe(saved),
    recover: (saved) => saved === undefined ? fail('binding_mismatch', 'Recovery requires a saved binding') : observe(saved, true),
    beforeSignature: (saved) => saved === undefined ? fail('binding_mismatch', 'The signature fence requires a saved binding') : observe(saved),
    beforeBroadcast: (saved) => saved === undefined ? fail('binding_mismatch', 'The broadcast fence requires a saved binding') : observe(saved),
  });
}
// Ported from the earlier buyer runtime binder.

// ---------------------------------------------------------------------------
// Testnet reader: the binder's injectable transport. It issues the same RPC the
// SDK's Demos.getBlockByNumber issues (POST <rpcUrl> {method:'nodeCall',
// params:[{message:'getBlockByNumber', data:{blockNumber}}]}, see
// node_modules/@kynesyslabs/demosdk/build/websdk/demosclass.js `call`) over a
// direct bounded HTTPS JSON call: no-store, redirect:'error', 10 s timeout,
// 1 MiB body cap. The SDK's `call` never throws and swallows transport state
// (redirects, cache), which the binder must see, so it is not used here.
const READ_TIMEOUT_MS = 10_000;
const READ_MAX_BYTES = 1024 * 1024;
const ENVELOPE_KEYS = new Set(['result', 'response', 'extra', 'require_reply']);
// Each admission or fence owns only the POST running in its observation.
const observation = new AsyncLocalStorage();

function transportAuthority({ host }) {
  // A slash cannot occur in a URL host, so encoded names cannot alias literal ones.
  return exactMatch(IDENTIFIER, host) ? host : 'sha256/' + createHash('sha256').update(host).digest('hex');
}

function canonicalRpcUrl(rpcUrl) {
  let parsed;
  try { parsed = new URL(rpcUrl); } catch { throw Error('rpc_url_refused'); }
  if (parsed.href !== rpcUrl || parsed.protocol !== 'https:' || parsed.username || parsed.password
    || rpcUrl.includes('?') || rpcUrl.includes('#')) throw Error('rpc_url_refused');
  return parsed;
}

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/** The block-zero fallback requires result 400 with the literal `error` response (inside an HTTP 200). */
function isBlockZeroLiteralError(answer) {
  return plain(answer) && answer.result === 400 && answer.response === 'error'
    && Object.keys(answer).every((key) => ENVELOPE_KEYS.has(key));
}

async function readBounded(response, endpoint, maxBytes, signal) {
  const reader = response?.body?.getReader?.();
  const cancel = () => { reader?.cancel().catch(() => {}); };
  try {
    if (response?.redirected !== false || response.url !== endpoint) throw Error('rpc_route_refused');
    if (response.status !== 200) throw Error('rpc_status_refused');
    if (!reader) throw Error('rpc_stream_required');
    const declared = Number(response.headers?.get?.('content-length') ?? 0);
    if (!Number.isSafeInteger(declared) || declared < 0 || declared > maxBytes) throw Error('rpc_response_too_large');
    signal.addEventListener('abort', cancel, { once: true });
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw Error('rpc_response_too_large');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) {
    cancel();
    throw error;
  } finally { signal.removeEventListener('abort', cancel); }
}

/** Returns a bounded block reader using the caller's fetch implementation. */
export function createTestnetReader({ rpcUrl, fetchImpl, now = () => Date.now(), timeoutMs = READ_TIMEOUT_MS, maxBytes = READ_MAX_BYTES } = {}) {
  const url = canonicalRpcUrl(rpcUrl);
  if (typeof fetchImpl !== 'function') throw Error('rpc_fetch_required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > READ_TIMEOUT_MS
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > READ_MAX_BYTES) throw Error('rpc_policy_refused');
  const endpoint = url.href;
  const connectionId = `buyer-reader-${randomUUID()}`;
  const authority = transportAuthority(url);
  const context = () => ({ network: DEC16_TESTNET.network, endpoint, transportAuthority: authority, connectionId });
  async function post(body) {
    const controller = new AbortController();
    const { signal } = controller;
    let endWait;
    const deadline = new Promise((_, reject) => { endWait = reject; });
    const active = observation.getStore();
    const expire = () => {
      if (signal.aborted) return signal.reason;
      const error = Error('rpc_timeout');
      endWait(error);
      controller.abort(error);
      return error;
    };
    if (active) active.expire = expire;
    const timer = setTimeout(expire, timeoutMs);
    try {
      const response = await Promise.race([deadline, fetchImpl(endpoint, {
        method: 'POST', body: JSON.stringify(body), cache: 'no-store', redirect: 'error', signal,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      })]);
      return await Promise.race([deadline, readBounded(response, endpoint, maxBytes, signal)]);
    } finally {
      clearTimeout(timer);
      // When both timers fire together the binder still needs the reader's cause.
      if (active && !signal.aborted) active.expire = undefined;
    }
  }
  return Object.freeze({
    getContext: async () => context(),
    async getBlockByNumber(height, policy) {
      if (policy?.cache !== 'no-store' || policy?.redirect !== 'error') throw Error('rpc_policy_refused');
      if (!Number.isSafeInteger(height) || height < 0) throw Error('rpc_height_refused');
      const current = context();
      const answer = await post({ method: 'nodeCall', params: [{ message: 'getBlockByNumber', data: { blockNumber: height } }] });
      let value;
      if (height === 0 && isBlockZeroLiteralError(answer)) {
        value = 'error';
      } else if (plain(answer) && answer.result === 200 && plain(answer.response)
        && answer.response.number === height && answer.response.id === height + 1) {
        // The database row id is one higher than the block number. The binder treats id as a height.
        const block = { ...answer.response };
        delete block.id;
        value = { ...answer, response: block };
      } else throw Error('rpc_response_refused');
      return { value, context: current, observedAt: now(), fromCache: false, redirected: false };
    },
  });
}

function refused(error) {
  const wrapped = Error(ADMISSION_REFUSED, { cause: error });
  wrapped.code = error instanceof NetworkBindingError ? error.code : 'unavailable';
  return wrapped;
}

/** Returns a frozen admission and its fences. Failed observations throw testnet_admission_refused. */
export function createTestnetAdmission({ rpcUrl, fetchImpl, now = () => Date.now(), reader: injectedReader, maxAgeMs, timeoutMs } = {}) {
  const reader = injectedReader ?? createTestnetReader({ rpcUrl, fetchImpl, now, timeoutMs });
  const url = canonicalRpcUrl(rpcUrl);
  const expected = Object.freeze({ ...DEC16_TESTNET, endpoint: url.href, transportAuthority: transportAuthority(url) });
  const binder = createDemosNetworkBinder({ expected, reader, fallback: DEC16_BLOCK_ONE_FALLBACK, now, maxAgeMs, timeoutMs });
  const guarded = (operation) => async (...args) => {
    let saved;
    const active = {};
    try { saved = await observation.run(active, operation, ...args); } catch (error) {
      if (error?.code === 'unavailable' && active.expire) {
        throw refused(new NetworkBindingError(error.code, error.message, { cause: active.expire() }));
      }
      throw refused(error);
    }
    if (!saved || saved.chainIdentity !== DEC16_TESTNET.chainIdentity || saved.pinVersion !== DEC16_TESTNET.pinVersion) {
      throw refused(new NetworkBindingError('identity_mismatch', 'Binding record differs from the DEC-16 record'));
    }
    return saved;
  };
  const bind = guarded(binder.bind);
  const sameConnection = (operation) => guarded(async (saved) => {
    const fresh = await operation(saved);
    if (fresh.connectionId !== saved.connectionId) fail('connection_changed', 'The transport reconnected since binding');
    return fresh;
  });
  const fences = Object.freeze({
    beforeSignature: sameConnection(binder.beforeSignature),
    beforeBroadcast: sameConnection(binder.beforeBroadcast),
    recheck: guarded(binder.recheck),
    recover: guarded(binder.recover),
  });
  return Object.freeze({ expected, bind, async admit() { await bind(); return true; }, fences });
}
