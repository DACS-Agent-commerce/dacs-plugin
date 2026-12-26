// What `/health` says of the wallet journal, and how often it reads it. A decision about a purchase reads the journal each time.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { deliveryWorld } = await import('./helpers/create-delivery-world.mjs');
const { saveRow } = await import('./helpers/more-buyers.mjs');
const { JOURNAL_HEALTH_MAX_AGE_MS, ROWS_PER_TX, checkJournalRoom, createJournalHealth, journalHealth } = await import('../src/wallet/relay-journal-room.mjs');

const ROOM = 100;

/** A journal double of `ROOM` rows a namespace that counts its reads, over a clock of the test. Each read takes `took` milliseconds. */
function counted(t) {
  const world = deliveryWorld({ seed: false }), state = { at: 1_000, took: 0, rows: 0, reads: 0, broken: false };
  t.after(() => world.close());
  t.mock.method(performance, 'now', () => state.at);
  const journal = { usage() {
    state.reads += 1; state.at += state.took;
    if (state.broken) throw new Error('unreadable');
    return { maxRecords: ROOM, maxTotalBytes: 1e9, rows: Array.from({ length: state.rows }, () => ({ bytes: 1, history: true })) };
  } };
  return { state, world, journal, room: () => checkJournalRoom({ journal, db: world.db }).ok, health: createJournalHealth({ journalOf: () => journal, db: world.db }) };
}

test('health reads the journal once in its time whatever is written, and a decision reads it each time', t => {
  const { state, room, health } = counted(t);
  assert.deepEqual([health().history.rows, state.reads], [0, 1]);
  state.rows = ROOM;
  for (let asked = 0; asked < 50; asked += 1) assert.equal(health().history.rows, 0);
  assert.equal(state.reads, 1);
  assert.deepEqual([room(), state.reads], [false, 2]);
  assert.deepEqual([room(), state.reads], [false, 3]);
  state.at += JOURNAL_HEALTH_MAX_AGE_MS - 1;
  assert.deepEqual([health().history.rows, state.reads], [0, 3]);
  state.at += 1;
  assert.deepEqual([health().history.rows, health().warning, state.reads], [ROOM, true, 4]);
});

test('after a long read health waits longer for the next one', t => {
  const { state, health } = counted(t);
  state.took = 4_000;
  health();
  state.at += 60_000;
  assert.deepEqual([health().history.rows, state.reads], [0, 1]);
  state.at += 20_000;
  health();
  assert.equal(state.reads, 2);
});

test('health reads a journal that cannot be read no more often, and says so', t => {
  const { state, health } = counted(t);
  state.broken = true;
  for (let asked = 0; asked < 5; asked += 1) assert.deepEqual([health().error, health().status, state.reads], ['unreadable', 'warning', 1]);
  state.broken = false;
  state.at += JOURNAL_HEALTH_MAX_AGE_MS;
  assert.deepEqual([health().error, health().status, state.reads], [undefined, 'ok', 2]);
});

test('the warning counts the room that open purchases still need, and the percentages count the rows that are there', t => {
  const { state, world, journal } = counted(t), health = () => { const { warning, status, percent, history } = journalHealth(journal, world.db, world.clock.now); return [warning, status, percent, history.percent]; };
  state.rows = 80 - ROWS_PER_TX;
  assert.deepEqual(health(), [false, 'ok', 74, 74]);
  world.db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-relay', 'wallet', 'acct-relay', ?)").run(new Date(world.clock.now()).toISOString());
  saveRow(world, 'open', { status: 'approved' });
  assert.deepEqual(health(), [true, 'warning', 74, 74]);
  const withRoom = { usage: () => ({ ...journal.usage(), maxRecords: 1000 }) };
  state.rows = 799 - ROWS_PER_TX;
  assert.equal(journalHealth(withRoom, world.db, world.clock.now).warning, false);
  state.rows += 1;
  assert.equal(journalHealth(withRoom, world.db, world.clock.now).warning, true);
  state.rows = 80 - ROWS_PER_TX;
  world.db.prepare("UPDATE operations SET status='cancelled' WHERE id='open'").run();
  assert.deepEqual(health(), [false, 'ok', 74, 74]);
});

test('health compares unrounded row and byte counts in each namespace and rounds the displayed usage', t => {
  const { world } = counted(t);
  for (const history of [true, false]) for (const unit of ['rows', 'bytes']) {
    for (const used of [799, 800]) {
      const rows = unit === 'rows' ? Array.from({ length: used }, () => ({ history, bytes: 1 })) : [{ history, bytes: used }];
      const journal = { usage: () => ({ maxRecords: 1000, maxTotalBytes: unit === 'rows' ? 100_000 : 1000, rows }) };
      const { percent, warning, status } = journalHealth(journal, world.db, world.clock.now);
      assert.deepEqual([percent, warning, status], [80, used === 800, used === 800 ? 'warning' : 'ok']);
    }
  }
});

test('the cached reader reports the measurements once at each warning change', t => {
  const { world, journal, state } = counted(t), changes = [];
  const health = createJournalHealth({ journalOf: () => journal, db: world.db, onWarningChange: value => changes.push(value) });
  const read = () => { state.at += JOURNAL_HEALTH_MAX_AGE_MS; return health(); };
  read();
  state.rows = 80;
  const full = read();
  health();
  read();
  state.rows = 79;
  const cleared = read();
  read();
  assert.equal(state.reads, 5);
  assert.deepEqual(changes, [full, cleared]);
  assert.deepEqual([full.maxRecords, full.maxTotalBytes, full.history.rows, full.history.bytes, full.history.freeRows,
    full.history.freeBytes, full.native.rows, full.native.freeRows], [ROOM, 1e9, 80, 80, 20, 1e9 - 80, 0, ROOM]);
  assert.deepEqual(full.reserved, { historyRows: 0, historyBytes: 0, nativeRows: 0, nativeBytes: 0 });
  state.broken = true;
  const unreadable = read();
  read();
  state.broken = false;
  assert.deepEqual(changes, [full, cleared, unreadable]);
  assert.equal(unreadable.error, 'unreadable');
  assert.deepEqual(read(), cleared);
  assert.deepEqual(changes, [full, cleared, unreadable, cleared]);
});

test('the health route keeps only the cached journal status, warning and percentage', async t => {
  const { h } = await admittedSessionWorld(t), { clientJournal } = h.app.services, now = performance.now.bind(performance);
  const usage = clientJournal.usage, reads = [];
  let ahead = 0, broken = false;
  t.mock.method(clientJournal, 'usage', describe => {
    if (broken) throw new Error('unreadable');
    const result = usage(describe);
    reads.push(result.rows.filter(row => row.history).length);
    return { ...result, maxRecords: 1 };
  });
  const health = async () => {
    const answer = await fetch(`${h.origin}/health`);
    assert.equal(answer.status, 200);
    return (await answer.json()).dependencies.walletJournal;
  };
  t.mock.method(performance, 'now', () => now() + ahead);
  const before = await health();
  assert.deepEqual(before, { status: 'ok', warning: false, percent: 0 });
  await clientJournal.put('eb/health/1/p1/signed', { v: 'x' });
  assert.deepEqual(await health(), before);
  assert.deepEqual(reads, [0]);
  ahead += 10 * 60_000;
  assert.deepEqual(await health(), { status: 'warning', warning: true, percent: 100 });
  assert.deepEqual(reads, [0, 1]);
  broken = true;
  ahead += 10 * 60_000;
  assert.deepEqual(await health(), { status: 'warning', warning: true, percent: null });
  ahead += 10 * 60_000;
  assert.deepEqual(await health(), { status: 'warning', warning: true, percent: null });
  const events = h.logs.map(line => JSON.parse(line)).filter(entry => entry.event === 'wallet_journal_warning');
  assert.equal(events.length, 2);
  assert.deepEqual(
    [events[0].status, events[0].warning, events[0].percent, events[0].error, events[0].warnAtPercent, events[0].maxRecords, events[0].history.rows, events[0].reserved.historyRows],
    ['warning', true, 100, undefined, 80, 1, 1, 0],
  );
  assert.deepEqual(Object.keys(events[0].native).sort(), ['bytes', 'freeBytes', 'freeRows', 'percent', 'rows']);
  assert.deepEqual(Object.keys(events[0].reserved).sort(), ['historyBytes', 'historyRows', 'nativeBytes', 'nativeRows']);
  assert.deepEqual(
    [events[1].status, events[1].warning, events[1].percent, events[1].error, events[1].warnAtPercent, events[1].history, events[1].native, events[1].reserved],
    ['warning', true, null, 'unreadable', 80, undefined, undefined, undefined],
  );
});

test('the cached reader reports an initial warning, reason changes, and isolates callback failures', t => {
  const { world, journal, state } = counted(t), changes = [];
  state.rows = 80;
  const health = createJournalHealth({ journalOf: () => journal, db: world.db, onWarningChange: value => changes.push(value) });
  const read = () => { state.at += JOURNAL_HEALTH_MAX_AGE_MS; return health(); };
  const initial = read();
  assert.deepEqual([initial.warning, changes.length], [true, 1]);
  state.broken = true;
  const unreadable = read();
  assert.deepEqual([unreadable.warning, unreadable.error, changes.length], [true, 'unreadable', 2]);
  read();
  assert.equal(changes.length, 2);
  state.broken = false;
  const fullAgain = read();
  assert.deepEqual([fullAgain.warning, fullAgain.error, changes.length], [true, undefined, 3]);
  const throwing = createJournalHealth({ journalOf: () => journal, db: world.db, onWarningChange() { throw new Error('sink failed'); } });
  const seen = throwing();
  assert.deepEqual([seen.status, seen.warning, seen.percent], ['warning', true, 80]);
  state.rows = 0;
  assert.equal(throwing().percent, 80);
});

test('the cached reader bases public warning on percent and sends reserved room to the callback', t => {
  const { world, journal, state } = counted(t), changes = [];
  const health = createJournalHealth({ journalOf: () => journal, db: world.db, now: world.clock.now, onWarningChange: value => changes.push(value) });
  const read = () => { state.at += JOURNAL_HEALTH_MAX_AGE_MS; return health(); };
  world.db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-relay', 'wallet', 'acct-relay', ?)").run(new Date(world.clock.now()).toISOString());
  saveRow(world, 'open', { status: 'approved' });
  state.rows = 80 - ROWS_PER_TX;
  const withReserve = read();
  assert.deepEqual([withReserve.status, withReserve.warning, withReserve.percent], ['ok', false, 74]);
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0].status, changes[0].warning, changes[0].percent, changes[0].reserved.historyRows], ['warning', true, 74, ROWS_PER_TX]);
  const rounded = { usage: () => ({ maxRecords: 1000, maxTotalBytes: 1e9, rows: Array.from({ length: 799 }, () => ({ bytes: 1, history: true })) }) };
  const roundedHealth = createJournalHealth({ journalOf: () => rounded, db: world.db, now: world.clock.now })();
  assert.deepEqual([roundedHealth.status, roundedHealth.warning, roundedHealth.percent], ['warning', true, 80]);
});
