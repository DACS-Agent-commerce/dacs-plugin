// Node carries the store of every AsyncLocalStorage that has run over to each new promise, until that storage is disabled.
// A test file that builds many worlds in one process disables the storages of the finished ones, so that every test costs the same.
import { AsyncLocalStorage } from 'node:async_hooks';

const used = new Set(), { run } = AsyncLocalStorage.prototype;
AsyncLocalStorage.prototype.run = function runNoted(...args) {
  used.add(this);
  return Reflect.apply(run, this, args);
};

/** Disables every storage that has run so far. Call it while no work of an earlier world is running. A storage that runs again works as before. */
export function disableUsedStorages() {
  for (const storage of used) storage.disable();
  used.clear();
}
