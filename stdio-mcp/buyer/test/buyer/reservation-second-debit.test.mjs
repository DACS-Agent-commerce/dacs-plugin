// A Start that reserves its two amounts one after the other, through the real server, factory, journal and ledger. The stop is asked again right
// before each debit. When only the first amount was reserved, the end of the purchase frees it once, on the proof that its order record was never
// claimed, and a restart between any two steps of that leads to the same end.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createPurchaseJournal } from '../../src/journal.mjs';
import { createReservationLane } from '../../src/reservation-lane.mjs';
import { createFactoryWorld, DEM } from '../helpers/factory-world.mjs';
import { order } from './wallet-worker.mjs';

const { SpendLedger } = await import('../../dist/spend.js');
const STOP = 'STOP in the state folder', NONE = { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n };
const isPayment = key => JSON.parse(key)[1] === 'payment';

async function open(t, answer = () => 'approve') {
  const realNow = performance.now.bind(performance);
  let shift = 0;
  // The world and the approval guard both follow this clock.
  t.mock.method(performance, 'now', () => realNow() + shift);
  const w = await createFactoryWorld(t, { answer }), journal = () => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
  return { w, journal,
    /** Moves the clock one second past the end of the purchase's time. */
    passEnd(id) {
      const db = new DatabaseSync(`${w.keystorePath}.purchases.sqlite`, { readOnly: true });
      try { shift += Date.parse(db.prepare('SELECT expires_at FROM operations WHERE id = ?').get(id).expires_at) + 1_000 - w.clock.now(); } finally { db.close(); }
    },
    files: () => [`${w.keystorePath}.purchases.json`, `${w.keystorePath}.purchase-budget/spend-ledger.json`].map(path => readFileSync(path, 'utf8')),
    rows: () => journal().reservations.map(({ stage, state, code }) => [stage, state, code]),
    amounts: () => w.reserved().map(({ stage, released, remaining, settlements }) => [stage, released, remaining, settlements.length]),
    /** Runs `work` with the tools of a server that starts on these files and closes again. */
    async serve(work) { const call = await w.serverTools(); try { return await work(call); } finally { await w.closeServer(); } } };
}
/** Run `then` right before or after the ledger call `name`, the first time that `when` holds. */
function at(t, name, when, then, { after = false } = {}) {
  const original = SpendLedger.prototype[name];
  let isDone = false;
  const mocked = t.mock.method(SpendLedger.prototype, name, function (...args) {
    const isNow = !isDone && when(...args);
    if (isNow) isDone = true;
    if (isNow && !after) then();
    const result = Reflect.apply(original, this, args);
    if (isNow && after) then();
    return result;
  });
  return () => mocked.mock.restore();
}
const sharedLedger = w => new SpendLedger(w.stateDir, 10_000n * DEM, () => new Date(w.clock.now()));
/** Another program of the same wallet that spends all but 10 DEM of what is left of the shared daily limit. */
function fillLimit(w) {
  sharedLedger(w).setUserLimit(45n * DEM);
  sharedLedger(w).reserve({ ...NONE, priceOs: 15n * DEM }, 'other');
}

test('a stop that appears before the first debit reserves nothing', async t => {
  const { w, rows, amounts, serve } = await open(t), undo = at(t, 'checkDebitLock', () => true, () => w.raise(STOP), { after: true });
  const { structuredContent } = await serve(call => call('dacs_buy', w.request));
  undo();
  assert.equal(structuredContent.code ?? structuredContent.outcome?.code, 'writes_stopped');
  assert.deepEqual([rows(), amounts()], [[['anchor', 'closed-refused', 'writes_stopped'], ['payment', 'closed-refused', 'writes_stopped']], []]);
  assert.deepEqual([w.sigs.transactions, w.node.broadcasts], [0, 0]);
});

test('a stop before two debits that are saved already, but not linked yet, leaves both as they are, and a later try links them', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'second-debit-')), keystorePath = join(dir, 'wallet'), clock = () => new Date(0);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(keystorePath, 'fixture');
  let isStopped = false;
  const ledger = new SpendLedger(dir, 1_000n * DEM, clock), journal = createPurchaseJournal({ keystorePath }), lane = createReservationLane({ ledger, journal, clock, stopCheck: () => isStopped });
  await journal.open();
  const reserve = () => journal.withLock(owner => lane.reserveForPurchase(owner, order)), state = async () => [(await journal.read()).reservations, ledger.keyedAll()];
  const undo = at(t, 'reserveKeyed', isPayment, () => { throw Object.assign(new Error('cut'), { code: 'cut' }); }, { after: true });
  await assert.rejects(reserve(), { code: 'cut' });
  undo();
  const before = await state();
  assert.deepEqual([before[0].map(row => row.state), before[1].length], [['open', 'open'], 2]);
  isStopped = true;
  await assert.rejects(reserve(), { code: 'writes_stopped' });
  assert.deepEqual(await state(), before);
  isStopped = false;
  await reserve();
  const [rows, records] = await state();
  assert.deepEqual([rows.map(row => row.state), records], [['linked', 'linked'], before[1]]);
});

const REFUSALS = {
  'a stop': { code: 'writes_stopped', cut: (t, w) => at(t, 'reserveKeyed', key => !isPayment(key), () => w.raise(STOP), { after: true }) },
  'the daily limit': { code: 'purchase_budget_cap_exceeded', cut: (t, w) => at(t, 'reserveKeyed', isPayment, () => fillLimit(w)) },
};
for (const [name, { code, cut }] of Object.entries(REFUSALS)) {
  test(`${name} before the second debit reserves no second amount, and the first one is freed once when the purchase ends, also after a restart`, async t => {
    const { w, journal, files, rows, amounts, passEnd, serve } = await open(t, ({ number }) => number > 1 ? 'deny' : 'approve'), undo = cut(t, w);
    const { structuredContent } = await serve(call => call('dacs_buy', w.request)), [id] = Object.keys(journal().approvals);
    undo();
    w.clear(STOP);
    assert.equal(structuredContent.code ?? structuredContent.outcome?.code, code);
    assert.deepEqual([rows(), amounts().map(([stage, released]) => [stage, released])], [[['anchor', 'open', undefined], ['payment', 'closed-refused', code]], [['anchor', false]]]);
    passEnd(id);
    await serve(call => call('dacs_buy', { purchaseId: id }));
    const { approvals: { [id]: { 1: { closed, closedRevision } } }, settlementIntents, reservations: [anchor] } = journal();
    assert.deepEqual([closed, amounts()], [true, [['anchor', true, NONE, 1]]]);
    assert.deepEqual(settlementIntents.map(({ stage, state, settlementId }) => [stage, state, settlementId]), [['anchor', 'done', `unsent:anchor:${closedRevision}`]]);
    assert.deepEqual([anchor.state, anchor.binding.operationId, rows()[1]], ['linked', id, ['payment', 'closed-refused', code]]);
    // A later start changes nothing, holds nothing, and lets a new purchase ask.
    const before = files();
    await serve(async call => { await call('dacs_buy', { purchaseId: id }); await call('dacs_purchase_status', { purchaseId: id }); });
    assert.deepEqual(files(), before);
    sharedLedger(w).setUserLimit(1_000n * DEM);
    const links = w.links.length;
    const next = await serve(call => call('dacs_buy', { ...w.request, new_purchase: true }));
    assert.deepEqual([w.links.length, next.structuredContent.code ?? next.structuredContent.outcome?.code], [links + 1, 'approval_declined']);
    assert.deepEqual([w.sigs.transactions, w.node.broadcasts], [0, 0]);
  });
}

for (const [name, after] of [['before the ledger took it', false], ['after the ledger took it', true]]) {
  test(`a release of the first amount that stops ${name} is finished once by the next start`, async t => {
    const { w, journal, amounts, passEnd, files, serve } = await open(t), undoStop = REFUSALS['a stop'].cut(t, w);
    await serve(call => call('dacs_buy', w.request));
    undoStop();
    w.clear(STOP);
    const [id] = Object.keys(journal().approvals), undo = at(t, 'settle', () => true, () => { throw Object.assign(new Error('cut'), { code: 'cut' }); }, { after });
    passEnd(id);
    await serve(call => call('dacs_buy', { purchaseId: id }));
    undo();
    assert.deepEqual([journal().settlementIntents.map(({ stage, state }) => [stage, state]), amounts().map(([stage, released]) => [stage, released])], [[['anchor', 'open']], [['anchor', after]]]);
    await serve(call => call('dacs_buy', { purchaseId: id }));
    assert.deepEqual([journal().settlementIntents.map(({ stage, state }) => [stage, state]), amounts()], [[['anchor', 'done']], [['anchor', true, NONE, 1]]]);
    const before = files();
    await serve(call => call('dacs_buy', { purchaseId: id }));
    assert.deepEqual(files(), before);
  });
}
