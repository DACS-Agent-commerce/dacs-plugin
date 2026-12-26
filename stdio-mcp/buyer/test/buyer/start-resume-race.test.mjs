// Tests that two concurrent resumes of an unsent Start (or a half-released pair) in one or two processes finish the release once.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');

const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-race-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };
const copyDir = (t, src) => { const dir = newHome(t); cpSync(src, dir, { recursive: true, filter: path => !path.includes('/holders') }); return dir; };
async function unlockKilled(home) {
  const { createPurchaseJournal } = await import('../../src/journal.mjs'), LOCK = '.purchase-lock';
  const found = readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK));
  if (!found) return;
  const file = join(home, found);
  await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(file);
}

test('two resumes at once end one unsent Start once', async t => {
  const seed = newHome(t);
  const { signal, log } = await startChild(t, { home: seed, killAt: { name: 'service.agreementIdentity', when: 'before' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(seed);
  const probe = await createStartWorld(t, { home: seed, startAt: START + HOUR / 60, realReconciliation: true });
  const id = probe.newest().id, deadline = Date.parse(probe.newest().expiresAt);
  await probe.close();

  const half = copyDir(t, seed);
  const killed = await startChild(t, { home: half, startAt: deadline + 1000, realReconciliation: true, killAt: { name: 'ledger.settle', call: 1, when: 'after' }, resume: { stage: 'cleanup' } }).ended;
  assert.equal(killed.signal, 'SIGKILL', killed.log);
  await unlockKilled(half);

  await t.test('in one process both return the same ended operation with one release', async t => {
    const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: deadline + 1000, realReconciliation: true });
    const rs = createStartResume(lastStartResumeParts());
    const [a, b] = await Promise.all([rs({ purchaseId: id, operationId: id, stage: 'cleanup' }), rs({ purchaseId: id, operationId: id, stage: 'cleanup' })]);
    assert.deepEqual([a.status, b.status, a.id, b.id], ['expired', 'expired', id, id]);
    assert.deepEqual([w.readers.history(id).filter(({ type }) => type === 'expired').length, (await w.saved(id)).held], [1, []]);
    assert.ok((await w.saved(id)).debits.every(d => d.released && d.settlements.length === 1));
  });

  for (const [label, src] of [['unsent Start', seed], ['half-released pair', half]]) await t.test(`in two processes (${label})`, async t => {
    const home = copyDir(t, src);
    const loser = startChild(t, { home, startAt: deadline + 2000, realReconciliation: true, holdAt: { name: 'open' }, resume: { stage: 'cleanup' } });
    await loser.held;
    const winner = startChild(t, { home, startAt: deadline + 2000, realReconciliation: true, holdAt: { name: 'lane.releaseUnsentStart' }, resume: { stage: 'cleanup' } });
    await winner.held;
    loser.go();
    const lRes = await loser.ended;
    assert.equal(lRes.result?.code, 'journal_locked', `${label}: ${lRes.log}`);
    assert.deepEqual([lRes.result.counts.close, lRes.result.counts.release], [0, 0], label);
    winner.go();
    const wRes = await winner.ended;
    assert.deepEqual([wRes.result?.code, wRes.result?.status, wRes.result?.saved?.held], [null, 'expired', []], `${label}: ${wRes.log}`);
    const again = await createStartWorld(t, { home, startAt: deadline + 3000, realReconciliation: true });
    assert.equal(again.reconciliation.heldStep(id), null, label);
    const before = readFileSync(again.journalFile, 'utf8');
    await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
    assert.equal(readFileSync(again.journalFile, 'utf8'), before, label);
  });
});
