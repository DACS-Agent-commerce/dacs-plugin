// One process of the lease return tests: node lease-return-child.mjs <database> <step> <where to stop>.
// It prints `ready`, waits for a line and runs the step. `before-save` and `after-save` end the process with SIGKILL at that place;
// `none` prints the answer as JSON.
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { openDatabase } from '../../src/store/database.mjs';
import { createLeaseReturn } from '../../src/wallet/lease-return.mjs';
import { ID } from './cancel-record-cases.mjs';

const [path, step, stop] = process.argv.slice(2), db = openDatabase(path), stopNow = () => process.kill(process.pid, 'SIGKILL');
const exec = DatabaseSync.prototype.exec, time = db.prepare(`SELECT ${step === 'giveBack' ? 'given_back_at' : 'lease_ended_at'} AS at FROM signed_relay_grants`);
// The save is the COMMIT of the transaction that wrote the step's time.
db.exec = function (sql) {
  if (stop === 'none' || !/^\s*COMMIT/i.test(sql) || time.get().at === null) return exec.call(this, sql);
  if (stop === 'before-save') return stopNow();
  exec.call(this, sql);
  return stopNow();
};
const returns = createLeaseReturn({ db, giveBackLease: async ({ leaseHash }) => {
  process.stdout.write(`asked ${leaseHash}\n`);
  return { ended: true };
} });
process.stdout.write('ready\n');
await once(process.stdin, 'data');
const answer = await returns[step]({ accountId: 'acct-relay', operationId: ID, kind: 'pay' });
process.stdout.write(JSON.stringify(answer) + '\n', () => { db.close(); process.exit(0); });
