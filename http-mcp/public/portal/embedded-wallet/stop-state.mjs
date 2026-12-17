/** Same-origin wallet stop endpoint. */
export const STOP_STATE_PATH = '/portal/api/stop-state';
/** One deadline covers headers and body. */
export const STOP_STATE_DEADLINE_MS = 10_000;
/** Maximum reply size before decoding. */
export const STOP_STATE_MAX_BYTES = 256;
/** Returns a reader that resolves stopped on every failure, including a stalled stream. */
export function createStopStateReader({ fetchImpl = fetch, clock = () => Date.now(), setTimer = setTimeout,
  clearTimer = clearTimeout, url = STOP_STATE_PATH } = {}) {
  return async () => {
    const controller = new AbortController(), buffer = new Uint8Array(STOP_STATE_MAX_BYTES);
    let reader, timer, size = 0;
    async function read() {
      const start = clock();
      const reply = await fetchImpl(url, { method: 'POST', credentials: 'same-origin', redirect: 'error', signal: controller.signal });
      if (reply.status !== 200 || controller.signal.aborted) return true;
      reader = reply.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (clock() - start >= STOP_STATE_DEADLINE_MS || controller.signal.aborted) return true;
        if (done) break;
        buffer.set(value, size);
        size += value.length;
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
      return JSON.parse(text)?.stopped !== false || !/^\s*\{\s*"stopped"\s*:\s*false\s*\}\s*$/.test(text);
    }
    try {
      const timeout = new Promise((resolve) => { timer = setTimer(() => resolve(true), STOP_STATE_DEADLINE_MS); });
      return await Promise.race([timeout, read()]);
    } catch { return true; }
    finally { clearTimer(timer); controller.abort(); reader?.cancel().catch(() => {}); }
  };
}
