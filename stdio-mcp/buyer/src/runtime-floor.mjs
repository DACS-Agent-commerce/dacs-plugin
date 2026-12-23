/** The Node versions purchases run on. This module imports nothing, so it loads on every version it refuses. */
export const PURCHASE_NODE_RANGE = '^22.13.0 || >=23.4.0';

/** Whether purchases run on this release version, with or without its leading `v`. Any other text is not supported. */
export function purchaseRuntimeSupported(version = process.version) {
  const [major, minor] = /^v?(\d+)\.(\d+)\.\d+$/.exec(version)?.slice(1).map(Number) ?? [];
  return (major === 22 && minor >= 13) || (major === 23 && minor >= 4) || major > 23;
}

/** Throw `runtime_unsupported`, naming the version, unless purchases run on it. Call it before opening any purchase resource. */
export function requirePurchaseRuntime(version = process.versions.node) {
  if (purchaseRuntimeSupported(version)) return;
  throw Object.assign(Error(`runtime_unsupported: purchases need Node ${PURCHASE_NODE_RANGE}, this is ${version}`), {code: 'runtime_unsupported'});
}
