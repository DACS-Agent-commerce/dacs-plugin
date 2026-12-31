// Runs one process of a scripted real-factory purchase against a parent loopback bridge
// (node RPC, Directory, seller, evidence visibility, and signature counts).
// Callers may pass test/helpers/stop-at-step.mjs via NODE_OPTIONS to exit at a saved step.
import { linkFromWrite } from './approval-link.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));

Object.assign(process.env, {
  NODE_ENV: 'test',
  DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1',
  DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))),
});

const fixture = new URL('../fixtures/delivery-reads.mjs', import.meta.url);
const deliveryHook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/protocol-purchases.mjs')
      && ['./native-payment-evidence-consumer.mjs', './dem-delivery-consumer.mjs'].includes(specifier)) {
      return { url: fixture.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { evidence } = await import(fixture);

await import('./activation-hook.mjs');
const network = await import('./seller-connector-hook.mjs');
const { doubles } = await import('./purchase-doubles.mjs');
await import('./client-hold-hook.mjs');
const { observed } = await import('./factory-observer.mjs');

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');
const { createBuyerServerFromEnv } = await import('../../src/server.mjs');
const { trustedNode } = await import('./enrollment-proof-fixture.mjs');
await import('@kynesyslabs/dacs-client');
deliveryHook.deregister();

const nativeFetch = globalThis.fetch;
const bridge = `http://127.0.0.1:${cfg.bridgePort}`;
const began = performance.now();
const startAt = cfg.startAt + (cfg.clockOffsetMs ?? 0);
const clock = { now: () => Math.floor(startAt + (performance.now() - began)) };
Date.now = clock.now;

evidence.visible = Boolean(cfg.evidenceVisible);

async function postBridge(path, payload) {
  const res = await nativeFetch(`${bridge}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res;
}

async function nodeFetch(input, init) {
  const url = new URL(input?.url ?? input);
  const rawBody = init?.body == null ? '' : (typeof init.body === 'string' ? init.body : Buffer.from(init.body).toString('utf8'));
  let headers = {};
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      for (const [k, v] of init.headers.entries()) headers[k] = v;
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = v;
    } else {
      headers = { ...init.headers };
    }
  }
  const res = await postBridge('/rpc', {
    url: url.href,
    method: init?.method ?? 'GET',
    headers,
    body: rawBody,
  });
  if (res.status === 599) throw new TypeError('fetch failed');
  const buf = Buffer.from(await res.arrayBuffer());
  const out = new Response(buf, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
  Object.defineProperty(out, 'url', { value: url.href });
  return out;
}

async function directoryFetch(input) {
  const url = new URL(input?.url ?? input);
  const res = await postBridge('/dir', { url: url.href });
  const buf = Buffer.from(await res.arrayBuffer());
  const out = new Response(buf, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
  Object.defineProperty(out, 'url', { value: url.href });
  return out;
}

globalThis.fetch = (input, init) => {
  const raw = String(input?.url ?? input);
  if (raw.startsWith('http://127.0.0.1:')) return nativeFetch(input, init);
  if (raw.startsWith(cfg.rpcUrl)) return nodeFetch(input, init);
  if (raw.startsWith(cfg.directoryOrigin)) return directoryFetch(input, init);
  return nativeFetch(input, init);
};

// Forward seller HTTPS connector calls to the parent's real createStartSeller instance.
function makeSellerRoute(method, path) {
  return async ({ origin, headers, body }) => {
    const res = await postBridge('/seller', {
      origin,
      method,
      path,
      headers,
      bodyBase64: body ? Buffer.from(body).toString('base64') : '',
    });
    const payload = await res.json();
    if (payload.committed) {
      for (const [k, v] of Object.entries(payload.committed)) doubles.agreements.set(k, v);
    }
    if (payload.hold) return { hold: true };
    if (payload.close) return { close: true };
    return {
      status: payload.status,
      headers: payload.headers ?? {},
      body: Buffer.from(payload.bodyBase64 ?? '', 'base64'),
    };
  };
}

const sellerRoutes = {};
for (const [method, path] of [
  ['GET', '/.well-known/dacs-seller.json'],
  ['POST', '/dacs/v1/sessions/begin'],
  ['POST', '/dacs/v1/sessions/bootstrap'],
  ['POST', '/dacs/v1/sessions/identity'],
  ['POST', '/dacs/v1/sessions/commands'],
]) {
  sellerRoutes[`${method} ${path}`] = makeSellerRoute(method, path);
}
network.sellers.set(cfg.sellerOrigin, { routes: sellerRoutes });
// Load any agreements committed by an earlier process into this child's readback double.
{
  const res = await nativeFetch(`${bridge}/agreements`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const existing = await res.json();
  for (const [k, v] of Object.entries(existing)) doubles.agreements.set(k, v);
}

// Count transaction and message signatures via Demos/Cryptography prototypes once loaded.
let sigHooked = false;
let msgSigs = 0;
let txSigs = 0;
const sigReports = [];
const reportSig = (kind) => {
  if (kind === 'message') msgSigs++; else txSigs++;
  sigReports.push(postBridge('/sig', { kind }).catch(() => {}));
};
async function hookSigsIfLoaded() {
  if (sigHooked) return;
  const { loadNodeDemos } = await import(new URL('./wallet/node-demos-loading.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
  await loadNodeDemos();
  const { Demos } = await import('@kynesyslabs/demosdk/websdk');
  const { Cryptography } = await import('@kynesyslabs/demosdk/encryption');
  const origSign = Demos.prototype.sign;
  Demos.prototype.sign = function sign(...args) {
    reportSig('transaction');
    return origSign.apply(this, args);
  };
  const origMsg = Demos.prototype.signMessage;
  Demos.prototype.signMessage = function signMessage(...args) {
    reportSig('message');
    return origMsg.apply(this, args);
  };
  const origCrypto = Cryptography.prototype.sign;
  Cryptography.prototype.sign = function sign(...args) {
    reportSig('message');
    return origCrypto.apply(this, args);
  };
  sigHooked = true;
}

let verifyDealCalls = 0;
let walletForCalls = 0;
let lastProtocol = null;
let lastReaders = null;
observed.change.createWalletFor = (real, options) => {
  const walletFor = real(options);
  return async (...args) => {
    walletForCalls++;
    return walletFor(...args);
  };
};
observed.change.buildPurchaseService = (real, options) => {
  const built = real(options);
  if (built?.service?.verifyDeal && Object.isExtensible(built.service)) {
    const orig = built.service.verifyDeal;
    built.service.verifyDeal = function verifyDeal(...args) {
      verifyDealCalls++;
      return orig.apply(this, args);
    };
  }
  if (built?.protocol) lastProtocol = built.protocol;
  if (built?.readers) lastReaders = built.readers;
  return built;
};

const pages = [];
const visits = [];
const terminal = createApprovalTerminal({
  openSync: () => 9,
  closeSync() {},
  writeSync(_fd, text) {
    const link = linkFromWrite(text);
    const number = pages.push(link);
    if (cfg.stopAtPage === number) {
      process.stdout.write(JSON.stringify({ stoppedAtPage: number }) + '\n');
      process.exit(43);
    }
    visits.push(Promise.resolve().then(async () => {
      await nativeFetch(link);
      const action = typeof cfg.answer === 'function' ? cfg.answer(number) : (cfg.answerMode === 'deny' ? 'deny' : 'approve');
      await postBridge('/page', { number, action });
      if (action === 'approve' || action === 'deny') {
        await nativeFetch(`${link}/${action}`, { method: 'POST', headers: { origin: new URL(link).origin } });
      }
    }).catch(() => {}));
    return Buffer.byteLength(text);
  },
});

const env = {
  DACS_BUYER_WALLET_MODE: 'keystore',
  DEMOS_NETWORK: 'testnet',
  DEMOS_WALLET_MODE: 'purchase-only',
  DEMOS_MCP_ENABLE_WRITES: '1',
  DEMOS_DAILY_CAP_DEM: cfg.dailyCapDem ?? '1000',
  DEMOS_STATE_DIR: cfg.stateDir,
  DEMOS_KEYSTORE: cfg.keystorePath,
  DEMOS_KEYSTORE_PASSPHRASE: cfg.passphrase,
  DEMOS_RPC_URL: cfg.rpcUrl,
  DACS_DIRECTORY_ORIGIN: cfg.directoryOrigin,
};

const runtimeDeps = {
  fetchImpl: (input, init) => {
    const raw = String(input?.url ?? input);
    return raw.startsWith(cfg.directoryOrigin) ? directoryFetch(input, init) : nodeFetch(input, init);
  },
  now: clock.now,
  purchaseConfig: { trustedNode, approvalOrigin: 'https://buyer.example.invalid' },
};

await hookSigsIfLoaded();
const server = await createBuyerServerFromEnv(env, { terminal, clock: clock.now, runtimeDeps });
const client = new Client({ name: 'scripted-purchase-child', version: '1' });
const [host, peer] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(host), client.connect(peer)]);

const callTool = async (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });

const results = [];
let countersignError = null;
try {
  if (cfg.mode === 'buy') {
    const r = await callTool('dacs_buy', cfg.listingRequest);
    await Promise.allSettled(visits);
    results.push({ isError: Boolean(r.isError), structuredContent: r.structuredContent });
  } else if (cfg.mode === 'resume') {
    const maxCalls = cfg.maxCalls ?? 8;
    for (let i = 0; i < maxCalls; i++) {
      const r = await callTool('dacs_buy', { purchaseId: cfg.purchaseId });
      await Promise.allSettled(visits);
      const view = r.structuredContent;
      results.push({ isError: Boolean(r.isError), structuredContent: view });
      if (r.isError || view?.delivery?.status === 'delivered') break;
      if (cfg.stopAfterFirst) break;
    }
  } else if (cfg.mode === 'status') {
    const r = await callTool('dacs_purchase_status', { purchaseId: cfg.purchaseId });
    results.push({ isError: Boolean(r.isError), structuredContent: r.structuredContent });
  } else if (cfg.mode === 'buy-loop') {
    const r = await callTool('dacs_buy', cfg.listingRequest);
    await Promise.allSettled(visits);
    results.push({ isError: Boolean(r.isError), structuredContent: r.structuredContent });
  }
  if (cfg.checkCountersign && lastProtocol && lastReaders && cfg.purchaseId) {
    try {
      await lastProtocol.countersignRequest(lastReaders.operation(cfg.purchaseId));
      countersignError = { code: null };
    } catch (err) {
      countersignError = { code: err?.code ?? err?.name ?? String(err) };
    }
  }
  assert.deepEqual(network.faults, []);
} finally {
  await client.close();
  await server.close();
  await Promise.allSettled(sigReports);
}

process.stdout.write(JSON.stringify({
  results,
  pages: pages.length,
  verifyDealCalls,
  walletForCalls,
  msgSigs,
  txSigs,
  countersignError,
}) + '\n');
