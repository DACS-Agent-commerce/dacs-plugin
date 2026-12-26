// What the tests of the later steps of a purchase share, in worlds of factory-world.mjs: a clock that a test moves, a node that hides a sent payment,
// and what is saved about a purchase. It changes nothing that a purchase does.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { filesUnder } from './world-effects.mjs';

const PAYMENT_READS = ['getTransactionStatus', 'getTxByHash'], EMPTY = createHash('sha256').digest('hex');
/** The states of a purchase whose payment was sent and has no result. */
export const WITHOUT_RESULT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'];

/**
 * The clock that a world and its approval guard both follow. Take it before the world is made. It runs at a tenth of the real speed, so a slow computer
 * uses up no time limit of a purchase that the test does not mean. `move(ms)` moves it on, `stop()` keeps it at its time, and `go()` lets it run on from there.
 */
export function movableClock(t) {
  const real = performance.now.bind(performance);
  let from = real(), at = from, rate = 0.1;
  const now = () => at + (real() - from) * rate, set = (time, speed) => { from = real(); at = time; rate = speed; };
  t.mock.method(performance, 'now', now);
  return { move(ms) { set(now() + ms, rate); }, stop() { set(now(), 0); }, go() { set(now(), 0.1); } };
}

/** `onRead` for a world whose node does not answer for its second transaction, the payment, until `show()`. */
export function hiddenPayment() {
  let isShown = false;
  return { show() { isShown = true; }, onRead(name, world) { if (!isShown && world?.node.broadcasts === 2 && PAYMENT_READS.includes(name)) throw new TypeError('fetch failed'); } };
}

/** Every saved file of a world with the hash of its bytes. SQLite's index of a log and an empty log are left out: a reader makes both, and they hold no row. */
export const savedFiles = w => Object.fromEntries(Object.entries(filesUnder(w.dir)).filter(([name, hash]) => !name.endsWith('.sqlite-shm') && !(name.endsWith('.sqlite-wal') && hash === EMPTY)));
/** The purchase journal of the wallet. */
export const journalOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
/** The two amounts of a purchase in the daily limit, the one of its order record first. */
export const amountsOf = (w, id) => w.reserved().filter(({ purchaseId }) => purchaseId === id).sort((a, b) => a.stage < b.stage ? -1 : 1);
/** Each amount as `[stage, released, isWhole]`, where `isWhole` says that all of it still counts toward the daily limit. */
export const countedOf = (w, id) => amountsOf(w, id).map(({ stage, released, parts, remaining }) => [stage, released, Object.keys(parts).every(name => parts[name] === remaining[name])]);
export const BOTH_HELD = [['anchor', false, true], ['payment', false, true]];
