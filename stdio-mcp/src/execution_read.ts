/** Read broadcast execution evidence from the configured RPC within a byte cap and an absolute deadline. */

/** The largest node answer, in bytes, a chain read accepts: here the raw reply body, before decoding. */
export const READ_MAX_BYTES = 1_048_576;
const READ_METHOD = 'getTxByHash';

/** The request ends at the deadline or on any refusal; a body that arrives later is dropped. */
function abortedBy(signal: AbortSignal): Promise<never> {
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  aborted.catch(() => {});
  return aborted;
}

function sameUrl(answered: string, asked: string): boolean {
  try {
    return new URL(answered).href === new URL(asked).href;
  } catch {
    return false;
  }
}

function checkResponse(response: Response, rpcUrl: string): ReadableStream<Uint8Array> {
  if ((response.status >= 300 && response.status < 400) || response.type === 'opaqueredirect' || response.redirected) {
    throw new Error('execution read refused a redirect');
  }
  if (!sameUrl(response.url, rpcUrl)) throw new Error('execution read answered from another URL');
  if (response.status !== 200) throw new Error(`execution read got HTTP status ${response.status}`);
  if (Number(response.headers.get('content-length')) > READ_MAX_BYTES) throw new Error('execution read reply over the size cap');
  if (!response.body) throw new Error('execution read reply has no body');
  return response.body;
}

// Buffered reads can keep resolving before the timeout callback gets a turn.
function inTime<T>(value: T, deadlineAt: number): T {
  if (Date.now() >= deadlineAt) throw new Error('read timed out');
  return value;
}

async function readCapped(reader: ReadableStreamDefaultReader<Uint8Array>, aborted: Promise<never>, deadlineAt: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = inTime(await Promise.race([reader.read(), aborted]), deadlineAt);
    if (done) return Buffer.concat(chunks);
    total += value.byteLength;
    if (total > READ_MAX_BYTES) throw new Error('execution read reply over the size cap');
    chunks.push(value);
  }
}

function decodeReply(bytes: Uint8Array): unknown {
  let reply: unknown;
  try {
    reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('execution read reply is not JSON');
  }
  if (typeof reply !== 'object' || reply === null) throw new Error('execution read reply is not JSON');
  const result = Object.getOwnPropertyDescriptor(reply, 'result')?.value;
  if (result !== 200) throw new Error(`execution read got node result ${String(result).slice(0, 16)}`);
  const response = Object.getOwnPropertyDescriptor(reply, 'response');
  if (!response) throw new Error('execution read reply has no response');
  return response.value;
}

/**
 * Post `{method: 'nodeCall', params: [{type: 'nodeCall', message, data}]}` to `rpcUrl` and return the node's decoded
 * `response`. Only `getTxByHash` with data of exactly `{hash}` is accepted. `deadlineAt` (epoch ms) bounds the
 * request and every body chunk; the request is aborted and its reader released on every exit.
 * @throws Error naming the cause: deadline reached, timed out, redirect, another URL, HTTP status, size cap,
 * no body, not JSON, node result or no response.
 */
export async function readExecutionRpc(rpcUrl: string, message: string, data: { hash: string }, deadlineAt: number, fetchImpl: typeof fetch = globalThis.fetch): Promise<unknown> {
  if (message !== READ_METHOD) throw new Error('execution read accepts only getTxByHash');
  if (Reflect.ownKeys(data).length !== 1 || typeof data.hash !== 'string') throw new Error('execution read takes exactly one hash');
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) throw new Error('read deadline reached');
  const controller = new AbortController();
  const aborted = abortedBy(controller.signal);
  const timer = setTimeout(() => controller.abort(new Error('read timed out')), remainingMs);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await Promise.race([
      fetchImpl(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'nodeCall', params: [{ type: 'nodeCall', message, data }] }),
        redirect: 'manual',
        signal: controller.signal,
      }),
      aborted,
    ]);
    reader = checkResponse(inTime(response, deadlineAt), rpcUrl).getReader();
    const bytes = inTime(await readCapped(reader, aborted, deadlineAt), deadlineAt);
    return inTime(decodeReply(bytes), deadlineAt);
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (reader) {
      reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
