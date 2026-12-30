// A STOP or a KILL file that appears while a purchase call waits for the wallet lock, through the real server and the real purchase factory over a
// scripted node, Directory and seller. The purchase is a Start whose order record nobody answered and whose time is over.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFactoryWorld, observed } from '../helpers/factory-world.mjs';

const { unclaimedText } = await import('../helpers/start-answers.mjs');
const journalOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
/** All that is saved of every purchase: both amounts, the approvals and the client's rows with their history. */
function savedOf(w) {
  const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
  try { return { amounts: w.reserved(), journal: journalOf(w), rows: ['operations', 'operation_events'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()) }; } finally { db.close(); }
}
const releasedOf = w => w.reserved().map(({ stage, released, settlements }) => [stage, released, settlements.length]).sort();
const FORMS = { 'the same order again': (w, call) => call('dacs_buy', w.request), 'a call with the ID': (w, call, id) => call('dacs_buy', { purchaseId: id }) };
const nextTurns = async count => { for (let turn = 0; turn < count; turn++) await new Promise(resolve => setImmediate(resolve)); };

for (const [name, ask] of Object.entries(FORMS)) test(`${name}: a stop that appears while it waits for the lock ends and frees nothing, and the same call after the stop ends the purchase once`, async t => {
  const realNow = performance.now.bind(performance);
  let shift = 0, waiting = 0;
  // The world and the approval guard both follow this clock.
  t.mock.method(performance, 'now', () => realNow() + shift);
  t.after(() => { delete observed.change.createBuyerAdapter; });
  observed.change.createBuyerAdapter = (real, given) => real({ ...given, journal: Object.freeze({ ...given.journal, withLock(...args) { waiting++; return given.journal.withLock(...args); } }) });
  let shown;
  const isShown = new Promise(resolve => { shown = resolve; });
  // Nobody answers the page of the order record, and the server closes while it is open.
  const w = await createFactoryWorld(t, { answer({ number }) { if (number === 1) return 'approve'; shown(); return 'none'; } }), first = await w.serverTools(), bought = first('dacs_buy', w.request).catch(() => {});
  await isShown;
  await w.closeServer();
  await bought;
  const [id] = Object.keys(journalOf(w).approvals), [row] = savedOf(w).rows[0], effects = w.effects();
  assert.deepEqual([row.status, releasedOf(w)], ['agreement_pending', [['anchor', false, 0], ['payment', false, 0]]]);

  const call = await w.serverTools();
  assert.equal((await call('dacs_buy', { purchaseId: id })).structuredContent.status, 'agreement_pending');
  shift += Date.parse(row.expires_at) - w.clock.now() + 1;
  const saved = savedOf(w), { journal } = await observed.calls.createKeystoreWalletActions.at(-1).made;
  for (const marker of ['STOP in the state folder', 'KILL beside the keystore']) {
    let leave;
    const held = journal.withLock(() => new Promise(resolve => { leave = resolve; })), before = waiting;
    const answer = ask(w, call, id);
    for (let turn = 0; waiting === before && turn < 20_000; turn++) await nextTurns(1);
    assert.equal(waiting, before + 1, 'the call waits for the lock');
    w.raise(marker);
    leave();
    await held;
    const { isError = false, structuredContent: { purchaseId, status, outcome, next, message } } = await answer;
    assert.deepEqual([isError, purchaseId, status, outcome, next, message], [false, id, 'agreement_pending', { class: 'held', code: 'writes_stopped', reason: 'kill', retry: 'none', transportInvoked: null }, 'none', unclaimedText(row.expires_at)], marker);
    assert.deepEqual(savedOf(w), saved, marker);
    // A call that begins during the stop is refused at once.
    assert.deepEqual((await ask(w, call, id)).structuredContent, { code: 'writes_stopped' });
    w.clear(marker);
  }
  const { structuredContent: { purchaseId, status } } = await ask(w, call, id), freed = savedOf(w);
  assert.deepEqual([purchaseId, status, releasedOf(w), freed.journal.approvals[id][1].closed], [id, 'expired', [['anchor', true, 1], ['payment', true, 1]], true]);
  await ask(w, call, id);
  assert.deepEqual(savedOf(w), freed);
  await w.closeServer();
  assert.deepEqual([w.links.length, w.effects()], [2, effects]);
});
