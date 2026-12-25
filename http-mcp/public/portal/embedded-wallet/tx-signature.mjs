// An absent signatureDomain is inactive only with a boolean forks.osDenomination.activated.
// Remembered activation can only cause refusal.
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const plain = (v) => object(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
export function txSignatureText(answer, hash, activatedChains = new Set()) {
  if (!object(answer) || !Object.hasOwn(answer, 'forks')) return null;
  const { forks } = answer;
  if (!plain(forks) || !Object.hasOwn(forks, 'osDenomination')) return null;
  const { osDenomination } = forks;
  if (!plain(osDenomination) || !Object.hasOwn(osDenomination, 'activated') || typeof osDenomination.activated !== 'boolean') return null;
  const fork = forks.signatureDomain, chainId = answer.chainId;
  if (Object.hasOwn(forks, 'signatureDomain') && (!object(fork) || typeof fork.activated !== 'boolean')) return null;
  // A full list remembers no further chain, so an unseen one gets neither form.
  if (!activatedChains.has(chainId) && activatedChains.size >= 16) return null;
  if (fork?.activated !== true) return activatedChains.has(chainId) ? null : hash;
  if (!Number.isSafeInteger(chainId) || chainId < 0) return null;
  activatedChains.add(chainId);
  return `demos-tx:v1:${chainId}:${hash}`;
}
