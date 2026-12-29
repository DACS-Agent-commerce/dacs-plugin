// Buys once through the real server and ends itself with SIGKILL around the save of a recorded order:
// node order-saved-child.mjs <moment> <file> [<file of a world to go on from>].
// The moment is 'receipt' (the client has just saved the receipt of the order), 'entry' (the journal is about to save its entry of the order) or
// 'row' (that entry is saved, and the row in the purchase store is not). The file gets what another world needs to open the same files.
import fs, { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { mock } from 'node:test';
import { createFactoryWorld } from './factory-world.mjs';

const [moment, file, before] = process.argv.slice(2);
let world;
const leave = () => { writeFileSync(file, JSON.stringify(world.saved())); process.kill(process.pid, 'SIGKILL'); };
world = await createFactoryWorld({ mock, after() {} }, before ? { from: JSON.parse(readFileSync(before, 'utf8')) } : { startAt: Date.now() });

if (['receipt', 'handoff-issued', 'request-taken'].includes(moment)) {
  const { run } = StatementSync.prototype, { exec } = DatabaseSync.prototype;
  let isWritten = false;
  mock.method(StatementSync.prototype, 'run', function (...args) {
    isWritten ||= args.some(value => typeof value === 'string' && value.startsWith('{')
      && (moment === 'receipt' ? Boolean(JSON.parse(value).protocol?.agreement?.anchorReceipt) : JSON.parse(value).stage === moment));
    return Reflect.apply(run, this, args);
  });
  mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (isWritten && sql === 'COMMIT') leave();
    return result;
  });
} else {
  const { renameSync } = fs;
  fs.renameSync = (from, to) => {
    const isEntry = String(to).endsWith('.purchases.json') && Object.keys(JSON.parse(readFileSync(from, 'utf8')).entries).length > 0;
    if (isEntry && moment === 'entry') leave();
    renameSync(from, to);
    if (isEntry) leave();
  };
  syncBuiltinESMExports();
}
const call = await world.serverTools();
await call('dacs_buy', world.request);
process.exit(1);
