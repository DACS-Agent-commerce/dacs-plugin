// A test-only module hook that counts the plugin's calls into the client. It redirects the bare specifiers
// `@kynesyslabs/dacs-client/rpc-endpoint` and `@kynesyslabs/dacs-client/node-wallet` to wrappers that re-export the real
// modules and record each assertNodeRpcEndpoint call and each node connection createNodeTransportOwner builds. Two
// optional settings: `rootCeiling` makes the client root export that PAID_WRITE_FEE_CEILING_OS instead of its own, and
// `handoffLog` (an absolute file path) watches the recorder namespace the server bin imports and appends one JSON line
// per createApp call the bin makes: `{ watched, sameNamespace, factoryIsFunction }`. No shipped file is changed.
import { registerHooks } from 'node:module';

const CALLS = Symbol.for('count-client-calls');
const RPC_ENDPOINT = '@kynesyslabs/dacs-client/rpc-endpoint';
const NODE_WALLET = '@kynesyslabs/dacs-client/node-wallet';
const CLIENT_ROOT = '@kynesyslabs/dacs-client';
const RECORDER = '@kynesyslabs/dacs-client/purchase/evidence-recorder';
const RECORDER_SELF = 'count-client-calls:recorder-self';
const BIN_FILE = '/bin/dacs-chatgpt-plugin.mjs';
const APP_IMPORT = '../src/app.mjs';

/** The calls counted so far in this process: `endpointChecks` (each argument object) and `owners` (`{ options, owner }`). */
export const clientCalls = (globalThis[CALLS] ??= { endpointChecks: [], owners: [] });

const dataModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
const calls = `globalThis[Symbol.for('count-client-calls')]`;

const wrappers = {
  [RPC_ENDPOINT]: (real) => dataModule(`export * from ${JSON.stringify(real)};
import * as real from ${JSON.stringify(real)};
export function assertNodeRpcEndpoint(options) { ${calls}.endpointChecks.push(options); return real.assertNodeRpcEndpoint(options); }`),
  [NODE_WALLET]: (real) => dataModule(`export * from ${JSON.stringify(real)};
import * as real from ${JSON.stringify(real)};
export function createNodeTransportOwner(options) { const owner = real.createNodeTransportOwner(options); ${calls}.owners.push({ options, owner }); return owner; }`),
};

function rootWrapper(real, ceiling) {
  return dataModule(`export * from ${JSON.stringify(real)};
export const PAID_WRITE_FEE_CEILING_OS = ${JSON.stringify(ceiling)};`);
}

function recorderWrapper(real) {
  return dataModule(`export * from ${JSON.stringify(real)};
import * as self from ${JSON.stringify(RECORDER_SELF)};
globalThis[Symbol.for('recorder-handoff-watch')] = self;`);
}

function appWrapper(real, log) {
  return dataModule(`export * from ${JSON.stringify(real)};
import * as real from ${JSON.stringify(real)};
import { appendFileSync } from 'node:fs';
export async function createApp(options) {
  const stored = globalThis[Symbol.for('recorder-handoff-watch')];
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ watched: stored !== undefined,
    sameNamespace: options.recorderNamespace !== undefined && options.recorderNamespace === stored,
    factoryIsFunction: typeof options.recorderNamespace?.createPurchaseEvidenceRecorder === 'function' }) + '\\n');
  return real.createApp(options);
}`);
}

/**
 * Registers the hook in this thread. Modules imported afterwards see the wrappers; modules already loaded do not.
 * `rootCeiling` (a value, or undefined for none) and `handoffLog` (an absolute path, or undefined) are the settings.
 */
export function countClientCalls({ rootCeiling, handoffLog } = {}) {
  let recorderUrl = null;
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === RECORDER_SELF) return { url: recorderUrl, shortCircuit: true };
      if (Object.hasOwn(wrappers, specifier)) return { url: wrappers[specifier](next(specifier, context).url), shortCircuit: true };
      if (specifier === CLIENT_ROOT && rootCeiling !== undefined) return { url: rootWrapper(next(specifier, context).url, rootCeiling), shortCircuit: true };
      if (handoffLog !== undefined && specifier === RECORDER) {
        recorderUrl ??= recorderWrapper(next(specifier, context).url);
        return { url: recorderUrl, shortCircuit: true };
      }
      if (handoffLog !== undefined && specifier === APP_IMPORT && context.parentURL?.endsWith(BIN_FILE)) {
        return { url: appWrapper(next(specifier, context).url, handoffLog), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  return clientCalls;
}

/** The `node` arguments that register this hook with `settings` in a child before its entry module loads. */
export function registrationArgs(settings = {}) {
  return ['--import', dataModule(`import { countClientCalls } from ${JSON.stringify(import.meta.url)}; countClientCalls(${JSON.stringify(settings)});`)];
}
