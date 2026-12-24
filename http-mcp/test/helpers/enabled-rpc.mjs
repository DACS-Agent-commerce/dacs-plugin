// Test-owned enabled RPC adapter over recorded TP-1 node observations and
// simulated chain/directory fixtures. Strips `x-dacs-simulation` only inside
// this test adapter for forwarded read-only fixture responses; supplies no
// live testnet evidence and must never be imported by `src/`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as evidenceRecorder from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { loadConfig } from '../../src/config.mjs';
import { purchasePathHeld } from '../../src/sdk/purchase-hold.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OBSERVATIONS_DIR = join(HERE, '..', 'fixtures', 'tp1-observations');
const OBSERVATION_FILES = Object.freeze({
  block0: 'block0.json',
  block1: 'block1.json',
  block2: 'block2.json',
  'genesis-string-zero': 'genesis-string-zero.json',
  network: 'network.json',
});
const PURCHASE_HOLD_FILE = join(HERE, '..', '..', 'src', 'sdk', 'purchase-hold.mjs');

export const RECORDED_RPC_ORIGIN = 'https://rpc.recorded.invalid';
// Cross-checked literal of the reviewed TP-1 block-two hash (not exported by the package entry).
export const TP1_REVIEWED_BLOCK_TWO_HASH = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
export const recorderNamespace = evidenceRecorder;

const READ_ONLY_RPC_MESSAGES = new Set([
  'getBlockByNumber',
  'getNetworkInfo',
  'getAddressInfo',
  'getNetworkParameters',
  'getAddressNonce',
  'getTransactionStatus',
  'getTxByHash',
]);

const HEX_64 = /^[0-9a-f]{64}$/;
const DIRECTORY_DETAIL_PATH = /^\/api\/dacs\/listings\/[^/]+\/\d+$/;

function loadObservation(name, overrides) {
  const capture = overrides && Object.hasOwn(overrides, name)
    ? overrides[name]
    : JSON.parse(readFileSync(join(OBSERVATIONS_DIR, OBSERVATION_FILES[name]), 'utf8'));
  if (!capture || typeof capture !== 'object') throw new Error(`missing TP-1 capture: ${name}`);
  if (typeof capture.time !== 'string' || !capture.time) throw new Error(`TP-1 capture ${name} lacks time provenance`);
  if (capture.http !== 200 || typeof capture.body !== 'string') throw new Error(`TP-1 capture ${name} has invalid status or body`);
  let parsed;
  try {
    parsed = JSON.parse(capture.body);
  } catch (error) {
    throw new Error(`TP-1 capture ${name} body is not valid JSON: ${error.message}`);
  }
  return { http: capture.http, body: capture.body, time: capture.time, parsed };
}

function validateCaptures(record, overrides) {
  const identity = record?.chainIdentity;
  if (typeof identity !== 'string' || !HEX_64.test(identity)) {
    throw new Error('enabled RPC fixture requires an approved record with a 64-hex chainIdentity');
  }
  const block0 = loadObservation('block0', overrides);
  if (block0.parsed?.result !== 400) throw new Error('block0 capture must be a result-400 reply');

  const genesis = loadObservation('genesis-string-zero', overrides);
  if (genesis.parsed?.result !== 200 || genesis.parsed?.response?.number !== 0 || genesis.parsed?.response?.hash !== identity) {
    throw new Error('genesis-string-zero capture does not match record chainIdentity');
  }

  const block1 = loadObservation('block1', overrides);
  const block1Hash = block1.parsed?.response?.hash;
  if (
    block1.parsed?.result !== 200
    || block1.parsed?.response?.number !== 1
    || block1.parsed?.response?.content?.previousHash !== identity
    || typeof block1Hash !== 'string'
    || !HEX_64.test(block1Hash)
  ) {
    throw new Error('block1 capture does not link to record chainIdentity');
  }

  const block2 = loadObservation('block2', overrides);
  if (
    block2.parsed?.result !== 200
    || block2.parsed?.response?.number !== 2
    || block2.parsed?.response?.content?.previousHash !== block1Hash
    || block2.parsed?.response?.hash !== TP1_REVIEWED_BLOCK_TWO_HASH
  ) {
    throw new Error('block2 capture does not match block1 hash or reviewed block-two hash');
  }

  const network = loadObservation('network', overrides);
  if (network.parsed?.result !== 200 || !network.parsed?.response || typeof network.parsed.response !== 'object') {
    throw new Error('network capture is invalid');
  }

  return { block0, genesis, block1, block2, network };
}

function captureResponse(capture) {
  return new Response(capture.body, {
    status: capture.http,
    headers: { 'content-type': 'application/json' },
  });
}

function copyHeaders(initHeaders) {
  const headers = new Headers(initHeaders ?? undefined);
  headers.delete('host');
  return headers;
}

async function rebuildWithoutSimulation(response) {
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`redirects are refused by the enabled RPC fixture (status ${response.status})`);
  }
  const bytes = await response.arrayBuffer();
  const contentType = response.headers.get('content-type') ?? 'application/json';
  return new Response(bytes, { status: response.status, headers: { 'content-type': contentType } });
}

/**
 * Re-runs the real `loadConfig` over the harness's own config values with SDK
 * purchases on, intent approval on, auto-advance off, testnet-held profile,
 * recorded-rpc authority, the canonical HTTPS RPC root, purchase limits of 23,
 * and the single imported evidence recorder namespace.
 */
export function enabledConfig(settings = {}) {
  return (config) => loadConfig({
    DACS_PUBLIC_ORIGIN: config.publicOrigin,
    DACS_ALLOW_INSECURE_LOCALHOST: '1',
    DACS_OAUTH_COOKIE_KEYS: config.cookieKeys.join(','),
    DACS_DATA_DIR: config.dataDir,
    DACS_ALLOWED_REDIRECT_ORIGINS: config.allowedRedirectOrigins.join(','),
    ...(config.directory ? { DACS_DIRECTORY_ORIGIN: config.directory.origin } : {}),
    DACS_SDK_PURCHASES: 'on',
    DACS_INTENT_APPROVAL: 'on',
    DACS_PORTAL_AUTO_ADVANCE: 'off',
    DACS_CHAIN_NETWORK: 'demos-testnet',
    DACS_EMBEDDED_WALLET_WRITES: 'testnet-held',
    DACS_TP1_TRANSPORT_AUTHORITY: 'recorded-rpc',
    DACS_CHAIN_RPC_URL: `${RECORDED_RPC_ORIGIN}/`,
    DACS_MAX_UNPAID_PURCHASES_PER_ACCOUNT: '23',
    DACS_MAX_UNPAID_PURCHASES_PER_WALLET: '23',
    DACS_MAX_PURCHASE_STARTS_PER_ACCOUNT_PER_HOUR: '23',
    ...settings,
  }, { recorderNamespace });
}

/**
 * Asserts that the running purchase-hold state matches the shipped source file
 * on disk, failing if the test-only hold lift was imported in a shipped-form file.
 */
export function assertShippedForm() {
  const source = readFileSync(PURCHASE_HOLD_FILE, 'utf8');
  const shippedHeld = /^const PURCHASE_PATH_HELD = true;$/m.test(source);
  const runningHeld = Boolean(purchasePathHeld?.());
  assert.equal(runningHeld, shippedHeld, 'shipped-form test must not run with the purchase hold lifted');
}

/**
 * Builds the test-owned fetch adapter over the five recorded TP-1 observations,
 * the seeded storage locator on `chain`, and read-only directory queries on
 * `directory`. Rejects any other origin, path, redirect, or write RPC method.
 */
export function startEnabledRpcFixture({ chain, directory, record, locator, overrides } = {}) {
  const captures = validateCaptures(record, overrides);
  const directoryOrigin = directory ? new URL(directory.url).origin : null;
  const trace = [];
  let phase = 'boot';

  function markPhase(next) {
    phase = String(next);
  }

  async function fetchImpl(input, init = {}) {
    const reqUrl = input instanceof Request ? input.url : String(input);
    const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const url = new URL(reqUrl);

    if (url.origin === RECORDED_RPC_ORIGIN) {
      if (method === 'GET' && url.pathname.startsWith('/storage-program/')) {
        const expectedPath = locator ? `/storage-program/${locator}` : null;
        if (!expectedPath || url.pathname !== expectedPath || url.search || url.hash) {
          throw new Error(`enabled RPC fixture refused storage locator path: ${url.pathname}`);
        }
        const upstream = await fetch(`${chain.url}${url.pathname}`, {
          method: 'GET',
          headers: copyHeaders(init.headers ?? (input instanceof Request ? input.headers : undefined)),
          redirect: 'manual',
        });
        const out = await rebuildWithoutSimulation(upstream);
        trace.push({
          kind: 'storage',
          phase,
          method,
          origin: url.origin,
          path: url.pathname,
          locator,
          status: out.status,
          responseHadSimulationHeader: out.headers.has('x-dacs-simulation'),
        });
        return out;
      }

      if (method === 'POST' && (url.pathname === '/' || url.pathname === '')) {
        const rawBody = typeof init.body === 'string'
          ? init.body
          : init.body instanceof Uint8Array
            ? Buffer.from(init.body).toString('utf8')
            : input instanceof Request
              ? await input.clone().text()
              : '';
        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          throw new Error('enabled RPC fixture refused non-JSON RPC body');
        }
        if (parsed?.method !== 'nodeCall' || !Array.isArray(parsed.params) || !parsed.params[0]) {
          throw new Error(`enabled RPC fixture refused RPC method: ${String(parsed?.method)}`);
        }
        const call = parsed.params[0];
        const rpcMessage = call?.message;
        if (!READ_ONLY_RPC_MESSAGES.has(rpcMessage)) {
          throw new Error(`enabled RPC fixture refused non-read-only RPC call: ${String(rpcMessage)}`);
        }

        let out;
        if (rpcMessage === 'getBlockByNumber') {
          const blockNumber = call?.data?.blockNumber;
          if (blockNumber === 0) out = captureResponse(captures.block0);
          else if (blockNumber === '0') out = captureResponse(captures.genesis);
          else if (blockNumber === 1) out = captureResponse(captures.block1);
          else if (blockNumber === 2) out = captureResponse(captures.block2);
          else {
            const upstream = await fetch(`${chain.url}/`, {
              method: 'POST',
              headers: copyHeaders(init.headers ?? (input instanceof Request ? input.headers : undefined)),
              body: rawBody,
              redirect: 'manual',
            });
            out = await rebuildWithoutSimulation(upstream);
          }
          trace.push({
            kind: 'rpc',
            phase,
            method,
            origin: url.origin,
            path: url.pathname,
            rpcMessage,
            blockNumber,
            status: out.status,
            responseHadSimulationHeader: out.headers.has('x-dacs-simulation'),
          });
          return out;
        }

        if (rpcMessage === 'getNetworkInfo') {
          out = captureResponse(captures.network);
        } else {
          const upstream = await fetch(`${chain.url}/`, {
            method: 'POST',
            headers: copyHeaders(init.headers ?? (input instanceof Request ? input.headers : undefined)),
            body: rawBody,
            redirect: 'manual',
          });
          out = await rebuildWithoutSimulation(upstream);
        }
        trace.push({
          kind: 'rpc',
          phase,
          method,
          origin: url.origin,
          path: url.pathname,
          rpcMessage,
          status: out.status,
          responseHadSimulationHeader: out.headers.has('x-dacs-simulation'),
        });
        return out;
      }

      throw new Error(`enabled RPC fixture refused RPC request: ${method} ${url.pathname}`);
    }

    if (directoryOrigin && url.origin === directoryOrigin) {
      if (method !== 'GET' || (url.pathname !== '/api/dacs/listings' && !DIRECTORY_DETAIL_PATH.test(url.pathname))) {
        throw new Error(`enabled RPC fixture refused directory request: ${method} ${url.pathname}`);
      }
      const upstream = await fetch(`${directory.url}${url.pathname}${url.search}`, {
        method: 'GET',
        headers: copyHeaders(init.headers ?? (input instanceof Request ? input.headers : undefined)),
        redirect: 'manual',
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        throw new Error(`redirects are refused by the enabled RPC fixture (status ${upstream.status})`);
      }
      trace.push({
        kind: 'directory',
        phase,
        method,
        origin: url.origin,
        path: url.pathname,
        status: upstream.status,
        responseHadSimulationHeader: upstream.headers.has('x-dacs-simulation'),
      });
      return upstream;
    }

    throw new Error(`enabled RPC fixture refused origin: ${url.origin}`);
  }

  return { fetchImpl, trace, markPhase };
}
