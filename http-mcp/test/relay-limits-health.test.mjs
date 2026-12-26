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

test('the health route of the enabled app keeps its value between two reads of the journal', async t => {
  const { h } = await admittedSessionWorld(t), { clientJournal } = h.app.services, now = performance.now.bind(performance);
  const rows = async () => {
    const answer = await fetch(`${h.origin}/health`);
    assert.equal(answer.status, 200);
    const { walletJournal } = (await answer.json()).dependencies;
    // Nothing of it tells how many purchases are open.
    assert.deepEqual(Object.keys(walletJournal).sort(), ['history', 'maxRecords', 'maxTotalBytes', 'native', 'percent', 'status', 'warnAtPercent', 'warning']);
    return walletJournal.history.rows;
  };
  let ahead = 0;
  t.mock.method(performance, 'now', () => now() + ahead);
  const before = await rows();
  await clientJournal.put('eb/health/1/p1/signed', { v: 'x' });
  assert.equal(await rows(), before);
  // Far behind the spacing of any read of this small journal.
  ahead = 10 * 60_000;
  assert.equal(await rows(), before + 1);
});
