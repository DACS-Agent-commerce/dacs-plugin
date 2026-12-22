// Child-process worker for purchase-report-evidence.test.mjs: records one wallet report against an existing app
// database and kills itself just before or just after that report's COMMIT.
// Usage: purchase-report-worker.mjs <before-commit|after-commit> <database path> <JSON { handoffSecret, now, report }>
import { DatabaseSync } from 'node:sqlite';

const [point, path, input] = process.argv.slice(2);
const { handoffSecret, now, report } = JSON.parse(input);

let recording = false;
const killSelf = () => process.kill(process.pid, 'SIGKILL');
const exec = DatabaseSync.prototype.exec;
// Replaced before the store is imported, so the client's transactions run through it.
DatabaseSync.prototype.exec = function killedAtCommit(sql) {
  const committing = recording && sql === 'COMMIT';
  if (committing && point === 'before-commit') killSelf();
  const result = exec.call(this, sql);
  if (committing && point === 'after-commit') killSelf();
  return result;
};

const { openDatabase } = await import('../../src/store/database.mjs');
const { createOperationStore } = await import('../../src/operations.mjs');
const { createPurchaseReportRecorder } = await import('../../src/portal/purchase-report-evidence.mjs');

const db = openDatabase(path);
const recorder = createPurchaseReportRecorder({ db, ops: createOperationStore({ db, handoffSecret, now: () => now }), now: () => now });
recording = true;
recorder.record(report);
