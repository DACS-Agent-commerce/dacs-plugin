// One HTTP attempt covers headers and body in ten seconds. Callers supply a byte
// cap and validate decoded replies. Only a bounded numeric Retry-After survives.
import { SYSTEM_CLOCK } from './wallet-fence.mjs';

/** Default time budget for one request and its response body. */
export const BOUNDED_DEADLINE_MS = 10_000;
/** Maximum elapsed time for a read including retries. */
export const READ_RETRY_AGGREGATE_MS = 30_000;
const BACKOFF_CAP_MS = 8_000;
const INITIAL_BACKOFF_MS = 250;
const transient = status => [502, 503, 504].includes(status);

/** Carries the failure code and whether fetch started, plus any received status and retry delay. */
export class BoundedHttpError extends Error {
  constructor(code, { invoked = false, status, retryAfterMs, cause } = {}) {
    super(code, { cause });
    this.name = 'BoundedHttpError';
    Object.assign(this, { code, invoked, status });
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
  }
}

function responseInfo(response, clock) {
  const { status } = response;
  const value = transient(status) && response.headers.get('Retry-After')?.trim();
  if (!value) return { status };
  let delay;
  if (/^\d+$/.test(value)) delay = Number(value) * 1000;
  else if (/^[A-Za-z]{3}, /.test(value)) delay = Date.parse(value) - (clock.epochNow?.() ?? Date.now());
  if (!(delay >= 0)) return { status };
  return { status, retryAfterMs: Math.min(delay, BACKOFF_CAP_MS) };
}

/** Fetches once and returns {status, json}. Rejects invalid limits or a BoundedHttpError on request or validation failure. */
export async function boundedJson(url, { method = 'POST', headers, body, maxBytes, deadlineMs = BOUNDED_DEADLINE_MS,
  accept, credentials = 'same-origin', fetchImpl = fetch, clock = SYSTEM_CLOCK, signal, cache, acceptText }) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    throw new TypeError('a positive byte limit and deadline are required');
  }
  const controller = new AbortController(), end = clock.now() + deadlineMs;
  let reader, invoked = false, info, failure;
  const error = (code, cause) => new BoundedHttpError(code, { ...info, invoked, cause });
  const interrupted = Promise.withResolvers();
  function stop(reason) {
    if (failure) return;
    failure = reason;
    controller.abort(reason);
    reader?.cancel().catch(() => {});
    interrupted.reject(reason);
  }
  const timeout = () => stop(error('bounded_timeout'));
  const cancel = clock.setTimer(timeout, deadlineMs);
  const abort = () => stop(error('bounded_network', signal.reason));
  function checkTime() {
    if (clock.now() >= end) timeout();
    if (failure) throw failure;
  }
  async function attempt() {
    checkTime();
    invoked = true;
    const response = await fetchImpl(url, { method, headers, body, credentials, cache, redirect: 'error', signal: controller.signal });
    checkTime();
    info = Object.freeze(responseInfo(response, clock));
    reader = response.body.getReader();
    const buffer = new Uint8Array(maxBytes);
    let used = 0;
    for (;;) {
      const { done, value } = await reader.read();
      checkTime();
      if (done) break;
      if (value.byteLength > maxBytes - used) {
        stop(error('bounded_too_large'));
        throw failure;
      }
      buffer.set(value, used);
      used += value.byteLength;
    }
    let text, json;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used));
      json = JSON.parse(text);
    } catch (cause) { throw error('bounded_malformed', cause); }
    let accepted;
    try { accepted = (!acceptText || acceptText(text)) && accept(json, info); }
    catch (cause) { throw error('bounded_shape', cause); }
    if (accepted !== true) throw error('bounded_shape');
    checkTime();
    return { status: info.status, json };
  }
  try {
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort);
    return await Promise.race([attempt(), interrupted.promise]);
  } catch (cause) {
    throw cause instanceof BoundedHttpError ? cause : error('bounded_network', cause);
  } finally {
    cancel();
    signal?.removeEventListener('abort', abort);
  }
}

/** Returns the promised result or rejects with bounded_timeout when the budget expires. */
export async function withDeadline(promise, deadlineMs, clock = SYSTEM_CLOCK) {
  const end = clock.now() + deadlineMs;
  const deadline = Promise.withResolvers();
  const cancel = clock.setTimer(() => deadline.reject(new BoundedHttpError('bounded_timeout')), deadlineMs);
  try {
    const result = await Promise.race([promise, deadline.promise]);
    if (clock.now() >= end) throw new BoundedHttpError('bounded_timeout');
    return result;
  } finally { cancel(); }
}

/** Retries transient read failures. Rejects the final failure or bounded_timeout at the aggregate deadline. */
export async function boundedRetry(attempt, { retries = 4, backoffCapMs = BACKOFF_CAP_MS,
  aggregateMs = READ_RETRY_AGGREGATE_MS, clock = SYSTEM_CLOCK } = {}) {
  const end = clock.now() + aggregateMs;
  for (let n = 0; clock.now() < end; n++) {
    try {
      return await withDeadline(attempt(), end - clock.now(), clock);
    } catch (error) {
      if (n >= retries || !(error instanceof BoundedHttpError) || !(error.code === 'bounded_network'
        || (error.code === 'bounded_status' && transient(error.status)))) throw error;
      const remaining = end - clock.now();
      if (remaining <= 0) break;
      const delay = Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0
        ? error.retryAfterMs : INITIAL_BACKOFF_MS * 2 ** n;
      const wait = Math.min(delay, backoffCapMs, remaining);
      await new Promise(resolve => { clock.setTimer(resolve, wait); });
    }
  }
  throw new BoundedHttpError('bounded_timeout');
}
