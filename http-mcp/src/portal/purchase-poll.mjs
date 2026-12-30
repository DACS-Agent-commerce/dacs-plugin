// One in-flight protocol workflow per purchase, answered in short polls.
//
// A poll waits up to `waitMs` for the purchase's workflow and otherwise
// answers with the current (pending) view. Concurrent or retried polls share
// the in-flight workflow and never start another copy. A workflow that settles
// while no poll is waiting (between two polls) keeps its outcome, success or
// failure, for the next poll. The outcome of work that a caller gave a `context`
// can also be collected for `keepMs` after settlement, including after delivery to a poll.
// Nothing here retries or resends: `work` runs once per started workflow.
export const PURCHASE_POLL_WAIT_MS = 1000;
export const PURCHASE_POLL_KEEP_MS = 30000;
export const PURCHASE_POLL_DRAIN_MS = 10000;

export function createPurchasePoll({ waitMs = PURCHASE_POLL_WAIT_MS, keepMs = PURCHASE_POLL_KEEP_MS, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  // id -> { task, outcome: null | { ok:true, value } | { ok:false, error }, settledAt }
  const entries = new Map();
  const deliver = (outcome) => { if (!outcome.ok) throw outcome.error; return { result: outcome.value, pending: false }; };
  function forget(id, entry) {
    if (entries.get(id) !== entry) return;
    clearTimer(entry.expiry);
    entries.delete(id);
  }
  // Also enforce the deadline when the timer has not run yet.
  function sweep() {
    const at = now();
    for (const [id, entry] of entries) if (entry.outcome && at - entry.settledAt >= keepMs) forget(id, entry);
  }
  function start(id, work, isReport, context, group = id) {
    const entry = { task: null, outcome: null, settledAt: 0, isReport, context, group };
    function settle(outcome) {
      entry.outcome = outcome;
      entry.settledAt = now();
      entry.expiry = setTimer(() => forget(id, entry), keepMs);
      entry.expiry?.unref?.();
    }
    entry.task = Promise.resolve().then(work).then(
      value => settle({ ok: true, value }),
      error => settle({ ok: false, error }),
    );
    entries.set(id, entry);
    return entry;
  }
  // A later poll can start fresh work. Only collection can reuse a delivered answer.
  function consume(id, entry) {
    if (entry.context) entry.delivered = true;
    else forget(id, entry);
    return deliver(entry.outcome);
  }
  async function poll(id, work, current, { isReport = false, context, group = id } = {}) {
    sweep();
    if (entries.get(id)?.delivered) forget(id, entries.get(id));
    const retained = entries.get(id);
    if (retained) retained.context ??= context;
    if (retained?.outcome) return consume(id, retained);
    const entry = retained ?? start(id, work, isReport, context, group);
    let timer;
    try {
      const settled = await Promise.race([
        entry.task.then(() => true),
        new Promise((resolve) => { timer = setTimer(() => resolve(false), waitMs); }),
      ]);
      if (settled) return consume(id, entry);
      return { result: current(), pending: true };
    } finally { clearTimer(timer); }
  }
  /**
   * One `work` that saves something first and then goes on, such as a reported payment. Once `saved(result)` is true it is
   * answered like a poll, but only while the next poll of `id` joins this very work. An older outcome that nobody collected, also
   * one of an earlier report, is dropped before this work starts. While another workflow of `id` runs, this one has its own entry
   * and is answered when it is done. An outcome that the other workflow left by then is not given to the next poll, which starts
   * fresh work, unless it is the outcome of a report. With a `context` it stays for collection.
   */
  async function report(id, work, current, saved, { context } = {}) {
    sweep();
    if (entries.get(id)?.outcome) forget(id, entries.get(id));
    const joinable = !entries.has(id), key = joinable ? id : Symbol(id);
    try {
      for (;;) {
        const answer = await poll(key, work, current, { isReport: joinable, context, group: id });
        if (!answer.pending) return answer;
        if (joinable && saved(answer.result)) return answer;
      }
    } finally {
      const other = joinable ? null : entries.get(id);
      if (other?.outcome && !other.isReport) {
        if (other.context) other.delivered = true;
        else forget(id, other);
      }
    }
  }
  return {
    poll,
    report,
    busy: id => [...entries.values()].some(entry => entry.group === id && !entry.outcome),
    // Collection never starts work or extends the lifetime of the answer.
    collect(id, accept) {
      sweep();
      let found = null;
      for (const entry of entries.values()) {
        if (entry.group !== id || !entry.context) continue;
        const value = accept(entry.context, entry.outcome);
        if (value != null) found = value;
      }
      return found;
    },
    // Wait for in-flight workflows, but never longer than `timeoutMs`; a
    // timed-out drain leaves them running exactly as a shutdown without a
    // drain would. Resolves true when everything settled in time.
    async drain({ timeoutMs = PURCHASE_POLL_DRAIN_MS } = {}) {
      const tasks = [...entries.values()].filter((entry) => !entry.outcome).map((entry) => entry.task);
      if (!tasks.length) return true;
      let timer;
      try {
        return await Promise.race([
          Promise.allSettled(tasks).then(() => true),
          new Promise((resolve) => { timer = setTimer(() => resolve(false), timeoutMs); timer?.unref?.(); }),
        ]);
      } finally { clearTimer(timer); }
    },
  };
}
