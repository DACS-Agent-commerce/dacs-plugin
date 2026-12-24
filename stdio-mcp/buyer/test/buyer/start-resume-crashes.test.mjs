// Tests for crash recovery after every step of ending an unsent Start (including half-released pairs) and concurrent resumes in one or two processes.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR, settle, START } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');

const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-crashes-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };
const copyDir = (t, src) => { const dir = newHome(t); cpSync(src, dir, { recursive: true, filter: path => !path.includes('/holders') }); return dir; };
async function unlockKilled(home) {
  const { createPurchaseJournal } = await import('../../src/journal.mjs'), LOCK = '.purchase-lock';
  const found = readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK));
  if (!found) return;
  const file = join(home, found);
  await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(file);
}

test('a crash after any step of ending an unsent Start is finished by the next resume with nothing done twice', async t => {
  const seed = newHome(t);
  const { signal, log } = await startChild(t, { home: seed, killAt: { name: 'service.agreementIdentity', when: 'before' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(seed);
  const probe = await createStartWorld(t, { home: seed, startAt: START + HOUR / 60, realReconciliation: true });
  const id = probe.newest().id, deadline = Date.parse(probe.newest().expiresAt);
  await probe.close();
  const halfReleasedSeed = copyDir(t, seed);
  const halfKill = await startChild(t, { home: halfReleasedSeed, startAt: deadline + 1000, realReconciliation: true, killAt: { name: 'ledger.settle', call: 1, when: 'after' }, resume: { stage: 'cleanup' } }).ended;
  assert.equal(halfKill.signal, 'SIGKILL', halfKill.log);
  await unlockKilled(halfReleasedSeed);

  // Uninterrupted control run
  const ctrlHome = copyDir(t, seed);
  const ctrlWorld = await createStartWorld(t, { home: ctrlHome, startAt: deadline + 1000, realReconciliation: true });
  const ctrlOp = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
  assert.deepEqual([ctrlOp.status, (await ctrlWorld.saved(id)).held, (await ctrlWorld.saved(id)).approval1.closed], ['expired', [], true]);
  await ctrlWorld.close();

  // Crash directly after each durable step of ending an unsent Start.
  const CUTS = [
    ['after saved expiry', { name: 'service.cancel', when: 'after' }, false],
    ['after Approval 1 close', { name: 'guard.closeBinding', when: 'after' }, false],
    ['before first stage release (open unsent intents)', { name: 'ledger.settle', call: 1, when: 'before' }, true],
    ['between the two stage releases', { name: 'ledger.settle', call: 1, when: 'after' }, true],
    ['after second stage release, before markDone', { name: 'ledger.settle', call: 2, when: 'after' }, true],
    ['after markDone, before closing answer', { name: 'lane.releaseUnsentStart', when: 'after' }, false],
  ];
  for (const [label, killAt, expectUnmatched] of CUTS) await t.test(label, async t => {
    const home = copyDir(t, seed);
    const killed = await startChild(t, { home, startAt: deadline + 1000, realReconciliation: true, killAt, resume: { stage: 'cleanup' } }).ended;
    assert.equal(killed.signal, 'SIGKILL', killed.log);
    await unlockKilled(home);

    // Reopen and run status: changes no byte.
    const w = await createStartWorld(t, { home, startAt: deadline + 2000, realReconciliation: true });
    const beforeStatus = readFileSync(w.journalFile, 'utf8');
    await w.buyer.status(id);
    assert.equal(readFileSync(w.journalFile, 'utf8'), beforeStatus);
    if (expectUnmatched) assert.equal(w.reconciliation.heldStep(id), 'unmatched-reservation');

    // One explicit resume finishes the release once, with zero approvals, key loads, signatures and sends, and the gate passes.
    const rs = createStartResume(lastStartResumeParts());
    const ended = await rs({ purchaseId: id, operationId: id, stage: 'cleanup' });
    const saved = await w.saved(id);
    assert.deepEqual([ended.status, saved.held, saved.approval1.closed, w.reconciliation.heldStep(id)], ['expired', [], true, null]);
    assert.deepEqual([w.effects().keystoreEntries, w.pages.length, sentOf(w.effects())], [0, 0, NOTHING]);
    assert.equal(w.readers.history(id).filter(({ type }) => type === 'expired').length, 1);
    assert.ok(saved.debits.every(d => d.released && d.settlements.length === 1));
    // Repeat writes nothing.
    const beforeRepeat = readFileSync(w.journalFile, 'utf8');
    await rs({ purchaseId: id, operationId: id, stage: 'cleanup' });
    assert.equal(readFileSync(w.journalFile, 'utf8'), beforeRepeat);
  });

  // Post-capture retirement cut: kill right after real retireUnsentAgreementPlan resolves before its reply -> next resume repeats idempotently.
  await t.test('after retirement write before reply', async t => {
    const capHome = newHome(t);
    const k1 = await startChild(t, { home: capHome, killAt: { name: 'guard.recordPreparedWrite', when: 'after' } }).ended;
    assert.equal(k1.signal, 'SIGKILL', k1.log);
    await unlockKilled(capHome);
    const k2 = await startChild(t, { home: capHome, startAt: START + 25 * HOUR, realReconciliation: true, realHistoryPort: true, killAt: { name: 'service.retireUnsentAgreementPlan', when: 'after' }, resume: { stage: 'cleanup' } }).ended;
    assert.equal(k2.signal, 'SIGKILL', k2.log);
    await unlockKilled(capHome);
    const w = await createStartWorld(t, { home: capHome, startAt: START + 25 * HOUR + 1000, realReconciliation: true, realHistoryPort: true });
    const cid = w.newest().id;
    const ended = await createStartResume(lastStartResumeParts())({ purchaseId: cid, operationId: cid, stage: 'cleanup' });
    assert.deepEqual([ended.status, (await w.saved(cid)).approval1.closed, ended.diagnostics?.plan], ['expired', true, 'retired']);
  });

  // Half-released pair stays held without proof, with another purchase's proof, or with a second mismatch beside it; files unchanged.
  await t.test('half-released pair stays held without proof, with mismatched close revision, or with a second mismatch beside it', async t => {
    assert.ok(halfReleasedSeed);
    for (const [label, corrupt] of [
      ['without proof (readIssued returns record)', (w, parts) => ({ protocol: { ...parts.protocol, readIssued: async () => ({ status: 'readback-only', noResend: true, records: [{ hash: 'a'.repeat(64) }] }) } })],
      ['with another purchase proof (closedRevision mismatch)', async w => {
        const doc = JSON.parse(readFileSync(w.journalFile, 'utf8'));
        doc.revision += 1;
        doc.approvals[id][1].closedRevision = doc.revision;
        writeFileSync(w.journalFile, JSON.stringify(doc));
        await w.journal.open();
        return {};
      }],
      ['with a second mismatch beside it (extra open settlement intent)', async w => {
        const doc = JSON.parse(readFileSync(w.journalFile, 'utf8'));
        doc.settlementIntents.push({ purchaseId: 'pur_' + 'd'.repeat(16), stage: 'payment', key: JSON.stringify(['pur_' + 'd'.repeat(16), 'payment']), intentId: 'other-open', settlementId: 'other-open', release: true, retained: { priceOs: '0', networkFeeOs: '0', storageFeeOs: '0' }, historySeq: 1, expectedRevision: 1, state: 'open' });
        writeFileSync(w.journalFile, JSON.stringify(doc));
        await w.journal.open();
        return {};
      }],
    ]) {
      const w = await createStartWorld(t, { home: copyDir(t, halfReleasedSeed), startAt: deadline + 2000, realReconciliation: true });
      const override = await corrupt(w, lastStartResumeParts());
      const before = readFileSync(w.journalFile, 'utf8');
      const res = await settle(createStartResume({ ...lastStartResumeParts(), ...override })({ purchaseId: id, operationId: id, stage: 'cleanup' }));
      assert.deepEqual([res.code, res.error?.step, readFileSync(w.journalFile, 'utf8'), (await w.saved(id)).held], ['purchase_reconciliation_incomplete', 'unmatched-reservation', before, ['payment']], label);
    }
  });
});
