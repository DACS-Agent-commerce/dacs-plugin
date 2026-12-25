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
    const repeatHome = expectUnmatched ? copyDir(t, home) : null;

    // Reopen and run status: changes no byte.
    const journalPath = join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith('.purchases.json'))), beforeStart = readFileSync(journalPath, 'utf8');
    const w = await createStartWorld(t, { home, startAt: deadline + 2000, realReconciliation: true });
    const beforeStatus = readFileSync(w.journalFile, 'utf8');
    if (expectUnmatched) assert.equal(beforeStatus, beforeStart);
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
    await w.close();
    if (!repeatHome) return;

    // A repeat of the purchase finishes the same release: once, and without a page, a key or a send.
    const again = await createStartWorld(t, { home: repeatHome, startAt: deadline + 2000, realReconciliation: true });
    assert.equal(again.reconciliation.heldStep(id), 'unmatched-reservation');
    const { code, value: view } = await again.buy(), freed = await again.saved(id);
    assert.deepEqual([code, view?.purchaseId, view?.status, view?.outcome.class, again.reconciliation.heldStep(id)], [null, id, 'expired', 'readback-only', null]);
    assert.deepEqual([freed.held, freed.approval1.closed, freed.debits.length], [[], true, 2]);
    assert.ok(freed.debits.every(d => d.released && d.settlements.length === 1));
    assert.deepEqual([again.effects().keystoreEntries, again.pages.length, sentOf(again.effects())], [0, 0, NOTHING]);
    const settled = readFileSync(again.journalFile, 'utf8');
    assert.equal((await again.buy()).value?.purchaseId, id);
    assert.equal(readFileSync(again.journalFile, 'utf8'), settled);
    await again.close();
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
    const capSaved = await w.saved(cid);
    assert.deepEqual([ended.status, capSaved.approval1.closed, ended.diagnostics?.plan], ['expired', true, 'retired']);
    assert.deepEqual([capSaved.held, capSaved.debits.map(d => d.settlements.length)], [[], [1, 1]]);
  });

  // Crash directly after saved cancel (anchor revoked by restart reconciliation, payment freed by cleanup on same proof).
  await t.test('after saved cancel (anchor revoked at restart, payment freed by cleanup)', async t => {
    const cancelHome = newHome(t);
    const killed = await startChild(t, { home: cancelHome, refuseBegin: true, killAt: { name: 'service.cancel', when: 'after' } }).ended;
    assert.equal(killed.signal, 'SIGKILL', killed.log);
    await unlockKilled(cancelHome);
    const probeCancel = await createStartWorld(t, { home: copyDir(t, cancelHome), startAt: START + HOUR / 60, realReconciliation: true });
    const cid = probeCancel.newest().id, cDeadline = Date.parse(probeCancel.newest().expiresAt);
    const beforeSaved = await probeCancel.saved(cid);
    assert.deepEqual([probeCancel.readers.operation(cid).status, beforeSaved.held, probeCancel.reconciliation.heldStep(cid)], ['cancelled', ['payment'], null]);
    assert.match(beforeSaved.debits.find(d => d.stage === 'anchor').settlements[0].id, /:anchor:[0-9]+:revoked$/);
    await probeCancel.close();

    // Reopen after deadline: status changes no byte; explicit cleanup frees payment once with proof; next restart stays reconciled.
    const cleanHome = copyDir(t, cancelHome);
    const w = await createStartWorld(t, { home: cleanHome, startAt: cDeadline + 1000, realReconciliation: true });
    const beforeStatus = readFileSync(w.journalFile, 'utf8');
    await w.buyer.status(cid);
    assert.equal(readFileSync(w.journalFile, 'utf8'), beforeStatus);
    const rs = createStartResume(lastStartResumeParts());
    const ended = await rs({ purchaseId: cid, operationId: cid, stage: 'cleanup' });
    const saved = await w.saved(cid);
    assert.deepEqual([ended.status, saved.held, saved.approval1.closed, w.reconciliation.heldStep(cid), ended.diagnostics?.reservation], ['cancelled', [], true, null, 'released']);
    assert.deepEqual([w.effects().keystoreEntries, w.pages.length, sentOf(w.effects())], [0, 0, NOTHING]);
    assert.ok(saved.debits.every(d => d.released && d.settlements.length === 1));
    const beforeRepeat = readFileSync(w.journalFile, 'utf8');
    await rs({ purchaseId: cid, operationId: cid, stage: 'cleanup' });
    assert.equal(readFileSync(w.journalFile, 'utf8'), beforeRepeat);
    await w.close();

    const afterRestart = await createStartWorld(t, { home: cleanHome, startAt: cDeadline + 2000, realReconciliation: true });
    assert.equal(afterRestart.reconciliation.heldStep(cid), null);
    assert.deepEqual((await afterRestart.saved(cid)).held, []);
    await afterRestart.close();

    // Missing proof keeps payment held even when anchor was already freed as revoked. The record of its own intent frees it, once.
    const badHome = copyDir(t, cancelHome);
    const badWorld = await createStartWorld(t, { home: badHome, startAt: cDeadline + 1000, realReconciliation: true });
    const cleanBad = createStartResume(lastStartResumeParts()), anchorEvent = { logicalAddress: 'addr', agreementHash: 'hash' };
    badWorld.ops.record(cid, 'protocol_wallet_anchor_intent', anchorEvent);
    const held = await cleanBad({ purchaseId: cid, operationId: cid, stage: 'cleanup' });
    const heldSaved = await badWorld.saved(cid);
    assert.deepEqual([held.status, heldSaved.held, held.diagnostics?.reservation], ['cancelled', ['payment'], 'purchase_release_unproven']);
    assert.equal(heldSaved.debits.find(d => d.stage === 'payment').settlements.length, 0);
    // The client saves this record together with the order record as null.
    badWorld.ops.transition(cid, 'cancelled', 'cancelled', { state: { protocol: { ...badWorld.readers.operation(cid).state.protocol, walletAnchor: null } }, event: 'protocol_wallet_anchor_not_issued', data: { ...anchorEvent, reason: 'other' } });
    const proven = await cleanBad({ purchaseId: cid, operationId: cid, stage: 'cleanup' });
    const provenSaved = await badWorld.saved(cid);
    assert.deepEqual([proven.status, provenSaved.held, proven.diagnostics?.reservation, badWorld.count('lane.releaseUnsentStart')], ['cancelled', [], 'released', 1]);
    assert.deepEqual(provenSaved.debits.map(d => d.settlements.length), [1, 1]);
    await badWorld.close();

    // A stop just before or just after the ledger takes the payment release, beside the finished revocation of the order record.
    for (const when of ['before', 'after']) await t.test(`stopped ${when} the payment release beside a revoked anchor`, async t => {
      const home = copyDir(t, cancelHome);
      const cut = await startChild(t, { home, startAt: cDeadline + 1000, realReconciliation: true, killAt: { name: 'ledger.settle', call: 1, when }, resume: { stage: 'cleanup' } }).ended;
      assert.equal(cut.signal, 'SIGKILL', cut.log);
      await unlockKilled(home);
      const next = await createStartWorld(t, { home, startAt: cDeadline + 2000, realReconciliation: true });
      const open = await next.saved(cid);
      assert.deepEqual([next.reconciliation.heldStep(cid), open.held], ['unmatched-reservation', when === 'before' ? ['payment'] : []]);
      const finishedOp = await createStartResume(lastStartResumeParts())({ purchaseId: cid, operationId: cid, stage: 'cleanup' });
      const done = await next.saved(cid);
      assert.deepEqual([finishedOp.status, done.held, next.reconciliation.heldStep(cid), finishedOp.diagnostics?.reservation], ['cancelled', [], null, 'released']);
      assert.ok(done.debits.every(d => d.released && d.settlements.length === 1));
      assert.deepEqual([next.effects().keystoreEntries, next.pages.length, sentOf(next.effects())], [0, 0, NOTHING]);
      await next.close();
      const last = await createStartWorld(t, { home, startAt: cDeadline + 3000, realReconciliation: true });
      assert.deepEqual([last.reconciliation.heldStep(cid), (await last.saved(cid)).held], [null, []]);
    });

    // The ledger refuses the revocation once with a coded error. The next start-up saves a new row, and the refused one says nothing more.
    for (const kill of [null, 'before', 'after']) await t.test(`a revocation that the ledger refused once${kill ? `, stopped ${kill} the payment release` : ''}`, async t => {
      const home = copyDir(t, cancelHome);
      const refused = await createStartWorld(t, { home, startAt: START + HOUR / 60, realReconciliation: true, skipReconcileRun: true });
      refused.ledger.settle = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
      assert.equal((await settle(refused.journal.withLock(owner => refused.reconciliation.run(owner)))).code, 'ENOSPC');
      assert.deepEqual(JSON.parse(readFileSync(refused.journalFile, 'utf8')).settlementIntents.map(({ stage, state }) => [stage, state]), [['anchor', 'closed-refused']]);
      await refused.close();
      if (kill) {
        const cut = await startChild(t, { home, startAt: cDeadline + 1000, realReconciliation: true, killAt: { name: 'ledger.settle', call: 1, when: kill }, resume: { stage: 'cleanup' } }).ended;
        assert.equal(cut.signal, 'SIGKILL', cut.log);
        await unlockKilled(home);
      }
      const next = await createStartWorld(t, { home, startAt: cDeadline + 2000, realReconciliation: true });
      const ended = await createStartResume(lastStartResumeParts())({ purchaseId: cid, operationId: cid, stage: 'cleanup' });
      const done = await next.saved(cid);
      assert.deepEqual([ended.status, done.held, next.reconciliation.heldStep(cid), ended.diagnostics?.reservation], ['cancelled', [], null, 'released']);
      assert.ok(done.debits.every(d => d.released && d.settlements.length === 1));
      await next.close();
      const last = await createStartWorld(t, { home, startAt: cDeadline + 3000, realReconciliation: true });
      assert.deepEqual([last.reconciliation.heldStep(cid), (await last.saved(cid)).held], [null, []]);
    });
  });

  // Half-released pair stays held without proof, with another purchase's proof, or with a second mismatch beside it; files unchanged.
  await t.test('half-released pair stays held without proof, with mismatched close revision, or with a second mismatch beside it', async t => {
    assert.ok(halfReleasedSeed);
    for (const [label, expectReadIssued, corrupt] of [
      ['without proof (readIssued returns record)', 0, (w, parts) => ({ protocol: { ...parts.protocol, readIssued: async () => ({ status: 'readback-only', noResend: true, records: [{ hash: 'a'.repeat(64) }] }) } })],
      ['with another purchase proof (closedRevision mismatch)', 0, async w => {
        const doc = JSON.parse(readFileSync(w.journalFile, 'utf8'));
        doc.revision += 1;
        doc.approvals[id][1].closedRevision = doc.revision;
        writeFileSync(w.journalFile, JSON.stringify(doc));
        await w.journal.open();
        return {};
      }],
      ['with a second mismatch beside it (extra open settlement intent)', 0, async w => {
        const doc = JSON.parse(readFileSync(w.journalFile, 'utf8'));
        doc.settlementIntents.push({ purchaseId: 'pur_' + 'd'.repeat(16), stage: 'payment', key: JSON.stringify(['pur_' + 'd'.repeat(16), 'payment']), intentId: 'other-open', settlementId: 'other-open', release: true, retained: { priceOs: '0', networkFeeOs: '0', storageFeeOs: '0' }, historySeq: 1, expectedRevision: 1, state: 'open' });
        writeFileSync(w.journalFile, JSON.stringify(doc));
        await w.journal.open();
        return {};
      }],
      ['with a closed reservation that still carries a binding', 0, async w => {
        const doc = JSON.parse(readFileSync(w.journalFile, 'utf8'));
        const other = 'pur_' + 'e'.repeat(16);
        doc.reservations.push({ intentId: 'closed-bound', purchaseId: other, stage: 'anchor', key: JSON.stringify([other, 'anchor']), parts: { priceOs: '0', networkFeeOs: '1', storageFeeOs: '1' }, state: 'closed-refused', binding: { operationId: other, reservedWriteId: 'w1' } });
        writeFileSync(w.journalFile, JSON.stringify(doc));
        await w.journal.open();
        return {};
      }],
      ['with a bound payment reservation on the same purchase', 0, async w => {
        const doc = JSON.parse(readFileSync(w.journalFile, 'utf8'));
        doc.reservations.find(r => r.purchaseId === id && r.stage === 'payment').binding = { operationId: id, reservedWriteId: 'dem-transfer:0x1:1' };
        writeFileSync(w.journalFile, JSON.stringify(doc));
        await w.journal.open();
        return {};
      }],
      ['with an open day move in the journal', 0, async w => {
        const doc = JSON.parse(readFileSync(w.journalFile, 'utf8'));
        const other = 'pur_' + 'f'.repeat(16);
        doc.moves.push({ stage: 'payment', key: JSON.stringify([other, 'payment']), moveId: 'restart:2026-10-28:payment', state: 'open' });
        writeFileSync(w.journalFile, JSON.stringify(doc));
        await w.journal.open();
        return {};
      }],
      ['with the purchase entry marked issued', 0, async w => {
        const doc = JSON.parse(readFileSync(w.journalFile, 'utf8'));
        doc.entries[id] = { agreementAnchor: 'issued', payment: 'approved' };
        doc.active = id;
        writeFileSync(w.journalFile, JSON.stringify(doc));
        await w.journal.open();
        return {};
      }],
    ]) {
      const w = await createStartWorld(t, { home: copyDir(t, halfReleasedSeed), startAt: deadline + 2000, realReconciliation: true });
      const override = await corrupt(w, lastStartResumeParts());
      const before = readFileSync(w.journalFile, 'utf8');
      const res = await settle(createStartResume({ ...lastStartResumeParts(), ...override })({ purchaseId: id, operationId: id, stage: 'cleanup' }));
      assert.deepEqual([res.code, res.error?.step, w.count('protocol.readIssued'), readFileSync(w.journalFile, 'utf8'), (await w.saved(id)).held], ['purchase_reconciliation_incomplete', 'unmatched-reservation', expectReadIssued, before, ['payment']], label);
    }
  });
});
