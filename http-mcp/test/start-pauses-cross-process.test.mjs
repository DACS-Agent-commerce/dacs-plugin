// Two stop guards sharing one SQLite database file on disk: a click removes a pause row
// only when the row's saved observed_at and cause still match the row read by beginResume.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/store/database.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';

function seedPurchase(db, id, at) {
  db.prepare(`INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)`).run(`acct-${id}`, 'https://auth.example', `sub-${id}`, at);
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at)
    VALUES (?, ?, 'purchase', ?, 'req', 'agreement_pending', '{}', '0000', '{}', ?, ?, ?, ?)`).run(id, `acct-${id}`, `key-${id}`, `tok-${id}`, at, at, at);
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-stop-xproc-'));
  const dbPath = join(dir, 'state.sqlite');
  const dbA = openDatabase(dbPath);
  const dbB = openDatabase(dbPath);
  let clockA = Date.parse('2026-12-01T10:00:00.000Z');
  let clockB = Date.parse('2026-12-01T10:00:00.000Z');
  const guardA = createStopGuard({ stopped: () => false, db: dbA, dataDir: dir, now: () => clockA });
  const guardB = createStopGuard({ stopped: () => false, db: dbB, dataDir: dir, now: () => clockB });
  const readRow = (id) => {
    const row = dbB.prepare('SELECT operation_id, observed_at, cause, route FROM stop_suspensions WHERE operation_id = ?').get(id);
    return row ? { ...row } : null;
  };
  t.after(() => {
    dbA.close();
    dbB.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dbA,
    dbB,
    guardA,
    guardB,
    readRow,
    setClockA: (iso) => { clockA = Date.parse(iso); },
    setClockB: (iso) => { clockB = Date.parse(iso); },
    seed: (id) => seedPurchase(dbA, id, '2026-12-01T10:00:00.000Z'),
  };
}

test('a click on one server removes a pause row when its saved time and cause still match', (t) => {
  const s = setup(t);
  s.seed('same-row');
  s.guardB.commitObservation({ operationId: 'same-row', route: 'handoff', cause: 'stopped' });
  const resume = s.guardA.beginResume({ operationId: 'same-row', route: 'protocol/recheck' });
  resume.taken();
  assert.equal(s.readRow('same-row'), null);
});

test('a click on one server leaves a newer pause row saved by another server with a different time', (t) => {
  const s = setup(t);
  s.seed('newer-time');
  s.guardB.commitObservation({ operationId: 'newer-time', route: 'handoff', cause: 'stopped' });
  const resume = s.guardA.beginResume({ operationId: 'newer-time', route: 'protocol/recheck' });

  s.guardB.beginResume({ operationId: 'newer-time', route: 'protocol/recheck' }).taken();
  assert.equal(s.readRow('newer-time'), null);
  s.setClockB('2026-12-01T10:05:00.000Z');
  s.guardB.commitObservation({ operationId: 'newer-time', route: 'handoff', cause: 'stopped' });
  const expected = s.readRow('newer-time');

  resume.taken();
  assert.deepEqual(s.readRow('newer-time'), expected);
});

test('a click on one server leaves a replacement pause row saved by another server with a different cause', (t) => {
  const s = setup(t);
  s.seed('other-cause');
  s.guardB.commitObservation({ operationId: 'other-cause', route: 'handoff', cause: 'stopped' });
  const resume = s.guardA.beginResume({ operationId: 'other-cause', route: 'protocol/recheck' });

  s.guardB.beginResume({ operationId: 'other-cause', route: 'protocol/recheck' }).taken();
  assert.equal(s.readRow('other-cause'), null);
  s.guardB.commitObservation({ operationId: 'other-cause', route: 'handoff', cause: 'seller_stopped' });
  const expected = s.readRow('other-cause');

  resume.taken();
  assert.deepEqual(s.readRow('other-cause'), expected);
});

test('a stop that another server meets during a click renews the pause row, so the click leaves it and a later click removes it', (t) => {
  const s = setup(t);
  s.seed('renewed');
  s.guardB.commitObservation({ operationId: 'renewed', route: 'handoff', cause: 'stopped' });
  const resume = s.guardA.beginResume({ operationId: 'renewed', route: 'protocol/recheck' });

  s.setClockB('2026-12-01T10:05:00.000Z');
  s.guardB.commitObservation({ operationId: 'renewed', route: 'intent/start', cause: 'writes_stopped' });
  const renewed = { operation_id: 'renewed', observed_at: '2026-12-01T10:05:00.000Z', cause: 'writes_stopped', route: 'handoff' };
  assert.deepEqual(s.readRow('renewed'), renewed);

  resume.taken();
  assert.deepEqual(s.readRow('renewed'), renewed);
  s.guardA.beginResume({ operationId: 'renewed', route: 'protocol/recheck' }).taken();
  assert.equal(s.readRow('renewed'), null);
});

test('a click that is refused after another click removed the pause row saves a pause again', (t) => {
  const s = setup(t);
  s.seed('removed');
  s.guardA.commitObservation({ operationId: 'removed', route: 'handoff', cause: 'stopped' });
  const refused = s.guardA.beginResume({ operationId: 'removed', route: 'protocol/recheck' });
  s.guardB.beginResume({ operationId: 'removed', route: 'agreement/sign' }).taken();
  assert.equal(s.readRow('removed'), null);
  refused.kept();
  assert.deepEqual(s.readRow('removed'), { operation_id: 'removed', observed_at: '2026-12-01T10:00:00.000Z', cause: 'resume_refused', route: 'protocol/recheck' });
});

test('a click whose purchase met a stop since it began lets no poll pass', (t) => {
  const s = setup(t);
  s.seed('overtaken');
  s.guardA.commitObservation({ operationId: 'overtaken', route: 'handoff', cause: 'stopped' });
  const click = s.guardA.beginResume({ operationId: 'overtaken', route: 'protocol/recheck' });
  click.started();
  assert.equal(s.guardA.isSuspended('overtaken'), false);
  click.ended();
  assert.equal(s.guardA.isSuspended('overtaken'), true);
  s.guardA.noteObserved({ operationId: 'overtaken', cause: 'seller_stopped', route: 'protocol/recheck' });
  click.started();
  assert.equal(s.guardA.isSuspended('overtaken'), true);
});

test('a seller suspension that is seen again renews no pause row, and saves one where none is', (t) => {
  const s = setup(t);
  s.seed('seen-again');
  s.guardA.commitObservation({ operationId: 'seen-again', route: 'handoff', cause: 'stopped' });
  const saved = s.readRow('seen-again'), resume = s.guardA.beginResume({ operationId: 'seen-again', route: 'protocol/recheck' });

  s.setClockB('2026-12-01T10:05:00.000Z');
  s.guardB.noteObserved({ operationId: 'seen-again', cause: 'seller_stopped', route: 'protocol/recheck' });
  assert.deepEqual(s.readRow('seen-again'), saved);
  resume.taken();
  assert.equal(s.readRow('seen-again'), null);

  s.guardB.noteObserved({ operationId: 'seen-again', cause: 'seller_stopped', route: 'protocol/recheck' });
  assert.deepEqual(s.readRow('seen-again'), { operation_id: 'seen-again', observed_at: '2026-12-01T10:05:00.000Z', cause: 'seller_stopped', route: 'protocol/recheck' });
});

test('a click that another server refused renews no pause row, so the row keeps the time and cause of its stop', (t) => {
  const s = setup(t);
  s.seed('kept-row');
  s.guardA.commitObservation({ operationId: 'kept-row', route: 'handoff', cause: 'stopped' });
  const saved = s.readRow('kept-row');

  s.setClockB('2026-12-01T10:05:00.000Z');
  s.guardB.beginResume({ operationId: 'kept-row', route: 'protocol/recheck' }).kept();
  assert.deepEqual(s.readRow('kept-row'), saved);
});

test('a click that read no pause row leaves a pause row saved later by another server', (t) => {
  const s = setup(t);
  s.seed('added-later');
  const resume = s.guardA.beginResume({ operationId: 'added-later', route: 'protocol/recheck' });

  s.setClockB('2026-12-01T10:02:00.000Z');
  s.guardB.commitObservation({ operationId: 'added-later', route: 'handoff', cause: 'stopped' });
  const expected = s.readRow('added-later');

  resume.taken();
  assert.deepEqual(s.readRow('added-later'), expected);
});

for (const change of ['renewed', 'replaced on another route', 'replaced on the same route']) {
  test(`a pause ${change} in the same millisecond stays visible to polls and survives the earlier click`, t => {
    const s = setup(t), operationId = 'same-time';
    s.seed(operationId);
    s.guardB.commitObservation({ operationId, route: 'handoff' });
    const resume = s.guardA.beginResume({ operationId, route: 'protocol/recheck' });
    resume.started();
    assert.equal(s.guardA.isSuspended(operationId), false);
    if (change === 'renewed') {
      s.guardB.commitObservation({ operationId, route: 'handoff' });
    } else {
      s.guardB.beginResume({ operationId, route: 'challenge' }).taken();
      assert.equal(s.readRow(operationId), null);
      s.guardB.commitObservation({ operationId, route: change === 'replaced on another route' ? 'challenge' : 'handoff' });
    }
    const saved = s.readRow(operationId), paused = s.guardA.isSuspended(operationId);
    resume.ended();
    resume.taken();
    assert.deepEqual([paused, s.readRow(operationId)], [true, saved]);
    s.guardA.beginResume({ operationId, route: 'protocol/recheck' }).taken();
    assert.equal(s.readRow(operationId), null);
  });
}
