// Preload only in the projection writer. Let the journal record its own lock
// with a different Linux boot ID while keeping the real PID and start time.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const read = fs.readFileSync;
fs.readFileSync = function (path, ...args) {
  const value = read.call(this, path, ...args);
  if (path !== '/proc/sys/kernel/random/boot_id') return value;
  const other = value.toString().replace(/^./, digit => digit === '0' ? '1' : '0');
  return Buffer.isBuffer(value) ? Buffer.from(other) : other;
};
syncBuiltinESMExports();
