/** Record cloned arguments before forwarding each call. Throw if either wallet method is missing. */
export function recordWalletCalls(wallet) {
  if (!wallet || typeof wallet !== 'object' || typeof wallet.start !== 'function' || typeof wallet.purchase !== 'function') {
    throw TypeError('recording wallet needs start and purchase functions');
  }
  const calls = [];
  const record = method => async (...args) => {
    calls.push({method, args: structuredClone(args)});
    return wallet[method](...args);
  };
  return {calls, wallet: Object.freeze({...wallet, start: record('start'), purchase: record('purchase')})};
}
