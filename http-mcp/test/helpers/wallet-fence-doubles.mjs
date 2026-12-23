// Doubles for the browser wallet fence: a controllable clock with timers and a Web Locks manager.
export const settle = () => new Promise((resolve) => setImmediate(resolve));
/** Awaits `work` for a bounded number of event-loop turns, so a missing deadline or a held lock fails a test instead of hanging it. */
export async function within(work, what = 'the call is still open') {
  let open = true;
  const done = Promise.resolve(work).finally(() => { open = false; });
  done.catch(() => {});
  for (let turn = 0; open && turn < 2_000; turn++) await settle();
  if (open) throw new Error(what);
  return done;
}

export function createGate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

export function createFakeClock() {
  let nowMs = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimer(callback, ms) {
      const id = nextId++;
      timers.set(id, { due: nowMs + ms, callback });
      return () => timers.delete(id);
    },
    advance(ms) {
      const target = nowMs + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.due <= target).sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        timers.delete(next[0]);
        nowMs = Math.max(nowMs, next[1].due);
        next[1].callback();
      }
      nowMs = target;
    },
    pendingTimers: () => timers.size,
  };
}

// navigator.locks.request for exclusive locks: FIFO, held until the callback's promise settles, abortable while
// queued. `ignoreAbort` models a grant that races the abort and still reaches the callback. `failWith` makes
// every request reject with that error. `tab()` gives one tab's view of the same locks; its `close()` frees what that
// tab holds and drops what it waits for, as a browser does for a closed tab.
export function createFakeLocks() {
  const queues = new Map();
  const locks = { requests: 0, ignoreAbort: false, failWith: undefined, request: (...args) => request(undefined, ...args), tab };

  function grantNext(name, queue) {
    if (queue.holder || queue.waiters.length === 0) return;
    const waiter = queue.waiters.shift();
    queue.holder = waiter;
    const finish = (settleWaiter) => (value) => {
      if (queue.holder !== waiter) return;
      queue.holder = null;
      settleWaiter(value);
      grantNext(name, queue);
    };
    Promise.resolve().then(() => waiter.callback({ name })).then(finish(waiter.resolve), finish(waiter.reject));
  }

  function tab() {
    const owner = {};
    return { request: (...args) => request(owner, ...args), close() {
      for (const [name, queue] of queues) {
        queue.waiters = queue.waiters.filter((waiter) => waiter.owner !== owner);
        if (queue.holder?.owner === owner) queue.holder = null;
        grantNext(name, queue);
      }
    } };
  }

  function request(owner, name, options, callback) {
    locks.requests += 1;
    if (locks.failWith !== undefined) return Promise.reject(locks.failWith);
    const queue = queues.get(name) ?? { holder: null, waiters: [] };
    queues.set(name, queue);
    if (options?.ifAvailable && (queue.holder || queue.waiters.length > 0)) {
      return Promise.resolve().then(() => callback(null));
    }
    return new Promise((resolve, reject) => {
      const waiter = { owner, callback, resolve, reject };
      queue.waiters.push(waiter);
      options.signal?.addEventListener('abort', () => {
        const index = queue.waiters.indexOf(waiter);
        if (locks.ignoreAbort || index < 0) return;
        queue.waiters.splice(index, 1);
        reject(options.signal.reason);
      });
      grantNext(name, queue);
    });
  }
  return locks;
}
