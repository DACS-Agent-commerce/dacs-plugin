// A single saved purchase. There is no client, relay or wallet attached to the store.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../src/store/database.mjs';
import { createStopFileCheckSync } from '../../src/stop-file.mjs';
import { createStopGuard } from '../../src/stop-guard.mjs';

export function purchasePause(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'purchase-pause-'));
  const path = join(dataDir, 'state.sqlite'), file = join(dataDir, 'KILL');
  const db = openDatabase(path);
  t.after(() => { db.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const at = new Date().toISOString();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('owner', 'wallet', 'test', ?)").run(at);
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at)
    VALUES ('order', 'owner', 'purchase', 'test', 'request', 'agreement_pending', '{}', 'terms', '{}', 'handoff', ?, ?, ?)`).run(at, at, at);
  const stopped = createStopFileCheckSync({ dataDir });
  // The guard timestamps each observation. Record whether the delivery transaction was still open at that instant.
  const observations = [];
  const guard = createStopGuard({ db, dataDir, stopped, now() { observations.push(db.isTransaction); return Date.now(); } });
  guard.start();
  return {
    db, guard, path, observations, stop: () => writeFileSync(file, ''), remove: () => rmSync(file),
    rows: () => db.prepare('SELECT operation_id, route FROM stop_suspensions').all().map(row => [row.operation_id, row.route]),
  };
}
