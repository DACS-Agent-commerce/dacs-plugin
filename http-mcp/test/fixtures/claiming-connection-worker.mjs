// Opens a write transaction on the app's database, runs `sql` in it and commits only once the cancel has read the journal.
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

const { path, sql, id, flag } = workerData, db = new DatabaseSync(path);
db.exec('BEGIN IMMEDIATE');
db.prepare(sql).run(id);
parentPort.postMessage('open');
Atomics.wait(flag, 0, 0, 10_000);
Atomics.wait(flag, 1, 0, 300);
db.exec('COMMIT');
db.close();
