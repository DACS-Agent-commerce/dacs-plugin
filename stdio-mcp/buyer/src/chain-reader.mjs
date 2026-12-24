import { randomUUID } from 'node:crypto';
async function readReply(fetchImpl, rpcUrl, request, maxBytes) {
  const { signal } = request, chunks = [], tooLarge = Error('chain_rpc_too_large');
  let reader, size = 0, failure = 'chain_rpc_status';
  const cancel = () => reader?.cancel().catch(() => {});
  try {
    const response = await fetchImpl(rpcUrl, request);
    reader = response.body?.getReader();
    if (signal.aborted) return cancel();
    if (response.redirected || !(response.status >= 200 && response.status < 300)) throw Error(failure);
    signal.addEventListener('abort', cancel, { once: true });
    failure = 'chain_rpc_malformed';
    if (Number(response.headers.get('content-length')) > maxBytes) throw tooLarge;
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if ((size += value.byteLength) > maxBytes) throw tooLarge;
      chunks.push(value);
    }
    const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (Number.isFinite(reply?.result)) return reply;
  } catch (error) { if (!signal.aborted) cancel(); if (error === tooLarge) throw error; }
  finally { signal.removeEventListener('abort', cancel); }
  throw Error(failure);
}
/** Returns read-only testnet calls. Invalid configuration throws and failed reads reject with a named error. */
export function createChainReader({ admission, rpcUrl, fetchImpl, timeoutMs = 10_000, maxBytes = 1_048_576 } = {}) {
  const url = typeof rpcUrl === 'string' && URL.canParse(rpcUrl) && new URL(rpcUrl);
  if (!url || url.href !== rpcUrl || url.protocol !== 'https:' || url.username || url.password || /[?#]/.test(rpcUrl)) throw Error('chain_rpc_url_invalid');
  if (typeof fetchImpl !== 'function' || typeof admission?.admit !== 'function') throw Error('chain_reader_config_invalid');
  // An admission proves the chain of its own node only.
  if (admission.expected?.endpoint !== rpcUrl) throw Error('chain_admission_node_mismatch');
  async function post(message, data) {
    if (await admission.admit() !== true) throw Error('testnet_admission_refused');
    const body = JSON.stringify({ method: 'nodeCall', params: [{ message, data, muid: 'chain-' + randomUUID() }] });
    const controller = new AbortController();
    let endWait;
    const deadline = new Promise((_, reject) => { endWait = reject; });
    const timer = setTimeout(() => { controller.abort(); endWait(Error('chain_rpc_timeout')); }, timeoutMs);
    const request = { method: 'POST', body, signal: controller.signal, redirect: 'error', cache: 'no-store', headers: { 'content-type': 'application/json' } };
    try { return await Promise.race([deadline, readReply(fetchImpl, rpcUrl, request, maxBytes)]); }
    finally { clearTimeout(timer); }
  }
  return Object.freeze({
    async storageRead(locator) {
      if (typeof locator !== 'string' || !locator.length || locator.length > 256) throw Error('storage_locator_invalid');
      const { result, response } = await post('getStorageProgram', { storageAddress: locator });
      if (result !== 200) throw Error(result === 403 ? 'storage_read_denied' : 'storage_read_failed');
      if (response == null) return null;
      return Object.freeze({ storageAddress: response.storageAddress ?? locator, data: response.data ?? null });
    },
    async addressInfo(address) {
      if (typeof address !== 'string' || !/^0x[\da-fA-F]{64}$/.test(address)) throw Error('address_invalid');
      const { result, response } = await post('getAddressNonce', { address });
      if (result !== 200) throw Error('address_info_failed');
      const nonce = response != null && Object.hasOwn(response, 'nonce') ? response.nonce : response;
      if (!Number.isSafeInteger(nonce) || nonce < 0) throw Error('address_info_malformed');
      return Object.freeze({ address, nonce });
    },
  });
}
