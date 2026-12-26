// The general pause at a clean start whose delete the database refuses: no write is stopped, the log says so, and the next clean
// start tries again. Over a real database file and the guard that the app starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/store/database.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';

test('a failed delete of the general row at a clean start is logged and stops no write, and the next clean start removes the row', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'stop-general-row-')), path = join(dataDir, 'app.sqlite'), logs = [];
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const logger = Object.fromEntries(['info', 'warn', 'error'].map((level) => [level, (event, fields) => logs.push({ level, event, ...fields })]));
  /** One start of a server over the same file. `prepare` runs on its connection first. */
  function start(prepare = () => {}) {
    const db = openDatabase(path);
    prepare(db);
    const guard = createStopGuard({ stopped: () => false, db, dataDir, logger });
    guard.start();
    const answer = { ...guard.status(), stopped: guard.stoppedNow(), rows: db.prepare('SELECT operation_id FROM stop_suspensions').all().map((row) => row.operation_id) };
    db.close();
    return answer;
  }
  const open = { writes: 'open', suspension: { acknowledged: true, since: null, purchases: 0 }, stopped: false };

  const refused = start((db) => {
    db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES ('*', ?, 'stopped_at_start', 'startup')").run(new Date().toISOString());
    // A trigger of this connection only, so the saved schema stays the app's own.
    db.exec("CREATE TEMP TRIGGER refuses_delete BEFORE DELETE ON main.stop_suspensions BEGIN SELECT RAISE(ABORT, 'TEST-refused-delete'); END");
  });
  assert.deepEqual(refused, { ...open, rows: ['*'] });
  assert.equal(existsSync(join(dataDir, 'KILL.unrecorded')), false, 'no marker makes the next start pause every purchase');
  assert.deepEqual(logs.map(({ level, event }) => [level, event]), [['warn', 'stop_suspension_general_delete_failed']]);
  assert.ok(!JSON.stringify(logs).includes('TEST-refused-delete'), 'the log names the code and never the text');

  assert.deepEqual(start(), { ...open, rows: [] });
  assert.equal(logs.length, 1);
});
