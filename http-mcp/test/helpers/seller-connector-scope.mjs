// Scoped test hook for the installed client's internal seller HTTPS connector.
// Resolves the installed client entry without loading it, imports the real
// connector module first, and redirects only imports of that connector from
// inside the installed client package: protocol-purchases.mjs gets the real
// factory with once-bound test dependencies, and any other client parent gets
// a counted throwing factory. Preserves the real SellerHttpsConnectorError.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

let activeState = null;

/** The real SellerHttpsConnectorError from the installed client, populated on install. */
export let SellerHttpsConnectorError;

/** Connector factory used when protocol-purchases.mjs imports the connector. */
export function protocolConnector() {
  if (!activeState) throw new Error('seller connector scope is not installed');
  activeState.counts.protocol += 1;
  if (activeState.closed) throw new Error('seller connector scope is closed');
  if (!activeState.bound) throw new Error('seller connector scope was used before bind()');
  return activeState.realCreate(activeState.bound);
}

/** Connector factory used when endpoint-proof.mjs imports the connector. */
export function discoveryConnector() {
  if (!activeState) throw new Error('seller connector scope is not installed');
  if (!activeState.allowDiscovery) {
    activeState.counts.other += 1;
    throw new Error('unexpected seller HTTPS connector construction outside protocol-purchases');
  }
  activeState.counts.discovery += 1;
  if (activeState.closed) throw new Error('seller connector scope is closed');
  if (!activeState.bound) throw new Error('seller connector scope was used before bind()');
  return activeState.realCreate(activeState.bound);
}

/** Connector factory used when any other installed client module imports the connector. */
export function otherConnector() {
  if (activeState) activeState.counts.other += 1;
  throw new Error('unexpected seller HTTPS connector construction outside protocol-purchases');
}

let scopeId = 0;

/**
 * Installs synchronous module resolution hooks for the installed client's
 * internal seller HTTPS connector. Must be awaited before importing the app,
 * test world or client root.
 */
export async function installSellerConnectorHooks() {
  if (activeState && !activeState.closed) {
    throw new Error('a seller connector scope is already active in this process');
  }
  const entryUrl = import.meta.resolve('@kynesyslabs/dacs-client');
  const packageRoot = new URL('../', entryUrl).href;
  const protocolPurchasesUrl = new URL('./dacs/protocol-purchases.mjs', entryUrl).href;
  const endpointProofUrl = new URL('./dacs/endpoint-proof.mjs', entryUrl).href;
  const connectorUrl = new URL('./dacs/seller-https-connector.mjs', entryUrl).href;
  assert.ok(protocolPurchasesUrl.startsWith(packageRoot), 'protocol-purchases.mjs stays in the installed client package');
  assert.ok(endpointProofUrl.startsWith(packageRoot), 'endpoint-proof.mjs stays in the installed client package');
  assert.ok(connectorUrl.startsWith(packageRoot), 'seller-https-connector.mjs stays in the installed client package');

  const realConnector = await import(connectorUrl);
  assert.equal(typeof realConnector.createSellerHttpsConnector, 'function', 'installed connector exports createSellerHttpsConnector');
  assert.equal(typeof realConnector.SellerHttpsConnectorError, 'function', 'installed connector exports SellerHttpsConnectorError');
  SellerHttpsConnectorError = realConnector.SellerHttpsConnectorError;

  const id = ++scopeId;
  const protocolProxyUrl = new URL(`./seller-connector-scope.mjs?role=protocol&id=${id}`, import.meta.url).href;
  const discoveryProxyUrl = new URL(`./seller-connector-scope.mjs?role=discovery&id=${id}`, import.meta.url).href;
  const otherProxyUrl = new URL(`./seller-connector-scope.mjs?role=other&id=${id}`, import.meta.url).href;
  const state = {
    realCreate: realConnector.createSellerHttpsConnector,
    bound: null,
    allowDiscovery: false,
    closed: false,
    counts: { protocol: 0, other: 0, discovery: 0 },
  };
  activeState = state;

  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (resolved.url !== connectorUrl || !context.parentURL?.startsWith(packageRoot)) return resolved;
      if (context.parentURL === protocolPurchasesUrl) return { url: protocolProxyUrl, shortCircuit: true };
      if (context.parentURL === endpointProofUrl) return { url: discoveryProxyUrl, shortCircuit: true };
      return { url: otherProxyUrl, shortCircuit: true };
    },
    load(url, context, nextLoad) {
      if (url === protocolProxyUrl) {
        return {
          format: 'module',
          shortCircuit: true,
          source: "import { protocolConnector, SellerHttpsConnectorError } from './seller-connector-scope.mjs';\nexport { protocolConnector as createSellerHttpsConnector, SellerHttpsConnectorError };\n",
        };
      }
      if (url === discoveryProxyUrl) {
        return {
          format: 'module',
          shortCircuit: true,
          source: "import { discoveryConnector, SellerHttpsConnectorError } from './seller-connector-scope.mjs';\nexport { discoveryConnector as createSellerHttpsConnector, SellerHttpsConnectorError };\n",
        };
      }
      if (url === otherProxyUrl) {
        return {
          format: 'module',
          shortCircuit: true,
          source: "import { otherConnector, SellerHttpsConnectorError } from './seller-connector-scope.mjs';\nexport { otherConnector as createSellerHttpsConnector, SellerHttpsConnectorError };\n",
        };
      }
      return nextLoad(url, context);
    },
  });

  function bind({ resolveHost, request } = {}) {
    if (state.closed) throw new Error('cannot bind a closed seller connector scope');
    if (state.bound) throw new Error('seller connector scope is already bound');
    if (typeof resolveHost !== 'function' || typeof request !== 'function') {
      throw new TypeError('bind requires resolveHost and request functions');
    }
    state.bound = Object.freeze({ resolveHost, request });
  }

  function enableDiscovery() {
    if (state.closed) throw new Error('cannot enable discovery on a closed seller connector scope');
    state.allowDiscovery = true;
  }

  function calls() {
    return Object.freeze({ protocol: state.counts.protocol, other: state.counts.other });
  }

  function close() {
    if (state.closed) return;
    state.closed = true;
    state.bound = null;
    state.allowDiscovery = false;
    hooks.deregister();
    if (activeState === state) activeState = null;
  }

  return Object.freeze({ bind, enableDiscovery, calls, close });
}
