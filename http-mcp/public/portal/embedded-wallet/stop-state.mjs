import { boundedJson } from './bounded-http.mjs';

/** Same-origin wallet stop endpoint. */
export const STOP_STATE_PATH = '/portal/api/stop-state';
/** One deadline covers headers and body. */
export const STOP_STATE_DEADLINE_MS = 10_000;
/** Maximum reply size before decoding. */
export const STOP_STATE_MAX_BYTES = 256;
/** Returns a reader that resolves stopped on every failure, including a stalled stream. */
export function createStopStateReader({ fetchImpl = fetch, clock = () => Date.now(), setTimer = setTimeout,
  clearTimer = clearTimeout, url = STOP_STATE_PATH } = {}) {
  let latest;
  const read = async () => {
    const observation = latest = { at: clock(), stopped: true };
    try {
      const { json } = await boundedJson(url, {
        fetchImpl, maxBytes: STOP_STATE_MAX_BYTES, deadlineMs: STOP_STATE_DEADLINE_MS,
        clock: { now: clock, setTimer(callback, ms) {
          const timer = setTimer(callback, ms);
          return () => clearTimer(timer);
        } },
        // JSON parsing alone would silently discard a duplicate stop flag.
        acceptText: text => /^\s*\{\s*"stopped"\s*:\s*false\s*\}\s*$/.test(text),
        accept: (answer, { status }) => status === 200 && answer?.stopped === false,
      });
      observation.stopped = json.stopped;
      return observation.stopped;
    } catch { return true; }
  };
  read.current = () => {
    const age = clock() - latest?.at;
    return latest?.stopped === false && age >= 0 && age <= STOP_STATE_DEADLINE_MS;
  };
  return read;
}
