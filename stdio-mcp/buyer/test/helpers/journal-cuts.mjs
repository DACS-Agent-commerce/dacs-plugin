// Acts at one record of an order in the client's wallet journal: right after that record is on disk, or in place of its write.
import { DatabaseSync, StatementSync } from 'node:sqlite';

/** Run `act()` once, as soon as the order's first record in `state` is committed. With `fails` that write fails with EIO, after `act()`. The records of a payment have the `kind` 'native'. */
export function atOrderRecord(mock, state, act, { fails = false, kind = 'create' } = {}) {
  const { run } = StatementSync.prototype, { exec } = DatabaseSync.prototype;
  let isWritten = false, isDone = false;
  // The client saves the handoff and the key request before the first effect-history row.
  const isWanted = ['handoff-issued', 'request-taken'].includes(state)
    ? args => args.some(value => typeof value === 'string' && value.startsWith('{') && JSON.parse(value).stage === state)
    : ([key, , value]) => typeof key === 'string' && key.startsWith('eb/') && key.endsWith('/' + state) && typeof value === 'string' && JSON.parse(value).kind === kind;
  mock.method(StatementSync.prototype, 'run', function (...args) {
    if (!isDone && isWanted(args)) {
      if (fails) { isDone = true; act(); throw Object.assign(new Error('the disk did not take the record'), { code: 'EIO' }); }
      isWritten = true;
    }
    return Reflect.apply(run, this, args);
  });
  mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (isWritten && sql === 'COMMIT') { isWritten = false; isDone = true; act(); }
    return result;
  });
}
