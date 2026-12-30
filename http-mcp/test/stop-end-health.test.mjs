// What /health says about a stop that has ended: which saved pauses count, and that reading it changes no row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOSED_PURCHASE_STATUSES } from '../src/portal/agreement-create-delivery.mjs';
import { isRecoveryTerminal } from '../src/sdk/purchase-recovery.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';

const AT = '2026-12-01T10:00:00.000Z', LATER = '2026-12-02T10:00:00.000Z';
const PROTOCOL = { protocol: { profile: 'test' } };
const DONE = { protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true } } };

function seed(db, id, { status = 'agreement_pending', terms = PROTOCOL, state = {} } = {}) {
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(`acct-${id}`, 'https://auth.example', `sub-${id}`, AT);
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at)
    VALUES (?, ?, 'purchase', ?, 'req', ?, ?, '0000', ?, ?, ?, ?, ?)`).run(id, `acct-${id}`, `key-${id}`, status, JSON.stringify(terms), JSON.stringify(state), `tok-${id}`, AT, AT, AT);
}

// Two servers on one database, each with a data folder and a stop of its own.
function world(t) {
  const root = mkdtempSync(join(tmpdir(), 'dacs-stop-end-'));
  const path = join(root, 'state.sqlite'), opened = [];
  t.after(() => { for (const db of opened) db.close(); rmSync(root, { recursive: true, force: true }); });
  return {
    server({ at = AT, dataDir = root } = {}) {
      const db = openDatabase(path), stop = { on: false };
      opened.push(db);
      return { db, stop, dataDir, guard: createStopGuard({ stopped: () => stop.on, db, dataDir, now: () => Date.parse(at) }) };
    },
    root,
  };
}
const rowsOf = (db) => db.prepare('SELECT * FROM stop_suspensions ORDER BY operation_id').all().map((row) => ({ ...row }));

test('a stop that has ended is shown with the oldest pause of an unfinished purchase, and as ended once none is left', (t) => {
  const { db, stop, guard } = world(t).server();
  seed(db, 'done', { status: 'cancelled' });
  seed(db, 'open');
  stop.on = true;
  guard.start();
  assert.deepEqual(rowsOf(db).map(({ operation_id: id }) => id), ['*', 'done', 'open']);
  db.prepare('UPDATE stop_suspensions SET observed_at = ? WHERE operation_id = ?').run(LATER, 'open');
  assert.deepEqual(guard.status(), { writes: 'stopped', suspension: { acknowledged: true, since: AT, purchases: 1 } }, 'the general row counts while the stop is on');

  stop.on = false;
  const before = rowsOf(db);
  assert.deepEqual(guard.status(), { writes: 'open', suspension: { acknowledged: true, since: LATER, purchases: 1 } });
  assert.deepEqual(rowsOf(db), before, 'reading the status changes no row');
  assert.throws(() => guard.afterAuthorization({ operationId: 'open', automatic: true }), { code: 'writes_suspended' });
  assert.throws(() => guard.afterAuthorization({ operationId: 'done', automatic: true }), { code: 'writes_suspended' }, 'a finished purchase keeps its own pause');

  guard.beginResume({ operationId: 'open', route: 'protocol/recheck' }).taken();
  assert.deepEqual(guard.status(), { writes: 'open', suspension: { acknowledged: true, since: null, purchases: 0 } });
  assert.deepEqual(rowsOf(db).map(({ operation_id: id }) => id), ['*', 'done']);
});

test('every closed status and a completed purchase whose copy was read back count as finished, and every other one does not', (t) => {
  const { db, guard } = world(t).server();
  const cases = [
    ...[...CLOSED_PURCHASE_STATUSES].map((status) => [status, { status }]),
    ...['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain'].map((status) => [status, { status }]),
    ['completed-read-back', { status: 'settled_verified', state: DONE }],
    ['completed-not-read-back', { status: 'settled_verified', state: { protocol: { stage: 'completed', bundle: {} } } }],
    ['delivered', { status: 'settled_verified', state: { protocol: { stage: 'delivered', bundle: { buyerCopyReadBack: true } } } }],
    ['completed-while-uncertain', { status: 'payment_uncertain', state: DONE }],
  ];
  for (const [id, purchase] of cases) {
    seed(db, id, purchase);
    guard.commitObservation({ operationId: id });
    const { status, terms = PROTOCOL, state = {} } = purchase;
    // A cancelled purchase can still have a retained request to read. Nothing of it waits for the end of a stop.
    const finished = status === 'cancelled' || isRecoveryTerminal({ status, terms, state });
    assert.equal(guard.status({ shownAs: ({ status: read }) => ({ status: read }) }).suspension.purchases, finished ? 0 : 1, id);
    db.prepare('DELETE FROM stop_suspensions').run();
  }
});

test('a purchase that ran out counts as unfinished while nobody can say how it ended', (t) => {
  const { db, guard } = world(t).server();
  seed(db, 'over', { status: 'expired' });
  guard.commitObservation({ operationId: 'over' });
  const unfinished = { writes: 'open', suspension: { acknowledged: true, since: AT, purchases: 1 } };
  // A server with purchases off has nobody to ask.
  assert.deepEqual(guard.status(), unfinished);
  assert.deepEqual(guard.status({ shownAs: () => null }), unfinished);
  assert.deepEqual(guard.status({ shownAs: () => ({ status: 'expired' }) }).suspension, { acknowledged: true, since: null, purchases: 0 });
});

test('one status looks at no more than 50 purchases that may have run out, the longest paused first, counts the rest as unfinished and writes nothing', (t) => {
  const { db, guard } = world(t).server(), at = (i) => new Date(Date.parse(AT) + i * 1000).toISOString();
  const insert = db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')");
  for (let i = 0; i < 53; i++) {
    seed(db, `p${i}`, { status: ['expired', 'agreement_pending', 'awaiting_approval'][i % 3] });
    insert.run(`p${i}`, at(i));
  }
  // A purchase whose saved status says enough takes no look.
  seed(db, 'paid', { status: 'payment_handoff' });
  insert.run('paid', at(100));
  const asked = [], shownAs = ({ operationId }) => { asked.push(operationId); return { status: 'expired' }; };
  db.exec('PRAGMA query_only = ON');
  assert.deepEqual(guard.status({ shownAs }), { writes: 'open', suspension: { acknowledged: true, since: at(50), purchases: 4 } });
  assert.deepEqual(asked, Array.from({ length: 50 }, (_, i) => `p${i}`));
});

test('purchases found finished are not asked about again, so 120 abandoned purchases leave an open one visible at any place until it ends', (t) => {
  for (const place of [0, 60, 120]) {
    const { db, guard } = world(t).server(), at = (i) => new Date(Date.parse(AT) + i * 1000).toISOString();
    const insert = db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')");
    let open = true;
    for (let i = 0; i <= 120; i++) {
      const id = i === place ? 'open' : `abandoned-${i < place ? i : i - 1}`;
      seed(db, id, { status: i === place ? 'agreement_pending' : ['expired', 'agreement_pending', 'awaiting_approval'][i % 3] });
      insert.run(id, at(i));
    }
    const calls = [];
    const shownAs = ({ operationId }) => {
      calls.push(operationId);
      return { status: operationId === 'open' && open ? 'agreement_pending' : 'expired' };
    };
    const askedEver = new Set();
    let last;
    for (let round = 0; round < 5; round++) {
      calls.length = 0;
      last = guard.status({ shownAs });
      assert.ok(calls.length <= 50, `place ${place} round ${round}: asked ${calls.length}`);
      for (const id of calls) {
        if (id !== 'open') {
          assert.equal(askedEver.has(id), false, `place ${place} round ${round}: re-asked finished ${id}`);
          askedEver.add(id);
        }
      }
      assert.ok(last.suspension.since !== null, `place ${place} round ${round}: since must stay set while open`);
      assert.ok(last.suspension.purchases >= 1, `place ${place} round ${round}`);
    }
    assert.deepEqual(last, { writes: 'open', suspension: { acknowledged: true, since: at(place), purchases: 1 } }, `place ${place}`);
    assert.equal(askedEver.size, 120, `place ${place}`);

    // Once the open purchase ends, since becomes null and finished purchases stay skipped.
    open = false;
    calls.length = 0;
    assert.deepEqual(guard.status({ shownAs }), { writes: 'open', suspension: { acknowledged: true, since: null, purchases: 0 } }, `place ${place} ended`);
    assert.deepEqual(calls, ['open'], `place ${place} ended`);

    calls.length = 0;
    assert.deepEqual(guard.status({ shownAs }), { writes: 'open', suspension: { acknowledged: true, since: null, purchases: 0 } }, `place ${place} settled`);
    assert.deepEqual(calls, [], `place ${place} settled`);
  }
});

test('a finished purchase is checked again when its pause is renewed or its saved row changes', (t) => {
  const { db, guard } = world(t).server();
  seed(db, 'p', { status: 'agreement_pending' });
  guard.commitObservation({ operationId: 'p' });
  const asked = [];
  let ended = true;
  const shownAs = ({ operationId }) => { asked.push(operationId); return { status: ended ? 'expired' : 'agreement_pending' }; };
  assert.deepEqual(guard.status({ shownAs }).suspension, { acknowledged: true, since: null, purchases: 0 });
  assert.deepEqual(asked, ['p']);
  assert.deepEqual(guard.status({ shownAs }).suspension, { acknowledged: true, since: null, purchases: 0 });
  assert.deepEqual(asked, ['p']);

  // Renewed pause row invalidates the remembered entry.
  ended = false;
  db.prepare('UPDATE stop_suspensions SET observed_at = ? WHERE operation_id = ?').run(LATER, 'p');
  assert.deepEqual(guard.status({ shownAs }).suspension, { acknowledged: true, since: LATER, purchases: 1 });
  assert.deepEqual(asked, ['p', 'p']);

  // Ending it again caches it, then updating operations.updated_at invalidates it.
  ended = true;
  assert.deepEqual(guard.status({ shownAs }).suspension, { acknowledged: true, since: null, purchases: 0 });
  db.prepare('UPDATE operations SET updated_at = ? WHERE id = ?').run(LATER, 'p');
  assert.deepEqual(guard.status({ shownAs }).suspension, { acknowledged: true, since: null, purchases: 0 });
  assert.equal(asked.length, 4);
});

test('with more purchases that ran out than one status asks about, the last one is reached whatever their number', (t) => {
  const { db, guard } = world(t).server(), many = 1200;
  db.exec('BEGIN');
  for (let i = 0; i < many; i++) seed(db, `run-out-${String(i).padStart(4, '0')}`);
  const pause = db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'TEST')");
  for (let i = 0; i < many; i++) pause.run(`run-out-${String(i).padStart(4, '0')}`, AT);
  db.exec('COMMIT');
  let asked = 0;
  const shownAs = () => { asked++; return { status: 'expired' }; };
  for (let left = many; left > 0; left -= 50) {
    const before = asked;
    assert.equal(guard.status({ shownAs }).suspension.purchases, Math.max(left - 50, 0));
    assert.ok(asked - before <= 50);
  }
  for (let i = 0; i < 3; i++) assert.deepEqual(guard.status({ shownAs }).suspension, { acknowledged: true, since: null, purchases: 0 });
  assert.equal(asked, many);
});

test('a purchase is asked about again after its pause was gone, and after the clock has gone back', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dacs-stop-clock-')), db = openDatabase(join(root, 'state.sqlite'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const real = Date.now();
  let at = real, ended = true, asked = 0;
  const guard = createStopGuard({ stopped: () => false, db, dataDir: root, now: () => at }), shownAs = () => { asked++; return { status: ended ? 'expired' : 'agreement_pending' }; };
  seed(db, 'p');
  const row = ['p', AT, 'stopped', 'TEST'], pause = db.prepare('INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, ?, ?)');
  pause.run(...row);
  const counted = () => guard.status({ shownAs }).suspension.purchases;
  assert.deepEqual([counted(), counted(), asked], [0, 0, 1]);
  db.prepare('DELETE FROM stop_suspensions').run();
  assert.equal(counted(), 0);
  pause.run(...row);
  ended = false;
  assert.deepEqual([counted(), asked], [1, 2]);
  ended = true;
  at = real + 86_400_000;
  assert.deepEqual([counted(), counted(), asked], [0, 0, 3]);
  at = real;
  ended = false;
  assert.deepEqual([counted(), asked], [1, 4]);
});

test('a paid purchase without protocol steps counts as finished, and one whose saved text cannot be read does not', (t) => {
  const { db, guard } = world(t).server();
  seed(db, 'plain', { status: 'settled_verified', terms: {} });
  guard.commitObservation({ operationId: 'plain' });
  assert.equal(guard.status().suspension.purchases, 0);
  // The pending delivery index reads state as JSON before the damaged row can be stored.
  db.exec('DROP INDEX operations_pending_delivery');
  for (const [i, column] of ['state', 'terms'].entries()) {
    seed(db, column, { status: 'settled_verified', state: DONE });
    db.prepare(`UPDATE operations SET ${column} = '{' WHERE id = ?`).run(column);
    guard.commitObservation({ operationId: column });
    assert.deepEqual(guard.status().suspension, { acknowledged: true, since: AT, purchases: i + 1 }, column);
  }
});

test('a purchase that ran out counts by how the page shows it: ended is finished, an unknown outcome or a failed read is not', (t) => {
  const { db, guard } = world(t).server();
  for (const [id, status] of [['over', 'expired'], ['late', 'agreement_pending'], ['unapproved', 'awaiting_approval'], ['unknown', 'expired'], ['unclear', 'expired'], ['failing', 'expired']]) {
    seed(db, id, { status });
    guard.commitObservation({ operationId: id });
  }
  const asked = [];
  const shownAs = ({ accountId, operationId, status }) => {
    asked.push([accountId, operationId, status]);
    if (operationId === 'failing') throw new Error('unreadable');
    if (operationId === 'unclear') return { status: 'expired', outcomeUnknown: true };
    return operationId === 'unknown' ? { status: 'agreement_pending', outcomeUnknown: true } : { status: 'expired' };
  };
  assert.equal(guard.status({ shownAs }).suspension.purchases, 3);
  assert.deepEqual(asked.sort(), [['acct-failing', 'failing', 'expired'], ['acct-late', 'late', 'agreement_pending'], ['acct-over', 'over', 'expired'], ['acct-unapproved', 'unapproved', 'awaiting_approval'], ['acct-unclear', 'unclear', 'expired'], ['acct-unknown', 'unknown', 'expired']]);
});

test('a second server that starts without a stop removes the general row while the first server keeps its in-memory stop', (t) => {
  const w = world(t);
  const first = w.server({ dataDir: join(w.root, 'missing') });
  first.stop.on = true;
  first.guard.start();
  seed(first.db, 'held');
  // The first server can save neither the pause nor its marker, so only its own memory holds this stop.
  first.db.exec('PRAGMA query_only = ON');
  assert.throws(() => first.guard.afterAuthorization({ operationId: 'held' }), { code: 'writes_stopped' });
  first.stop.on = false;

  const second = w.server({ at: LATER }), before = rowsOf(second.db);
  assert.deepEqual(before.map(({ operation_id: id, cause }) => [id, cause]), [['*', 'stopped_at_start']]);
  second.guard.start();
  assert.deepEqual(rowsOf(second.db), []);
  assert.deepEqual(first.guard.status().writes, 'stopped');
  assert.equal(first.guard.status().suspension.acknowledged, false);
  assert.equal(first.guard.status().suspension.since, null);
  assert.throws(() => first.guard.afterAuthorization({ operationId: 'held' }), { code: 'writes_stopped' });
});

test('while the marker of an unsaved stop lies in the data folder the stop is not acknowledged, and the general row counts', (t) => {
  const w = world(t), { db, stop, guard } = w.server(), marker = join(w.root, 'KILL.unrecorded');
  const ended = { writes: 'open', suspension: { acknowledged: true, since: null, purchases: 0 } };
  assert.deepEqual(guard.status(), ended);
  // The marker can be another server's, which shares the data folder. No row was saved for its stop.
  writeFileSync(marker, '');
  assert.deepEqual(guard.status(), { writes: 'open', suspension: { acknowledged: false, since: null, purchases: 0 } });
  stop.on = true;
  assert.deepEqual(guard.status(), { writes: 'stopped', suspension: { acknowledged: false, since: null, purchases: 0 } });
  unlinkSync(marker);
  guard.start();
  stop.on = false;
  assert.deepEqual(guard.status(), ended);
  writeFileSync(marker, '');
  assert.deepEqual(guard.status(), { writes: 'open', suspension: { acknowledged: false, since: AT, purchases: 0 } });
  assert.equal(existsSync(marker), true);
  assert.equal(rowsOf(db).length, 1);
  unlinkSync(marker);
  assert.deepEqual(guard.status(), ended);
});

test('a server that can write neither the pause row nor the marker never reports acknowledged: true', (t) => {
  const w = world(t), missingDir = join(w.root, 'no-such-dir'), marker = join(missingDir, 'KILL.unrecorded');
  const { db, stop, guard } = w.server({ dataDir: missingDir });
  seed(db, 'open');
  stop.on = true;
  db.exec('PRAGMA query_only = ON');
  guard.start();
  assert.equal(existsSync(marker), false);
  assert.deepEqual(guard.status(), { writes: 'stopped', suspension: { acknowledged: false, since: null, purchases: 0 } });
  // Removing the stop file leaves unrecorded set in memory, so status stays unacknowledged even with no marker on disk.
  stop.on = false;
  assert.equal(existsSync(marker), false);
  assert.deepEqual(guard.status(), { writes: 'stopped', suspension: { acknowledged: false, since: null, purchases: 0 } });
  db.exec('PRAGMA query_only = OFF');
});

test('/health shows the end of a stop on a server with purchases on, and asks how the page shows a purchase that ran out', async (t) => {
  const w = await admittedSessionWorld(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const buyer = await w.linkBuyer(), kill = join(w.h.config.dataDir, 'KILL');
  const health = async () => { const body = await (await fetch(`${w.h.origin}/health`)).json(); return [body.writes, body.suspension]; };
  writeFileSync(kill, '');
  await w.restart();
  const started = w.h.app.db.prepare("SELECT observed_at FROM stop_suspensions WHERE operation_id = '*'").get().observed_at;
  assert.deepEqual(await health(), ['stopped', { acknowledged: true, since: started }]);
  unlinkSync(kill);
  await w.restart();
  assert.deepEqual(await health(), ['open', { acknowledged: true, since: null }]);

  const { prepared } = await w.openSession(buyer), { db } = w.h.app;
  db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(prepared.id, LATER);
  assert.deepEqual(await health(), ['open', { acknowledged: true, since: LATER }]);
  // Nobody saved its end yet. No wallet was given its request, so the page shows it as expired.
  db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', prepared.id);
  assert.deepEqual(await health(), ['open', { acknowledged: true, since: null }]);
  assert.equal(db.prepare('SELECT status FROM operations WHERE id = ?').get(prepared.id).status, 'agreement_pending');
  assert.ok(db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ?').get(prepared.id), 'its own pause stays');

  const marker = join(w.h.config.dataDir, 'KILL.unrecorded');
  writeFileSync(marker, '');
  db.exec('PRAGMA query_only = ON');
  assert.equal((await health())[1].acknowledged, false, 'read without a write');
  db.exec('PRAGMA query_only = OFF');
  unlinkSync(marker);
  assert.deepEqual(await health(), ['open', { acknowledged: true, since: null }]);
});
