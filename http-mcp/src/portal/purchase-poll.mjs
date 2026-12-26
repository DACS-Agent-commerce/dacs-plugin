// One in-flight protocol workflow per purchase, answered in short polls.
//
// A poll waits up to `waitMs` for the purchase's workflow and otherwise
// answers with the current (pending) view. Concurrent or retried polls share
// the in-flight workflow and never start another copy. A workflow that settles
// while no poll is waiting (between two polls) keeps its outcome, success or
// failure, for `keepMs` or until the next poll for that purchase consumes it,
// so that poll answers with it instead of starting a whole new workflow.
// Nothing here retries or resends: `work` runs once per started workflow.
export const PURCHASE_POLL_WAIT_MS = 1000;
export const PURCHASE_POLL_KEEP_MS = 30000;
export const PURCHASE_POLL_DRAIN_MS = 10000;

export function createPurchasePoll({ waitMs = PURCHASE_POLL_WAIT_MS, keepMs = PURCHASE_POLL_KEEP_MS, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  // id -> { task, outcome: null | { ok:true, value } | { ok:false, error }, settledAt }
  const entries = new Map();
  const deliver = (outcome) => { if (!outcome.ok) throw outcome.error; return { result: outcome.value, pending: false }; };
  // Forget settled outcomes nobody collected in time; they are never served
  // stale, and the next poll starts a fresh workflow instead.
  function sweep() {
    const at = now();
    for (const [id, entry] of entries) if (entry.outcome && at - entry.settledAt > keepMs) entries.delete(id);
  }
  function start(id, work, isReport = false) {
    const entry = { task: null, outcome: null, settledAt: 0, isReport };
    entry.task = Promise.resolve().then(work).then(
      (value) => { entry.outcome = { ok: true, value }; },
      (error) => { entry.outcome = { ok: false, error }; },
    ).then(() => { entry.settledAt = now(); });
    entries.set(id, entry);
    return entry;
  }
  // The poll that delivers an outcome consumes it; a later poll starts anew.
  function consume(id, entry) {
    if (entries.get(id) === entry) entries.delete(id);
    return deliver(entry.outcome);
  }
  async function poll(id, work, current, { isReport = false } = {}) {
    sweep();
    const retained = entries.get(id);
    if (retained?.outcome) return consume(id, retained);
    const entry = retained ?? start(id, work, isReport);
    let timer;
    try {
      const settled = await Promise.race([
        entry.task.then(() => true),
        new Promise((resolve) => { timer = setTimer(() => resolve(false), waitMs); }),
      ]);
      return settled ? consume(id, entry) : { result: current(), pending: true };
    } finally { clearTimer(timer); }
  }
  /**
   * One `work` that saves something first and then goes on, such as a reported payment. Once `saved(result)` is true it is
   * answered like a poll, but only while the next poll of `id` joins this very work. An older outcome that nobody collected, also
   * one of an earlier report, is dropped before this work starts. While another workflow of `id` runs, this one has its own entry
   * and is answered when it is done; it then drops what that workflow left for a poll, unless that is the outcome of a report.
   */
  async function report(id, work, current, saved) {
    sweep();
    if (entries.get(id)?.outcome) entries.delete(id);
    const joinable = !entries.has(id), key = joinable ? id : Symbol(id);
    try {
      for (;;) {
        const answer = await poll(key, work, current, { isReport: joinable });
        if (!answer.pending || (joinable && saved(answer.result))) return answer;
      }
    } finally {
      const other = joinable ? null : entries.get(id);
      if (other?.outcome && !other.isReport) entries.delete(id);
    }
  }
  return {
    poll,
    report,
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
