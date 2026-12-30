import { boundedJson } from './bounded-http.mjs';

/** Same-origin wallet stop endpoint. */
export const STOP_STATE_PATH = '/portal/api/stop-state';
/** One deadline covers headers and body. */
export const STOP_STATE_DEADLINE_MS = 10_000;
/** Maximum reply size before decoding. */
export const STOP_STATE_MAX_BYTES = 256;
/**
 * Returns a reader that resolves stopped on every failure, including a stalled stream. `clock` must never run backwards:
 * a small correction of this device's time between the answer and the signature must not end a purchase.
 */
export function createStopStateReader({ fetchImpl = fetch, clock = () => performance.now(), setTimer = setTimeout,
  clearTimer = clearTimeout, url = STOP_STATE_PATH } = {}) {
  let latest;
  const read = async () => {
    const observation = latest = { at: clock(), wallAt: Date.now(), stopped: true };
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
    // `clock` can stand still while the device sleeps, so the device's own time may not have moved on further either.
    return latest?.stopped === false && age >= 0 && age <= STOP_STATE_DEADLINE_MS && Date.now() - latest.wallAt <= STOP_STATE_DEADLINE_MS;
  };
  return read;
}
