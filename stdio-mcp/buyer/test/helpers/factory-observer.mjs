// Notes what the purchase factory hands to nine of its parts. Each call runs the real part, unless a test sets a change for it.
// Import this module, then load runtime.mjs with a dynamic import.
import {registerHooks} from 'node:module';

const PARTS = {'./approval-guard.mjs': 'createApprovalGuard', './authority-sources.mjs': 'createStdioAuthoritySources', './buyer-adapter.mjs': 'createBuyerAdapter', './page.mjs': 'createPageApproval',
  './purchase-store.mjs': 'buildPurchaseService', './step-wallet.mjs': 'createStepSessionOpener', './wallet-for.mjs': 'createWalletFor',
  './wallet-journal.mjs': 'createRecoveryReaders', './wallet-seam.mjs': 'createKeystoreWalletActions'};

const runtime = new URL('../../src/runtime.mjs', import.meta.url).href;

/** `calls` holds the arguments and the result of every call by name. `change[name](real, ...args)` may answer in place of the real part. */
export const observed = {calls: {}, change: {}};

/** Forget every call and every change. */
export function forget() { observed.calls = {}; observed.change = {}; }

/** Runs one part and keeps its arguments and its result. */
export function run(name, real, args) {
  const call = {args};
  (observed.calls[name] ??= []).push(call);
  return call.made = observed.change[name] ? observed.change[name](real, ...args) : real(...args);
}

registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (context.parentURL !== runtime || !Object.hasOwn(PARTS, specifier)) return resolved;
    return {...resolved, url: `${resolved.url}?part=${PARTS[specifier]}`};
  },
  load(url, context, next) {
    const [source, name] = url.split('?part=');
    if (!name) return next(url, context);
    return {format: 'module', shortCircuit: true, source: `
      import * as real from '${source}';
      import {run} from '${import.meta.url}';
      export * from '${source}';
      export const ${name} = (...args) => run('${name}', real.${name}, args);`};
  },
});
