// Answers that never come to their end, for tests of the limits of a read. It uses nothing that Node 20.19 does not have.

const CHUNK = 262_144;
/** The text that such an answer consists of. It may show up in no result. */
export const MARKER = 'TEXT-OF-THE-SCRIPTED-READ';
/** The most bytes that an `oversized` answer sends when nobody cancels it. */
export const MOST = 256 * CHUNK;

/**
 * An answer that sends its first bytes and then nothing (`stalled`), or one that goes on sending until somebody cancels it (`oversized`).
 * `seen` gets `sent`, the bytes that left, and `cancelled`. As with a real request, the end of `signal` ends the answer too.
 */
export function badAnswer(kind, seen, signal) {
  const chunk = Buffer.from(MARKER.repeat(Math.ceil(CHUNK / MARKER.length))).subarray(0, CHUNK);
  return new Response(new ReadableStream({
    start(controller) { signal.addEventListener('abort', () => { if (!seen.cancelled) { seen.cancelled = true; controller.error(signal.reason); } }, { once: true }); },
    pull(controller) {
      if (seen.sent && (kind === 'stalled' || seen.sent >= MOST)) return new Promise(() => {});
      const bytes = kind === 'stalled' ? chunk.subarray(0, MARKER.length) : chunk;
      seen.sent += bytes.length;
      controller.enqueue(new Uint8Array(bytes));
      return undefined;
    },
    cancel() { seen.cancelled = true; },
  }), { headers: { 'content-type': 'application/json' } });
}

/** Lets each time limit of exactly `ms` run at one hundredth until the returned function is called. Every other limit keeps its length. */
export function shortenLimit(ms) {
  const { setTimeout: later } = globalThis, { timeout } = AbortSignal, lengthOf = asked => asked === ms ? ms / 100 : asked;
  globalThis.setTimeout = (run, asked, ...rest) => later(run, lengthOf(asked), ...rest);
  AbortSignal.timeout = asked => Reflect.apply(timeout, AbortSignal, [lengthOf(asked)]);
  return () => { globalThis.setTimeout = later; AbortSignal.timeout = timeout; };
}
