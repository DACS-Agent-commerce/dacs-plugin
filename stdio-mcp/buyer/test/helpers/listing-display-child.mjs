// Shows one Listing through the tools of the real server in a process of its own, and writes what happened to stdout as JSON. The only argument
// is `{dir, isHeld, faults}`: the folder with the keystore, whether the installed client holds purchases, and the reads that go wrong, one server each.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';

if (process.env.NODE_ENV !== 'test') throw new Error('test process required');
const { dir, isHeld, faults } = JSON.parse(process.argv[2]);

const admission = new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href, server = new URL('../../src/server.mjs', import.meta.url).href;
const held = new URL('../fixtures/client-held.mjs', import.meta.url).href, noted = new URL('../fixtures/noted-discovery.mjs', import.meta.url).href;
registerHooks({ resolve(specifier, context, next) {
  const resolved = next(specifier, context);
  if (isHeld && resolved.url === admission) return { ...resolved, url: held };
  return context.parentURL === server && specifier === './tools-discovery.mjs' ? { ...resolved, url: noted } : resolved;
} });
const { PURCHASE_ADMISSION } = await import(admission);
assert.equal(PURCHASE_ADMISSION, isHeld ? 'held' : 'testnet-tp1');

// The limit that each read sets right before its request. While `isShort`, a limit runs at one hundredth.
const limit = { ms: null, isShort: false }, { setTimeout: later } = globalThis, { timeout } = AbortSignal;
const noteLimit = ms => {
  if (!(ms >= 1_000 && ms <= 30_000)) return ms;
  limit.ms = ms;
  return limit.isShort ? ms / 100 : ms;
};
globalThis.setTimeout = (run, ms, ...rest) => later(run, noteLimit(ms), ...rest);
AbortSignal.timeout = ms => Reflect.apply(timeout, AbortSignal, [noteLimit(ms)]);

const { construction } = await import('./construction-observer-hook.mjs'), { createListingMarket } = await import('./listing-market.mjs');
const { connectTools } = await import('./tool-client.mjs'), { createBuyerServerFromEnv } = await import(server), { projections } = await import(noted);

const CHUNK = 262_144, MOST = 256 * CHUNK, MARKER = 'TEXT-OF-THE-SCRIPTED-READ';
/** An answer that sends its first bytes and then nothing, or one that goes on sending until somebody cancels it. As with a real request, the end of
 * `signal` ends the answer too. */
function badAnswer(kind, seen, signal) {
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

/** One call of the tool on a server of its own. `fault` is `{what, kind}`: which read goes wrong, and how. */
async function show(fault) {
  const ends = [], read = { sent: 0, cancelled: false }, market = createListingMarket({ limitNow: () => limit.ms, instead: (what, signal) => what === fault?.what ? badAnswer(fault.kind, read, signal) : undefined });
  limit.isShort = fault?.kind === 'stalled';
  projections.length = 0;
  const call = await connectTools({ after: end => ends.push(end) }, await createBuyerServerFromEnv(market.env(dir), market.options)), answer = await call('dacs_get_listing', market.coordinates);
  // The cancel of a stream runs right after the answer.
  for (let turn = 0; fault && !read.cancelled && turn < 100; turn++) await new Promise(resolve => { later(resolve, 10); });
  limit.isShort = false;
  for (const end of ends) await end();
  return { fault, answer, read, isMarkerShown: JSON.stringify(answer).includes(MARKER), requests: market.requests, rows: projections.map(({ row }) => row) };
}

const shown = await show(), broken = [];
for (const fault of faults) broken.push(await show(fault));
process.stdout.write(JSON.stringify({ version: process.version, shown, broken, files: readdirSync(dir), factories: construction.named('createPurchaseFactory').length, gets: construction.gets.length }));
