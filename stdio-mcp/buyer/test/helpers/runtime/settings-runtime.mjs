import * as real from '../../../src/runtime.mjs';
const t = globalThis.__RESOLVE_TRACE__, refs = globalThis.__RESOLVE_REFS__;
export * from '../../../src/runtime.mjs';
export async function createPurchaseRuntime(e, opts) {
  const keys = Object.keys(e).sort();
  t.runtimeCalls.push(keys);
  if ('DEMOS_KEYSTORE_PASSPHRASE' in e) t.passphraseInSnapshot = true;
  if ('DEMOS_KEYSTORE_PASSPHRASE_FILE' in e) t.passphraseFileInSnapshot = true;
  const res = await real.createPurchaseRuntime(e, opts);
  refs.lastConfig = res.purchaseConfig;
  t.passphraseInConfig = res.purchaseConfig.keystorePassphrase ?? null;
  return res;
}
export function createPurchaseFactory(cfg, seams) {
  t.factoryCalls.push({ sameAsRuntime: cfg === refs.lastConfig, writesEnabled: cfg.writesEnabled, hasStepFeeCeilings: typeof seams?.stepFeeCeilings === 'function',
    recordsOnly: seams?.recordsOnly, hasClientSeams: seams?.disconnect?.signal instanceof AbortSignal && typeof seams?.stopWithClient === 'function' });
  t.writesEnabled = cfg.writesEnabled;
  if (refs.statusConfig) t.sameConfig = cfg === refs.statusConfig && cfg === refs.lastConfig;
  return real.createPurchaseFactory(cfg, seams);
}
