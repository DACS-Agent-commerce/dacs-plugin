import * as real from '../../../src/runtime.mjs';
const t = globalThis.__RESOLVE_TRACE__, refs = globalThis.__RESOLVE_REFS__;
export * from '../../../src/runtime.mjs';
export function purchaseConfigOf(settings) {
  t.runtimeCalls.push(Object.keys(settings).sort());
  if (settings.keystorePassphrase !== undefined) t.passphraseInSnapshot = true;
  if (settings.keystorePassphraseFile !== undefined) t.passphraseFileInSnapshot = true;
  const config = real.purchaseConfigOf(settings);
  refs.lastConfig = config;
  t.passphraseInConfig = config.keystorePassphrase ?? config.keystorePassphraseFile ?? null;
  return config;
}
export function createPurchaseFactory(cfg, seams) {
  t.factoryCalls.push({ sameAsRuntime: cfg === refs.lastConfig, writesEnabled: cfg.writesEnabled, hasStepFeeCeilings: typeof seams?.stepFeeCeilings === 'function',
    recordsOnly: seams?.recordsOnly, hasClientSeams: seams?.disconnect?.signal instanceof AbortSignal && typeof seams?.stopWithClient === 'function' });
  t.writesEnabled = cfg.writesEnabled;
  if (refs.statusConfig) t.sameConfig = cfg === refs.statusConfig && cfg === refs.lastConfig;
  return real.createPurchaseFactory(cfg, seams);
}
