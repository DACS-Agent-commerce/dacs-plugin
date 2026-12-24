// The main thread's side of the two-connection race tests; two-conn-race-worker.mjs writes on the second connection.
// The two sides meet on shared flags: `held` a write transaction is open, `begun` the other side goes on, `letGo` the
// main thread is about to end its transaction. `never` is not set, so a wait on it is a pause.
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

export const GATE = Object.freeze({ held: 0, begun: 1, letGo: 2, never: 3 });
export const LIMIT_MS = 5000, HOLD_MS = 40;
export const raise = (gate, flag) => { Atomics.store(gate, flag, 1); Atomics.notify(gate, flag); };

/**
 * Starts the worker with `workerData` and ends it with the test. `ready` resolves once its connection is open, `result` with its
 * answer; both reject when it ends early. `lockTaken()` returns while the worker holds the write lock. `holdWhileItWaits()` runs
 * inside the main thread's own write transaction and keeps it open until the worker has begun its write and met the lock.
 */
export function raceWorker(t, workerData) {
  const gate = new Int32Array(new SharedArrayBuffer(16));
  const worker = new Worker(new URL('./two-conn-race-worker.mjs', import.meta.url), { workerData: { ...workerData, sab: gate.buffer } });
  t.after(() => worker.terminate());
  const message = (wanted) => {
    const answer = new Promise((resolve, reject) => {
      worker.on('message', (value) => { if (wanted(value)) resolve(value); });
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`the second connection ended early with exit code ${code}`)));
    });
    // A test that fails before it awaits this answer reports its own reason.
    answer.catch(() => {});
    return answer;
  };
  const ready = message(({ ready: isReady }) => isReady === true), result = message(({ ready: isReady }) => isReady !== true);
  const waitFor = (flag, what) => assert.notEqual(Atomics.wait(gate, flag, 0, LIMIT_MS), 'timed-out', what);
  return {
    ready, result,
    async lockTaken() {
      await ready;
      raise(gate, GATE.begun);
      waitFor(GATE.held, 'the second connection took the write lock');
    },
    holdWhileItWaits() {
      raise(gate, GATE.held);
      waitFor(GATE.begun, 'the second connection began its write');
      Atomics.wait(gate, GATE.never, 0, HOLD_MS);
      raise(gate, GATE.letGo);
    },
  };
}
