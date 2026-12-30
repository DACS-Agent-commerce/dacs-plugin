import { registerHooks } from 'node:module';
import { writeFileSync } from 'node:fs';
const traceFile = process.env.TRACE_FILE;
const realRuntimeUrl = new URL('../../../src/runtime.mjs', import.meta.url).href;
const realColdUrl = new URL('../../../src/cold-status.mjs', import.meta.url).href;
const rtWrap = new URL('./settings-runtime.mjs', import.meta.url).href;
const coldWrap = new URL('./settings-status.mjs', import.meta.url).href;
const trace = { runtimeCalls: [], statusCalls: [], factoryCalls: [], sameConfig: null, writesEnabled: null, passphraseInSnapshot: false, passphraseFileInSnapshot: false, passphraseInConfig: null };
const flush = () => writeFileSync(traceFile, JSON.stringify(trace));
process.on('exit', flush);
globalThis.__RESOLVE_TRACE__ = trace;
globalThis.__RESOLVE_REFS__ = {};
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    // The settings loader builds the config through runtime.mjs, so its import is noted too.
    if (['/resolve-purchase.mjs', '/purchase-settings.mjs'].some(name => context.parentURL?.endsWith(name))) {
      if (resolved.url === realRuntimeUrl) return { url: rtWrap, shortCircuit: true };
      if (resolved.url === realColdUrl) return { url: coldWrap, shortCircuit: true };
    }
    return resolved;
  },
});
