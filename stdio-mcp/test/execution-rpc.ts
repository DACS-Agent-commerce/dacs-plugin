/**
 * A `globalThis.fetch` double for the broadcast execution read (a getTxByHash nodeCall to the configured RPC).
 * A request counts as in flight from its call until its signal aborts (the reader aborts its own signal on every
 * exit, so a request that is never aborted was never cleaned up). Each abort records the mocked time and the
 * in-flight count. Like a real fetch, a request whose signal aborts rejects with the abort reason.
 */
import type { TestContext } from 'node:test';

export const RPC_URL = 'http://127.0.0.1:1';

export interface ExecutionRpcDouble {
  calls: number;
  inFlight: number;
  maxInFlight: number;
  aborts: Array<{ atMs: number; inFlight: number }>;
  requests: Array<{ url: string; init: RequestInit }>;
}

/** Drive mocked timers (setTimeout and Date) in 1 s ticks until `p` settles; returns the mocked time that passed. */
export async function settle<T>(t: TestContext, p: Promise<T>): Promise<{ value: T; elapsedMs: number }> {
  let done = false;
  p.then(() => (done = true), () => (done = true));
  const start = Date.now();
  for (let i = 0; i < 200 && !done; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(1_000);
  }
  await new Promise((r) => setImmediate(r));
  if (!done) throw new Error(`still pending after ${Date.now() - start} ms of mocked time: nothing bounded it`);
  return { value: await p, elapsedMs: Date.now() - start };
}

/** Replace `globalThis.fetch` for this test; `reply` answers the n-th request (0-based). */
export function mockExecutionRpc(t: TestContext, reply: (signal: AbortSignal, n: number) => Promise<Response>): ExecutionRpcDouble {
  const rpc: ExecutionRpcDouble = { calls: 0, inFlight: 0, maxInFlight: 0, aborts: [], requests: [] };
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    const signal = init.signal;
    if (!signal) throw new Error('the execution read must pass an abort signal');
    rpc.requests.push({ url, init });
    const n = rpc.calls++;
    rpc.inFlight++;
    rpc.maxInFlight = Math.max(rpc.maxInFlight, rpc.inFlight);
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => {
        rpc.aborts.push({ atMs: Date.now(), inFlight: rpc.inFlight });
        rpc.inFlight--;
        reject(signal.reason);
      }, { once: true });
    });
    aborted.catch(() => {});
    return Promise.race([reply(signal, n), aborted]);
  });
  return rpc;
}

/** A 200 HTTP answer from `url` with this body (text or a stream) and headers. */
export function httpReply(body: BodyInit | null, init: { status?: number; headers?: Record<string, string>; url?: string; redirected?: boolean } = {}): Response {
  const res = new Response(body, { status: init.status ?? 200, headers: init.headers });
  Object.defineProperty(res, 'url', { value: init.url ?? RPC_URL });
  if (init.redirected) Object.defineProperty(res, 'redirected', { value: true });
  return res;
}

/** The node's nodeCall envelope `{result: 200, response}` as JSON text. */
export const rpcBody = (response: unknown) => JSON.stringify({ result: 200, response });

/** A request that never answers; the double ends it when its signal aborts. */
export const stalled = () => new Promise<Response>(() => {});

/** A body stream whose first chunk arrives `delayMs` after the request starts and that errors when `signal` aborts. */
export function delayedBody(text: string, delayMs: number, signal: AbortSignal): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const timer = setTimeout(() => {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      }, delayMs);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        controller.error(signal.reason);
      }, { once: true });
    },
  });
}

/** A body stream that never sends a byte and errors when `signal` aborts. */
export function stalledBody(signal: AbortSignal): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
}

/** `text` streamed in chunks of `chunkBytes`; `pulls.count` counts the reads the consumer made. */
export function chunkedBody(text: string, chunkBytes = 65_536, pulls = { count: 0 }): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls.count++;
      if (at >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + chunkBytes));
      at += chunkBytes;
    },
  }, { highWaterMark: 0 });
}
