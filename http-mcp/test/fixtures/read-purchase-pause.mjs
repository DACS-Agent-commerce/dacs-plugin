// A clean process opens a snapshot after the stop file has gone.
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { openDatabase } from '../../src/store/database.mjs';
import { createStopFileCheckSync } from '../../src/stop-file.mjs';
import { createStopGuard } from '../../src/stop-guard.mjs';

const path = process.argv[2], dataDir = dirname(path);
const db = openDatabase(path);
try {
  const guard = createStopGuard({ db, dataDir, stopped: createStopFileCheckSync({ dataDir }) });
  guard.start();
  const status = guard.status();
  assert.equal(status.writes, 'open');
  assert.equal(status.suspension.acknowledged, true);
  const rows = () => db.prepare('SELECT operation_id, route FROM stop_suspensions').all().map(row => [row.operation_id, row.route]);
  const expected = [['order', 'agreement-create/pass']];
  assert.deepEqual(rows(), expected);
  for (const route of ['agreement-create/pass', 'agreement-create/journal']) {
    assert.throws(() => guard.afterAuthorization({ operationId: 'order', route, automatic: true }), { code: 'writes_suspended' });
  }
  assert.deepEqual(rows(), expected);
} finally { db.close(); }
