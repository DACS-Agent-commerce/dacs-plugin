// Tests for adapter Start-recovery boundary, resume argument refusals, and finished-Start restart readback.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { BOTH, NOTHING, ONE_CREATE, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts, startResumeCalls } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR, settle, START } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');
const adapterMod = await import('../../src/buyer-adapter.mjs');

const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-guard-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };
const copyDir = (t, src) => { const dir = newHome(t); cpSync(src, dir, { recursive: true, filter: path => !path.includes('/holders') }); return dir; };
async function unlockKilled(home) {
  const { createPurchaseJournal } = await import('../../src/journal.mjs'), LOCK = '.purchase-lock';
  const file = join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK)));
  await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(file);
}
const durableState = world => ({
  journal: readFileSync(world.journalFile, 'utf8'),
  ledger: readFileSync(join(world.home, 'wallet.purchase-budget', 'spend-ledger.json'), 'utf8'),
  ops: world.db.prepare('SELECT id, status, state, updated_at FROM operations ORDER BY rowid').all(),
  events: world.db.prepare('SELECT operation_id, seq, type FROM operation_events ORDER BY rowid').all(),
  saved: world.db.prepare('SELECT purchase_id, revision, record FROM stdio_saved_purchases ORDER BY rowid').all(),
  charges: world.db.prepare('SELECT purchase_id, charged_os FROM stdio_purchase_charges ORDER BY rowid').all(),
});

test('the buyer adapter builds Start recovery once and offers no outside way to call it', async t => {
  const before = startResumeCalls.length;
  const world = await createStartWorld(t, { realReconciliation: true });
  assert.equal(startResumeCalls.length, before + 1);
  const entry = startResumeCalls.at(-1);
  assert.deepEqual(Object.keys(entry.parts).sort(), ['clock', 'endUnsentStart', 'guard', 'journal', 'lane', 'protocol', 'readers', 'reconciliation', 'runStepFrame', 'startWork']);
  assert.deepEqual(Object.keys(entry.parts.readers).sort(), ['history', 'linkEnded', 'operation', 'operationByKey', 'token']);
  assert.deepEqual(Object.keys(world.buyer).sort(), ['buy', 'diagnostics', 'resume', 'status']);
  assert.equal((await settle(world.buyer.resume())).code, 'purchase_id_invalid');
  assert.equal(entry.calls, 0);
  assert.equal('createStartResume' in adapterMod, false);
  assert.equal('resumeStartStage' in adapterMod, false);
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.deepEqual([pkg.exports, pkg.main, pkg.bin], [undefined, undefined, undefined]);
  const srcDir = new URL('../../src/', import.meta.url);
  const importers = readdirSync(srcDir).filter(name => name.endsWith('.mjs') && readFileSync(new URL(name, srcDir), 'utf8').includes('start-resume.mjs')).sort();
  assert.deepEqual(importers, ['buyer-adapter.mjs']);
});

test('an unknown stage, extra cleanup arguments or the wrong purchase refuse before anything is written', async t => {
  const seed = newHome(t);
  const { signal, log } = await startChild(t, { home: seed, killAt: { name: 'guard.recordPreparedWrite', when: 'after' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(seed);
  const seedWorld = await createStartWorld(t, { home: seed, startAt: START + HOUR, realReconciliation: true, realHistoryPort: true });
  const id = seedWorld.newest().id, deadline = Date.parse(seedWorld.newest().expiresAt);
  await seedWorld.close();

  const badCalls = [
    ['unknown stage', { purchaseId: id, operationId: id, stage: 'notAStage', approval: 1 }, true],
    ['cleanup with approval', { purchaseId: id, operationId: id, stage: 'cleanup', approval: 1 }, true],
    ['cleanup with preflight', { purchaseId: id, operationId: id, stage: 'cleanup', preflight: () => ({ deadlineAt: deadline }) }, true],
    ['cleanup with rollover', { purchaseId: id, operationId: id, stage: 'cleanup', rollover: async () => {} }, true],
    ['missing operation', { purchaseId: 'pur_' + '0'.repeat(16), operationId: 'pur_' + '0'.repeat(16), stage: 'cleanup' }, false],
    ['wrong operationId on cleanup', { purchaseId: id, operationId: 'pur_' + 'f'.repeat(16), stage: 'cleanup' }, false],
    ['wrong operationId on agreementSubmit', { purchaseId: id, operationId: 'pur_' + 'f'.repeat(16), stage: 'agreementSubmit', approval: 1 }, false],
  ];
  for (const [label, args, noLock] of badCalls) await t.test(label, async t => {
    const home = copyDir(t, seed);
    const world = await createStartWorld(t, { home, startAt: deadline + 1000, realReconciliation: true, realHistoryPort: true });
    const resumeStartStage = createStartResume(lastStartResumeParts());
    const locksBefore = world.count('journal.withLock'), before = durableState(world);
    const res = await settle(resumeStartStage(args));
    assert.equal(res.code, 'invalid_state');
    if (noLock) assert.equal(world.count('journal.withLock'), locksBefore);
    assert.deepEqual([world.count('adapter.walletFor'), world.count('service.cancel'), world.count('service.retireUnsentAgreementPlan'), world.count('protocol.readIssued'), world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], [0, 0, 0, 0, 0, 0]);
    assert.deepEqual((await world.saved(id)).held, BOTH);
    assert.deepEqual(durableState(world), before);
  });

  await t.test('control with the right IDs ends once', async t => {
    const home = copyDir(t, seed);
    const world = await createStartWorld(t, { home, startAt: deadline + 1000, realReconciliation: true, realHistoryPort: true });
    const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
    assert.deepEqual([ended.status, (await world.saved(id)).approval1.closed, world.count('service.retireUnsentAgreementPlan')], ['expired', true, 1]);
  });
});

test('after a restart Start saves no Pay record and Pay does not start', async t => {
  const seedNoEntry = newHome(t);
  const { signal: s0, log: l0 } = await startChild(t, { home: seedNoEntry, killAt: { name: 'savedPurchases.getPurchase', when: 'before' } }).ended;
  assert.equal(s0, 'SIGKILL', l0);
  await unlockKilled(seedNoEntry);

  await t.test('arm 1: killed after anchorReceipt before entry and before Pay record', async t => {
    for (const [label, getHome, expectEntry] of [
      ['before entry and record', async () => copyDir(t, seedNoEntry), false],
      ['between entry and record', async () => {
        const home = newHome(t);
        const { signal, log } = await startChild(t, { home, killAt: { name: 'savedPurchases.savePurchase', when: 'before' } }).ended;
        assert.equal(signal, 'SIGKILL', log);
        await unlockKilled(home);
        return home;
      }, true],
    ]) await t.test(label, async t => {
      const home = await getHome();
      const world = await createStartWorld(t, { home, startAt: START + 25 * HOUR });
      const op = world.newest(), id = op.id, before = await world.saved(id), beforeState = durableState(world);
      assert.ok(op.state.protocol.agreement?.anchorReceipt);
      assert.equal(before.approval1.closed === true, false);
      assert.equal(before.entry !== null, expectEntry);
      assert.equal(before.record, null);
      const res = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
      assert.equal(res.id, id);
      const after = await world.saved(id);
      assert.deepEqual([after.entry, after.record, after.approval1.closed === true, after.held], [before.entry, null, false, BOTH]);
      assert.deepEqual(durableState(world), beforeState);
      assert.deepEqual([world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart'), world.count('adapter.walletFor'), world.pages.length, sentOf(world.effects())], [0, 0, 0, 0, NOTHING]);
    });
  });

  await t.test('arm 2 and original-process control: Pay record saved before restart stays identical and Pay does not start', async t => {
    const home = newHome(t);
    const { result, log } = await startChild(t, { home }).ended;
    assert.ok(result && result.saved?.record, log);
    assert.deepEqual([result.view?.status, sentOf(result.effects), Boolean(result.saved.record), Boolean(result.saved.entry)], ['awaiting_approval', ONE_CREATE, true, true]);
    const id = result.id;
    const world = await createStartWorld(t, { home, startAt: START + 25 * HOUR });
    const before = await world.saved(id), beforeState = durableState(world);
    const res = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
    assert.equal(res.id, id);
    const after = await world.saved(id);
    assert.deepEqual([after.record, after.entry, durableState(world)], [before.record, before.entry, beforeState]);
    assert.deepEqual([world.count('guard.closeBinding'), world.count('adapter.walletFor'), world.pages.length, sentOf(world.effects())], [0, 0, 0, NOTHING]);
  });

  await t.test('arm 3: production path holds sent CREATE at anchor-readback-unavailable', async t => {
    const home = copyDir(t, seedNoEntry);
    const world = await createStartWorld(t, { home, startAt: START + 25 * HOUR, realReconciliation: true, realHistoryPort: true });
    const id = world.newest().id, beforeState = durableState(world);
    assert.equal(world.reconciliation.heldStep(id), 'anchor-readback-unavailable');
    const res = await settle(createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' }));
    assert.deepEqual([res.code, res.error?.step], ['purchase_reconciliation_incomplete', 'anchor-readback-unavailable']);
    assert.deepEqual(durableState(world), beforeState);
    assert.deepEqual([world.count('guard.closeBinding'), world.count('adapter.walletFor'), world.pages.length, sentOf(world.effects())], [0, 0, 0, NOTHING]);
  });
});
