// How a purchase composition ends. Every part it opened is registered here and closed once, in one fixed order: first what could start
// something new, then what still runs, and the records last. Nothing here signs, sends or decides what became of a write.
import {setTimeout as sleep} from 'node:timers/promises';
import {types} from 'node:util';
import {hasWalletLock} from './journal.mjs';
import {noteRefusal} from './seller-output.mjs';

/** The longest `close()` waits for the passes that are running. */
export const PURCHASE_CLOSE_DRAIN_MS = 17_000;
/** The longest it waits for one part, or for the step sessions together. The journals and the store have no limit. */
export const PURCHASE_CLOSE_PART_MS = 5_000;
const EXIT_MS = 1_000, wait = (ms, signal) => sleep(ms, undefined, {signal});
/** Check once a second. A wallet lock gets one drain interval from the report, including the first second.
 * Neither timer keeps the program running. A factory in the middle of closing still finishes in its own time. */
export function scheduleStuckExit(isStuck, exit, closing = () => false) {
  function startDeadline(ms) {
    return setTimeout(() => {
      deadline = null;
      clearTimeout(timer);
      check();
    }, ms).unref();
  }
  function check() {
    if (!isStuck()) return clearTimeout(deadline);
    if (closing()) {
      // The factory can report at any time up to the next check.
      clearTimeout(deadline);
      deadline = startDeadline(EXIT_MS + PURCHASE_CLOSE_DRAIN_MS);
    } else if (!deadline || !hasWalletLock()) {
      clearTimeout(deadline);
      exit(Number(process.exitCode) || 1);
      return;
    }
    timer = setTimeout(check, EXIT_MS).unref();
  }
  let timer = setTimeout(check, EXIT_MS).unref();
  let deadline = startDeadline(PURCHASE_CLOSE_DRAIN_MS);
}

const FIRST = ['guard', 'page'], TRANSPORT = 'transportOwner', JOURNALS = ['durableJournal', 'purchaseJournal'], LAST = [...JOURNALS, 'store'];
const FIXED = [...FIRST, TRANSPORT, ...LAST];
/** How `trackPageApprovals` registers a page handle on the closer it is given. */
const approvals = new WeakMap();

const refusal = (code, details, cause) => Object.assign(new Error(code, cause && {cause}), {code}, details && {details});
const invalid = field => refusal('purchase_composition_invalid', {field});

/**
 * Creates the closer of one composition. A malformed input throws purchase_composition_invalid with `details.field`, and once the close has
 * begun `own`, `trackStep` and `enterPass` throw purchase_composition_closed. Supply `exit(code)` for a standalone close. A factory that
 * handles exit itself supplies `onStuck(failure, done)` to receive the close error and a promise for the remaining work, even on unwind.
 * `delay(ms, signal)` times the wait for the passes and `partDelay(ms, signal)` the close of a part or a step;
 * one over its limit fails with purchase_close_timeout. A stuck pass or close that keeps the program running ends it through `exit(code)`
 * with a non-zero code after a second, allowing up to PURCHASE_CLOSE_DRAIN_MS from the report for a wallet lock.
 * - own(name, closeFn) registers a part under a new name, trackStep(handle) an open step session until the returned `release()`, and
 *   enterPass() a running pass until the returned `leave()`. trackRenewal(operationId) returns the `release()` that revokes and lets go of the
 *   renewals of this operation that are approved by now. A link that cannot be revoked stays, and the close tries it again and reports it.
 * - close() returns the same promise each time. Before its first await it revokes every open approval link. Then it closes `guard` and `page`,
 *   waits for the running passes, and closes `transportOwner`, the step sessions, every part with another name (newest first) and the
 *   records. A journal that fails to close is tried once more. A failure stops nothing: the promise rejects at the end with
 *   purchase_close_incomplete, `details.failed` and the cause.
 * - unwind(error) is for a construction that failed. It closes everything newest first, never arms `exit`, and rejects with that same error.
 *   With onStuck it also reports completed close failures and sets a nonzero exit code if needed.
 */
export function createCloser({delay = wait, partDelay = wait, exit, onStuck} = {}) {
  for (const [field, value] of Object.entries({delay, partDelay, ...(onStuck === undefined ? {exit} : {onStuck})})) if (typeof value !== 'function') throw invalid(field);
  // `renewed` has the operation of each approved renewal that is still in `links`.
  const parts = new Map(), steps = new Map(), passes = new Set(), links = new Set(), renewed = new WeakMap(), stuck = new Set(), failures = [];
  let ending = null, lastPassLeft;
  const requireOpen = () => { if (ending) throw refusal('purchase_composition_closed'); };

  async function attempt(name, work, tries = 1) {
    try { await work(); } catch (error) {
      if (tries > 1) return attempt(name, work, tries - 1);
      failures.push({name, error});
    }
  }
  /** Waits for one close up to its limit. What takes longer goes on by itself, and nothing it holds is given back here. */
  async function inTime(work) {
    const timer = new AbortController(), closing = (async () => work())(), ended = () => { stuck.delete(closing); };
    stuck.add(closing);
    closing.then(ended, ended);
    try {
      await Promise.race([closing, partDelay(PURCHASE_CLOSE_PART_MS, timer.signal).then(() => { throw refusal('purchase_close_timeout'); })]);
    } finally { timer.abort(); }
  }
  async function end(names) {
    for (const name of names) if (parts.has(name))
      await (LAST.includes(name) ? attempt(name, parts.get(name), JOURNALS.includes(name) ? 2 : 1) : attempt(name, () => inTime(parts.get(name))));
  }
  const endSteps = () => Promise.all([...steps.keys()].map(step => attempt('step', () => inTime(() => step.close()))));
  async function drain() {
    if (!passes.size) return;
    const timer = new AbortController(), left = new Promise(resolve => { lastPassLeft = resolve; });
    stuck.add(left);
    left.then(() => stuck.delete(left));
    try {
      await attempt('drain', () => Promise.race([left, delay(PURCHASE_CLOSE_DRAIN_MS, timer.signal).then(() => {
        if (passes.size) throw refusal('purchase_close_timeout');
      })]));
    } finally { timer.abort(); }
  }
  /** Revokes one link at once. An answer that comes later cannot be waited for here, so it counts as a failure. */
  function revoke(handle) {
    const answer = handle.cancel();
    if (typeof answer?.then !== 'function') return;
    Promise.resolve(answer).catch(() => {});
    throw invalid('cancel');
  }
  /** Begins the close once. The promise exists before anything else runs, so a part that closes again gets the same one. */
  function begin(run, allowExit = false) {
    if (ending) return ending;
    let settle;
    ending = new Promise(resolve => { settle = resolve; });
    for (const handle of links) try { revoke(handle); } catch (error) { failures.push({name: 'approval', error}); }
    links.clear();
    settle(run().then(() => {
      if (!failures.length) return;
      const errors = failures.map(({error}) => error), failed = failures.map(({name}) => name);
      const failure = refusal('purchase_close_incomplete', {failed}, errors.length > 1 ? new AggregateError(errors) : errors[0]);
      if (onStuck) {
        if (stuck.size) onStuck(failure, Promise.allSettled(stuck));
        // Each pending close accounts for one timeout. Report other unwind failures before a retry.
        if (!allowExit && failures.length > stuck.size) {
          noteRefusal('close', failure);
          process.exitCode = Number(process.exitCode) || 1;
        }
      } else if (allowExit) scheduleStuckExit(() => stuck.size, exit);
      throw failure;
    }));
    return ending;
  }

  const closer = Object.freeze({
    own(name, closeFn) {
      requireOpen();
      if (typeof name !== 'string' || !name || parts.has(name)) throw invalid('name');
      if (typeof closeFn !== 'function') throw invalid('closeFn');
      parts.set(name, closeFn);
    },
    trackStep(handle) {
      requireOpen();
      if (typeof handle?.close !== 'function' || steps.has(handle)) throw invalid('handle');
      const registration = {};
      steps.set(handle, registration);
      return () => { if (steps.get(handle) === registration) steps.delete(handle); };
    },
    enterPass() {
      requireOpen();
      const pass = {};
      passes.add(pass);
      return () => { if (passes.delete(pass) && !passes.size) lastPassLeft?.(); };
    },
    trackRenewal(operationId) {
      const held = [...links].filter(handle => renewed.has(handle) && renewed.get(handle) === operationId);
      return () => { for (const handle of held) if (links.has(handle)) try { revoke(handle); links.delete(handle); } catch { /* it stays registered */ } };
    },
    closing: () => ending !== null,
    close: () => begin(async () => {
      await end(FIRST);
      await drain();
      await end([TRANSPORT]);
      await endSteps();
      await end([...[...parts.keys()].filter(name => !FIXED.includes(name)).reverse(), ...LAST]);
    }, true),
    async unwind(error) {
      await begin(async () => { await endSteps(); await end([...parts.keys()].reverse()); }).catch(() => {});
      throw error;
    },
  });
  approvals.set(closer, {links, renewed, requireOpen});
  return closer;
}

/** The member of a page handle that is missing or has another form. An async cancel cannot revoke a link before the first await. */
function faultOf({activate, cancel, decision, takeSelection}, isRenewal) {
  if (typeof cancel !== 'function' || types.isAsyncFunction(cancel)) return 'cancel';
  if (typeof activate !== 'function') return 'activate';
  if (!types.isPromise(decision)) return 'decision';
  return isRenewal && typeof takeSelection !== 'function' ? 'takeSelection' : undefined;
}

/**
 * The approval page with every link it prepares registered on `closer`. Returns `{prepare}`, with `prepareReapproval` when the page has it.
 * Both pass their input on unchanged. They hand out nothing once the close has begun (purchase_composition_closed) or when the page's handle
 * is malformed (purchase_composition_invalid). An answered or cancelled link is let go; an approved renewal is held until its caller cancels
 * it or its step ends (`trackRenewal`), because its selection can still be used.
 */
export function trackPageApprovals(page, closer) {
  const {links, renewed, requireOpen} = approvals.get(closer) ?? {};
  if (!links) throw invalid('closer');
  if (typeof page?.prepare !== 'function') throw invalid('page');
  function register(handle, isRenewal, operationId) {
    try {
      const field = faultOf(handle ?? {}, isRenewal);
      if (field) throw invalid(field);
      requireOpen();
    } catch (error) {
      // This link was never shown. It is revoked all the same, and the refusal does not wait for that.
      if (typeof handle?.cancel === 'function') (async () => handle.cancel())().catch(() => {});
      throw error;
    }
    links.add(handle);
    const letGo = () => { links.delete(handle); };
    handle.decision.then(answer => { if (isRenewal && answer === 'approved') renewed.set(handle, operationId); else letGo(); }, letGo);
    return isRenewal ? {...handle, cancel() { handle.cancel(); letGo(); }} : handle;
  }
  const tracked = {async prepare(input) { requireOpen(); return register(await page.prepare(input), false); }};
  if (typeof page.prepareReapproval === 'function')
    tracked.prepareReapproval = async input => { requireOpen(); const operationId = input?.operationId; return register(await page.prepareReapproval(input), true, operationId); };
  return Object.freeze(tracked);
}
