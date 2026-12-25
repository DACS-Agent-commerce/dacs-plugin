// A Start whose order-record page was declined, in a process that stops after each saved step of its ending. What follows runs in a second
// process over the same files: both reserved stages are still held or already free, and in the end each one is freed once.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { BOTH, NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs'), { createPurchaseJournal } = await import('../../src/journal.mjs');

const DECLINED = { start: 'approve', anchor: 'deny' }, REAL = { realReconciliation: true, realHistoryPort: true };
/** Decline the order record in a child that is killed at `killAt`, and remove the lock that it left, as BUYER.md says. */
async function stoppedAt(t, killAt) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-declined-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { signal, log } = await startChild(t, { home, answer: DECLINED, killAt }).ended, LOCK = '.purchase-lock';
  assert.equal(signal, 'SIGKILL', log);
  const lock = readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK)), file = lock && join(home, lock);
  if (file) {
    await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
    rmSync(file);
  }
  return home;
}
const ledgerOf = home => JSON.parse(readFileSync(join(home, 'wallet.purchase-budget', 'spend-ledger.json'), 'utf8')).keyedReservations;
const heldIn = rows => rows.filter(({ settlements }) => !settlements.some(({ released }) => released)).map(({ stage }) => stage).sort();

test('a declined Start that stops after any saved step of its ending frees each reserved stage once in a second process', async t => {
  // `held` is what the ledger still holds at the stop. `isOpen` says that a release is left half done, which holds the purchase until it is finished.
  for (const [name, killAt, held, isOpen] of [
    ['after the purchase is cancelled', { name: 'service.cancel', when: 'after' }, BOTH, false],
    ['after its plan is retired', { name: 'service.retireUnsentAgreementPlan', when: 'after' }, BOTH, false],
    ['after Approval 1 is closed', { name: 'guard.closeBinding', when: 'after' }, BOTH, false],
    ['after the release is saved and before the ledger frees a stage', { name: 'ledger.settle', call: 1, when: 'before' }, BOTH, true],
    ['after the ledger freed the first stage', { name: 'ledger.settle', call: 1, when: 'after' }, ['payment'], true],
    ['after the ledger freed the second stage', { name: 'ledger.settle', call: 2, when: 'after' }, [], true],
    ['after the release is done', { name: 'lane.releaseUnsentStart', when: 'after' }, [], false],
  ]) await t.test(name, async t => {
    const home = await stoppedAt(t, killAt);
    assert.deepEqual(heldIn(ledgerOf(home)), held);
    const world = await createStartWorld(t, { home, startAt: START + 25 * HOUR, ...REAL }), { id } = world.newest(), read = async () => (await world.saved(id)).debits;
    assert.equal(world.reconciliation.heldStep(id), isOpen ? 'unmatched-reservation' : null);
    // The start alone frees nothing twice.
    assert.ok((await read()).every(({ settlements }) => settlements.length <= 1));
    const cleanup = () => createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' }), ended = await cleanup(), saved = await world.saved(id);
    assert.deepEqual([ended.status, ended.diagnostics.reservation, saved.held, saved.approval1.closed, world.reconciliation.heldStep(id)], ['cancelled', 'released', [], true, null]);
    assert.deepEqual(saved.debits.map(({ stage, released, settlements }) => [stage, released, settlements.length]).sort(), [['anchor', true, 1], ['payment', true, 1]]);
    assert.deepEqual([sentOf(world.effects()), world.pages.length, world.count('adapter.walletFor')], [NOTHING, 0, 0]);
    // A repeat, and one more process, find nothing left to free.
    const journal = readFileSync(world.journalFile, 'utf8');
    await cleanup();
    assert.deepEqual([await read(), readFileSync(world.journalFile, 'utf8')], [saved.debits, journal]);
    await world.close();
    const last = await createStartWorld(t, { home, startAt: START + 26 * HOUR, ...REAL });
    assert.deepEqual([(await last.saved(id)).debits, last.reconciliation.heldStep(id)], [saved.debits, null]);
  });
});
