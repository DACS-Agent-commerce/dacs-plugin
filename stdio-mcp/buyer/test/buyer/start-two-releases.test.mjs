// Two purchases whose releases were each cut off between the saved release and its end. After a restart each one is finished alone, in either
// order: the other keeps its rows, its amounts and its day. An open row of any other kind beside a cut-off release still holds it.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { BOTH, coded, NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR, settle, START } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs'), { createPurchaseJournal } = await import('../../src/journal.mjs');

const DECLINED = { start: 'approve', anchor: 'deny' }, REAL = { realReconciliation: true, realHistoryPort: true }, MINUTE = HOUR / 60;
/** The first purchase starts ten minutes before midnight and the second one ten minutes after it, so each is charged to a day of its own. */
const FIRST = START + 12 * HOUR - 10 * MINUTE, SECOND = FIRST + 20 * MINUTE, LATER = START + 48 * HOUR;
const DAYS = [FIRST, SECOND].map(at => new Date(at).toISOString().slice(0, 10)), LOCK = '.purchase-lock';

const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-two-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };
function copyOf(t, source) {
  const home = newHome(t);
  cpSync(source, home, { recursive: true, filter: path => !path.includes('/holders') });
  for (const entry of readdirSync(home, { recursive: true, withFileTypes: true })) if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
  return home;
}
/** Decline the order record of one purchase in a child that is killed at `killAt`, and remove the lock that it left, as BUYER.md says. */
async function cutOff(t, home, job) {
  const { signal, log } = await startChild(t, { home, answer: DECLINED, ...REAL, ...job }).ended;
  assert.equal(signal, 'SIGKILL', log);
  const file = join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK)));
  await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(file);
}
const ledgerFile = home => join(home, 'wallet.purchase-budget', 'spend-ledger.json'), json = file => JSON.parse(readFileSync(file, 'utf8'));
/** What the journal and the ledger hold of one purchase, with the total of the day that it is charged to. */
function savedOf(world, id) {
  const ledger = json(ledgerFile(world.home)), journal = json(world.journalFile), own = row => row.purchaseId === id, debits = ledger.keyedReservations.filter(own);
  return { debits, reservations: journal.reservations.filter(own), intents: journal.settlementIntents.filter(own), total: ledger.days[debits[0].day] };
}
const cleanup = id => createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
const idsOf = world => world.db.prepare('SELECT id FROM operations ORDER BY rowid').all().map(({ id }) => id);
const heldOf = ({ debits }) => debits.filter(({ released }) => !released).map(({ stage }) => stage).sort();
/** Both stages are free, each by one settlement of its own release, and the day of the purchase holds nothing any more. */
function assertFreedOnce(world, id, day) {
  const { debits, intents, total } = savedOf(world, id), closed = json(world.journalFile).approvals[id][1].closedRevision;
  assert.deepEqual(debits.map(({ stage, day, released, settlements }) => [stage, day, released, settlements.map(({ id }) => id)]).sort(),
    BOTH.map(stage => [stage, day, true, [`unsent:${stage}:${closed}`]]));
  assert.deepEqual([intents.map(({ state }) => state), total], [['done', 'done'], '0']);
}

test('two releases that were each cut off are finished one by one after a restart', async t => {
  const seed = newHome(t);
  // The first purchase stops with one stage free, and the second one, made after a restart, with both still held.
  await cutOff(t, seed, { startAt: FIRST, killAt: { name: 'ledger.settle', call: 1, when: 'after' } });
  await cutOff(t, seed, { startAt: SECOND, buy: { more: { newPurchase: true } }, killAt: { name: 'ledger.settle', call: 1, when: 'before' } });

  async function reopened(t, home = copyOf(t, seed)) {
    const world = await createStartWorld(t, { home, startAt: LATER, ...REAL }), ids = idsOf(world);
    assert.equal(ids.length, 2);
    return { world, ids };
  }

  for (const [name, order] of [['the earlier one first', [0, 1]], ['the later one first', [1, 0]]]) await t.test(name, async t => {
    const { world, ids } = await reopened(t), [one, other] = order.map(n => ids[n]), [oneDay, otherDay] = order.map(n => DAYS[n]);
    assert.deepEqual(ids.map(id => [heldOf(savedOf(world, id)), world.reconciliation.heldStep(id)]), [[['payment'], 'unmatched-reservation'], [BOTH, 'unmatched-reservation']]);
    assert.deepEqual(ids.map(id => savedOf(world, id).debits.map(({ day }) => day)), DAYS.map(day => [day, day]));

    const untouched = savedOf(world, other), ended = await cleanup(one);
    assert.deepEqual([ended.status, ended.diagnostics.reservation, world.reconciliation.heldStep(one)], ['cancelled', 'released', null]);
    assertFreedOnce(world, one, oneDay);
    assert.deepEqual([savedOf(world, other), world.reconciliation.heldStep(other)], [untouched, 'unmatched-reservation']);

    const finished = savedOf(world, one), last = await cleanup(other);
    assert.deepEqual([last.status, last.diagnostics.reservation, world.reconciliation.heldStep(other)], ['cancelled', 'released', null]);
    assertFreedOnce(world, other, otherDay);
    assert.deepEqual(savedOf(world, one), finished);
    assert.deepEqual([sentOf(world.effects()), world.pages.length, world.count('adapter.walletFor')], [NOTHING, 0, 0]);

    // One more process finds nothing left to free.
    const files = [world.journalFile, ledgerFile(world.home)], bytes = files.map(file => readFileSync(file, 'utf8'));
    await world.close();
    const { world: next } = await reopened(t, world.home);
    for (const id of ids) await cleanup(id);
    assert.deepEqual([ids.map(id => next.reconciliation.heldStep(id)), files.map(file => readFileSync(file, 'utf8'))], [[null, null], bytes]);
  });

  await t.test('both by one purchase call for their Listing', async t => {
    const { world, ids } = await reopened(t);
    // The new purchase itself goes no further than its first look at the Listing.
    world.on('host.getListing', () => { throw coded('directory_unavailable'); });
    await world.buy(undefined, { newPurchase: true });
    assert.deepEqual([ids.map(id => world.reconciliation.heldStep(id)), idsOf(world)], [[null, null], ids]);
    ids.forEach((id, n) => assertFreedOnce(world, id, DAYS[n]));
  });

  // The other purchase has an open row that is not what a release of an unsent Start saves. Each case changes one thing of such a row.
  for (const [name, change] of [
    ['a settlement of another kind', row => { row.intentId = row.settlementId = 'another-settlement'; }],
    ['only its settlement ID is one of a release', row => { row.intentId = 'another-intent'; }],
    ['only its intent ID is one of a release', row => { row.settlementId = 'another-settlement'; }],
    ['its IDs name the other stage', row => { row.intentId = row.settlementId = row.settlementId.replace(':anchor:', ':payment:'); }],
    ['its IDs name no close of an approval', row => { row.intentId = row.settlementId = 'unsent:anchor:'; }],
    ['it keeps an amount of the network fee', row => { row.retained.networkFeeOs = '1'; }],
    ['it keeps an amount of the price', row => { row.retained.priceOs = '1'; }],
    ['it keeps an amount of the storage fee', row => { row.retained.storageFeeOs = '1'; }],
    ['it does not release its stage', row => { row.release = false; }],
    ['its key is one of another purchase', (row, one) => { row.key = JSON.stringify([one, row.stage]); }],
  ]) await t.test(`an open row beside it holds the release: ${name}`, async t => {
    const home = copyOf(t, seed), file = join(home, readdirSync(home, { recursive: true }).find(path => path.endsWith('.purchases.json'))), document = json(file);
    const [one, other] = [...new Set(document.settlementIntents.map(({ purchaseId }) => purchaseId))];
    change(document.settlementIntents.find(({ purchaseId, stage }) => purchaseId === other && stage === 'anchor'), one);
    writeFileSync(file, JSON.stringify(document));
    const { world } = await reopened(t, home), files = [file, ledgerFile(home)], bytes = files.map(path => readFileSync(path, 'utf8'));
    const { code, error } = await settle(cleanup(one));
    assert.deepEqual([code, error?.step, files.map(path => readFileSync(path, 'utf8'))], ['purchase_reconciliation_incomplete', 'unmatched-reservation', bytes]);
    assert.deepEqual([heldOf(savedOf(world, one)), heldOf(savedOf(world, other))], [['payment'], BOTH]);
  });
});
