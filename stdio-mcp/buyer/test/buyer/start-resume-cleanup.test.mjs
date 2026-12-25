// Tests for terminal unsent-Start cleanup after approval expiry or interrupted release, and restart deadline and wallet-record proofs.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { BOTH, coded, finished, NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, CEILING_OS, DEM, HOUR, PRICE_OS, settle, START } from '../helpers/start-world.mjs';
const { CREATE_STORAGE_RESERVE_OS } = await import('@kynesyslabs/dacs-client');
const { SpendLedger } = await import('../../dist/spend.js');

const { createStartResume } = await import('../../src/start-resume.mjs');

const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-cleanup-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };
const copyDir = (t, src) => { const dir = newHome(t); cpSync(src, dir, { recursive: true, filter: path => !path.includes('/holders') }); return dir; };
async function unlockKilled(home) {
  const { createPurchaseJournal } = await import('../../src/journal.mjs'), LOCK = '.purchase-lock';
  const found = readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK));
  if (!found) return;
  const file = join(home, found);
  await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(file);
}
const durableState = world => {
  const ledgerFile = join(world.home, 'wallet.purchase-budget', 'spend-ledger.json');
  return {
    journal: readFileSync(world.journalFile, 'utf8'),
    ledger: existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8') : null,
    ops: world.db.prepare('SELECT id, status, state, updated_at FROM operations ORDER BY rowid').all(),
    events: world.db.prepare('SELECT operation_id, seq, type FROM operation_events ORDER BY rowid').all(),
    saved: world.db.prepare('SELECT purchase_id, revision, record FROM stdio_saved_purchases ORDER BY rowid').all(),
    charges: world.db.prepare('SELECT purchase_id, charged_os FROM stdio_purchase_charges ORDER BY rowid').all(),
  };
};

test('a terminal unsent Start releases both stages after approval expiry or an interrupted release without opening a wallet', async t => {
  await t.test('same-process expiry after lost seller answer releases both stages with closed revision', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('service.agreementBeginAccept', () => { throw coded('seller_timeout'); });
    const first = await finished(world, await world.buy());
    const id = first.id, deadline = Date.parse(first.operation.expiresAt);
    assert.deepEqual([first.operation.status, first.saved.held, first.saved.approval1.closed === true], ['agreement_pending', BOTH, false]);
    world.advance(deadline - world.clock.now() + 1000);
    await world.service.cancel({ accountId: world.accountId, operationId: id }).catch(error => { if (error?.code !== 'invalid_state') throw error; });
    assert.equal(world.readers.operation(id).status, 'expired');
    const walletBefore = world.count('adapter.walletFor'), reqOpenBefore = world.count('guard.requireOpenApproval');
    const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementBeginAccept', approval: 1 });
    const saved = await world.saved(id);
    assert.deepEqual([ended.status, saved.approval1.closed, saved.held, world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], ['expired', true, [], 1, 1]);
    assert.equal(world.argsOf('lane.releaseUnsentStart')[0][1].bindingClosedRevision, saved.approval1.closedRevision);
    assert.deepEqual([world.count('adapter.walletFor'), world.count('guard.requireOpenApproval')], [walletBefore, reqOpenBefore]);
  });

  await t.test('interrupted release after close and unrelated journal update finishes in clean child with same closed revision', async t => {
    const home = newHome(t);
    const world = await createStartWorld(t, { home, realReconciliation: true });
    world.on('service.agreementBeginAccept', () => { throw coded('seller_timeout'); });
    const first = await finished(world, await world.buy());
    const id = first.id, deadline = Date.parse(first.operation.expiresAt);
    world.advance(deadline - world.clock.now() + 1000);
    await world.service.cancel({ accountId: world.accountId, operationId: id }).catch(error => { if (error?.code !== 'invalid_state') throw error; });
    world.on('lane.releaseUnsentStart', () => { throw coded('release_interrupted'); });
    await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementBeginAccept', approval: 1 });
    const mid = await world.saved(id);
    assert.deepEqual([mid.approval1.closed, mid.held], [true, BOTH]);
    const firstCloseRev = mid.approval1.closedRevision;
    await world.journal.update(doc => { doc.entries['pur_' + 'e'.repeat(16)] = { agreementAnchor: 'done', payment: 'done' }; });
    assert.ok((await world.saved(id)).revision > firstCloseRev);
    await world.close();

    const reopened = await createStartWorld(t, { home, startAt: deadline + 2000, realReconciliation: true });
    const reopenedResume = createStartResume(lastStartResumeParts());
    const ended = await reopenedResume({ purchaseId: id, operationId: id, stage: 'cleanup' });
    const saved = await reopened.saved(id);
    assert.deepEqual([ended.status, saved.held, saved.approval1.closedRevision], ['expired', [], firstCloseRev]);
    assert.equal(reopened.argsOf('lane.releaseUnsentStart')[0][1].bindingClosedRevision, firstCloseRev);
    assert.deepEqual([reopened.count('adapter.walletFor'), reopened.count('guard.requireOpenApproval')], [0, 0]);

    const beforeRepeat = readFileSync(reopened.journalFile, 'utf8'), revBefore = saved.revision;
    await reopenedResume({ purchaseId: id, operationId: id, stage: 'cleanup' });
    assert.deepEqual([readFileSync(reopened.journalFile, 'utf8'), (await reopened.saved(id)).revision], [beforeRepeat, revBefore]);
  });
});

test('a restart ends an unsent Start only after its saved deadline and only when the wallet records prove no anchor was signed or sent', async t => {
  // Seed case 2 once and reuse copies for ends + all holds arms.
  const seed = newHome(t);
  const { signal: s2, log: l2 } = await startChild(t, { home: seed, killAt: { name: 'guard.recordPreparedWrite', when: 'after' } }).ended;
  assert.equal(s2, 'SIGKILL', l2);
  await unlockKilled(seed);
  const seedProbe = await createStartWorld(t, { home: seed, startAt: START + HOUR / 60, realReconciliation: true, realHistoryPort: true });
  const seedId = seedProbe.newest().id, seedDeadline = Date.parse(seedProbe.newest().expiresAt);
  // The real reconciliation gate must not hold a bound, never-claimed CREATE after restart.
  assert.equal(seedProbe.reconciliation.heldStep(seedId), null);
  assert.deepEqual((await seedProbe.saved(seedId)).held, BOTH);
  await seedProbe.close();
  /** No stage is held any more, and the ledger freed each one once. */
  const assertFreedOnce = (saved, ended) => assert.deepEqual([ended.diagnostics.reservation, saved.held, saved.debits.map(({ settlements }) => settlements.length)], ['released', [], [1, 1]]);

  await t.test('ends: case 1 (anchor page open), case 2 (after recordPreparedWrite), pre-capture bound, case 3 (before reserve), case 4 (budget refusal)', async t => {
    // Case 2 from seed copy
    {
      const home = copyDir(t, seed);
      const w = await createStartWorld(t, { home, startAt: seedDeadline + 1000, realReconciliation: true, realHistoryPort: true });
      assert.equal(w.reconciliation.heldStep(seedId), null);
      const rs = createStartResume(lastStartResumeParts());
      const ended = await rs({ purchaseId: seedId, operationId: seedId, stage: 'cleanup' });
      const saved = await w.saved(seedId);
      assert.deepEqual([ended.status, saved.approval1.closed, w.count('service.retireUnsentAgreementPlan'), ended.diagnostics?.plan, w.count('adapter.walletFor'), sentOf(w.effects())], ['expired', true, 1, 'retired', 0, NOTHING]);
      assert.ok(!JSON.stringify(saved.slots).includes('exactCreate'));
      assertFreedOnce(saved, ended);
      const after = durableState(w);
      await rs({ purchaseId: seedId, operationId: seedId, stage: 'cleanup' });
      assert.deepEqual(durableState(w), after);
    }
    // Case 1 (anchor page open), pre-capture bound, case 3 (before reserve)
    for (const [label, job] of [
      ['case 1: anchor page open', { killAt: { name: 'bridgeWallet.preparePaidWrite', when: 'after' } }],
      ['pre-capture bound', { killAt: { name: 'service.agreementIdentity', when: 'before' } }],
      ['case 3: before reserve', { killAt: { name: 'lane.reserveForPurchase', when: 'before' } }],
    ]) {
      const home = newHome(t);
      const child = await startChild(t, { home, ...job }).ended;
      assert.equal(child.signal, 'SIGKILL', child.log);
      await unlockKilled(home);
      const w = await createStartWorld(t, { home, startAt: START + 25 * HOUR, realReconciliation: true, realHistoryPort: true });
      const id = w.newest().id;
      assert.equal(w.reconciliation.heldStep(id), null, label);
      const rs = createStartResume(lastStartResumeParts());
      const ended = await rs({ purchaseId: id, operationId: id, stage: 'cleanup' });
      const saved = await w.saved(id);
      assert.deepEqual([ended.status, saved.approval1.closed, w.count('adapter.walletFor'), sentOf(w.effects())], ['expired', true, 0, NOTHING], label);
      if (label === 'pre-capture bound') assert.deepEqual([saved.held, w.count('lane.releaseUnsentStart')], [[], 1], label);
      if (label.startsWith('case 3')) assert.deepEqual([saved.held, w.count('lane.releaseUnsentStart')], [[], 0], label);
      if (label.startsWith('case 1')) {
        assert.equal(w.count('service.retireUnsentAgreementPlan'), 1);
        assertFreedOnce(saved, ended);
        const after = durableState(w);
        await rs({ purchaseId: id, operationId: id, stage: 'cleanup' });
        assert.deepEqual(durableState(w), after);
      }
    }
    // Case 4: budget refusal after Approval 1 is recorded (intents closed-refused, zero debits).
    {
      const home = newHome(t), wholeOs = PRICE_OS + 2n * BigInt(CEILING_OS) + BigInt(CREATE_STORAGE_RESERVE_OS);
      const firstWorld = await createStartWorld(t, { home, limitOs: wholeOs, answer(page, given) {
        new SpendLedger(join(home, 'state'), 10_000n * DEM, () => new Date(given.clock.now())).setUserLimit(1n);
        return 'approve';
      } });
      const refused = await finished(firstWorld, await firstWorld.buy());
      assert.equal(refused.answer.code, 'purchase_budget_cap_exceeded');
      const id = refused.id;
      await firstWorld.close();
      const w = await createStartWorld(t, { home, startAt: START + 25 * HOUR, realReconciliation: true, realHistoryPort: true });
      assert.equal(w.reconciliation.heldStep(id), null);
      const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
      const saved = await w.saved(id);
      assert.deepEqual([ended.status, saved.approval1.closed, saved.held, w.count('lane.releaseUnsentStart'), w.count('adapter.walletFor')], ['expired', true, [], 0, 0]);
    }
  });

  const assertNoEndCalls = async (w, id) => {
    assert.deepEqual([w.count('service.cancel'), w.count('service.retireUnsentAgreementPlan'), w.count('guard.closeBinding'), w.count('lane.releaseUnsentStart'), w.count('adapter.walletFor'), w.pages.length, sentOf(w.effects())], [0, 0, 0, 0, 0, 0, NOTHING]);
    assert.deepEqual((await w.saved(id)).held, BOTH);
  };

  await t.test('holds: approval view throws, deadline checks, readIssued checks, and real commitment CREATE', async t => {
    // Step 3: approval view throws
    {
      const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: seedDeadline + 1000, realReconciliation: true, realHistoryPort: true });
      const before = durableState(w), parts = lastStartResumeParts();
      const res = await createStartResume({ ...parts, journal: { ...parts.journal, approvalView: () => { throw coded('purchase_journal_commit_uncertain'); } } })({ purchaseId: seedId, operationId: seedId, stage: 'cleanup' });
      assert.deepEqual([res.status, res.diagnostics?.reservation, res.diagnostics?.reason, durableState(w)], ['agreement_pending', 'purchase_release_unproven', 'approval_view_unreadable', before]);
      await assertNoEndCalls(w, seedId);
    }
    // Step 4: 1 ms before deadline and invalid expiresAt
    for (const [label, fixedNow, corruptExpiry] of [['1 ms before deadline', seedDeadline - 1, false], ['non-date expiresAt', seedDeadline + 1000, true]]) {
      const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: START + HOUR / 60, realReconciliation: true, realHistoryPort: true });
      if (corruptExpiry) w.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run('not-a-date', seedId);
      const before = durableState(w), parts = lastStartResumeParts();
      const res = await createStartResume({ ...parts, clock: { now: () => fixedNow } })({ purchaseId: seedId, operationId: seedId, stage: 'cleanup' });
      assert.deepEqual([res.status, res.diagnostics?.reservation, durableState(w)], ['agreement_pending', 'purchase_release_unproven', before], label);
      await assertNoEndCalls(w, seedId);
    }
    // Step 5: readIssued result, throw, no source
    for (const [label, override] of [
      ['readIssued returns signed Agreement CREATE', parts => ({ protocol: { ...parts.protocol, readIssued: async () => ({ status: 'readback-only', noResend: true, records: [{ hash: 'a'.repeat(64), status: 'indeterminate' }] }) } })],
      ['readIssued throws', parts => ({ protocol: { ...parts.protocol, readIssued: async () => { throw coded('read_failed'); } } })],
      ['protocol without wallet source', parts => ({ protocol: { ...parts.protocol, supportsMode: () => false } })],
    ]) {
      const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: seedDeadline + 1000, realReconciliation: true, realHistoryPort: true });
      const before = durableState(w), parts = lastStartResumeParts();
      const res = await createStartResume({ ...parts, ...override(parts) })({ purchaseId: seedId, operationId: seedId, stage: 'cleanup' });
      assert.deepEqual([res.status, res.diagnostics?.reservation, durableState(w)], ['agreement_pending', 'purchase_release_unproven', before], label);
      await assertNoEndCalls(w, seedId);
    }
    // Real readIssued over reopened wallet journal with a signed commitment CREATE by this buyer for the same job.
    {
      const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: seedDeadline + 1000, realReconciliation: true, realHistoryPort: true });
      const op = w.readers.operation(seedId);
      await w.durableJournal.put('test-commitment-create', {
        stage: 'signed', hash: 'c'.repeat(64),
        signedTransaction: { hash: 'c'.repeat(64), content: { from: w.address, type: 'storageProgram', data: ['storageProgram', { operation: 'CREATE', data: { jobId: op.terms.protocol.jobId }, metadata: { logicalAddress: `dacs2:commitment:${op.terms.protocol.jobId}`, artifactKind: 'Commitment' } }] } },
      });
      const before = durableState(w);
      const res = await createStartResume(lastStartResumeParts())({ purchaseId: seedId, operationId: seedId, stage: 'cleanup' });
      assert.deepEqual([res.status, res.diagnostics?.reservation, res.diagnostics?.reason, durableState(w)], ['agreement_pending', 'purchase_release_unproven', 'anchor_issued', before]);
      await assertNoEndCalls(w, seedId);
    }
  });

  /** Changes the saved journal of a world as another writer of the file would. */
  const editJournal = change => async w => { const doc = JSON.parse(readFileSync(w.journalFile, 'utf8')); change(doc); writeFileSync(w.journalFile, JSON.stringify(doc)); await w.journal.open(); };

  await t.test('holds: endUnsentStart proof arms, gate run-incomplete, terminal statuses, journal behind readIssued, and no Approval 1', async t => {
    for (const [label, mutate] of [
      ['issued slot', async w => { const doc = JSON.parse(readFileSync(w.journalFile, 'utf8')); doc.useIntents[seedId]['1:anchor-create'].writeState = 'issued'; writeFileSync(w.journalFile, JSON.stringify(doc)); await w.journal.open(); }],
      ['retained walletAnchor', async w => { w.changeSaved(p => { p.walletAnchor = { jobId: w.readers.operation(seedId).terms.protocol.jobId }; }); }],
      ['unmatched anchor intent', async w => { w.ops.record(seedId, 'protocol_wallet_anchor_intent', { logicalAddress: 'addr', agreementHash: 'hash' }); }],
      ['unreadable history', async w => { w.on('readers.history', () => { throw coded('history_unreadable'); }); }],
      ['Approval 2 record', async w => { w.on('journal.approvalView', run => { const v = structuredClone(run()); v.approvals[seedId][2] = { binding: '{}', bindingHash: 'a'.repeat(64), closed: false }; return v; }); }],
      ['payment row bound to a transfer', editJournal(doc => { doc.reservations.find(r => r.purchaseId === seedId && r.stage === 'payment').binding = { operationId: seedId, reservedWriteId: 'dem-transfer:0x1:1' }; })],
      ['order record marked as claimed by the client', async w => { w.changeSaved(p => { p.walletAnchorClaimed = true; }); }],
      ...['agreementAnchor', 'payment'].flatMap(write => ['issued', 'done'].map(state => [`journal entry with ${write} ${state}`, editJournal(doc => {
        doc.entries[seedId] = { agreementAnchor: 'approved', payment: 'approved', [write]: state };
        if (state === 'issued') doc.active = seedId;
      })])),
    ]) {
      const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: seedDeadline + 1000, realReconciliation: true });
      await mutate(w);
      const before = durableState(w);
      const res = await createStartResume(lastStartResumeParts())({ purchaseId: seedId, operationId: seedId, stage: 'cleanup' });
      assert.deepEqual([res.status, res.diagnostics?.reservation, durableState(w)], ['agreement_pending', 'purchase_release_unproven', before], label);
      await assertNoEndCalls(w, seedId);
    }
    // Gate run-incomplete
    {
      const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: seedDeadline + 1000, realReconciliation: true, skipReconcileRun: true });
      const before = durableState(w);
      const res = await settle(createStartResume(lastStartResumeParts())({ purchaseId: seedId, operationId: seedId, stage: 'cleanup' }));
      assert.deepEqual([res.code, res.error?.step, durableState(w)], ['purchase_reconciliation_incomplete', 'run-incomplete', before]);
      await assertNoEndCalls(w, seedId);
    }
    // Terminal before deadline & other terminal past deadline
    for (const status of ['cancelled', 'agreement_rejected']) {
      const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: START + HOUR / 60, realReconciliation: true, realHistoryPort: true });
      w.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, seedId);
      const parts = lastStartResumeParts();
      const rs = createStartResume({ ...parts, clock: { now: () => seedDeadline - 1 } });
      for (const args of [{ purchaseId: seedId, operationId: seedId, stage: 'cleanup' }, { purchaseId: seedId, operationId: seedId, stage: 'agreementSubmit', approval: 1 }]) {
        const res = await rs(args);
        assert.deepEqual([res.status, res.diagnostics?.reservation], [status, 'purchase_release_unproven']);
      }
      await assertNoEndCalls(w, seedId);
    }
    // A finished purchase is only read: its answer is the saved purchase, and nothing that is saved changes.
    for (const status of ['terms_changed', 'payment_failed', 'superseded', 'payment_mismatch', 'settled_verified']) {
      const w = await createStartWorld(t, { home: copyDir(t, seed), startAt: seedDeadline + 1000, realReconciliation: true, realHistoryPort: true });
      w.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, seedId);
      const before = durableState(w), rs = createStartResume(lastStartResumeParts());
      for (const args of [{ purchaseId: seedId, operationId: seedId, stage: 'cleanup' }, { purchaseId: seedId, operationId: seedId, stage: 'agreementSubmit', approval: 1 }]) {
        const res = await settle(rs(args));
        assert.deepEqual([res.code, res.value?.status, res.value?.diagnostics], [null, status, undefined], `${status}, ${args.stage}`);
      }
      const { sellerRequests, messages } = w.effects();
      assert.deepEqual([durableState(w), sellerRequests, messages], [before, 0, 0], status);
      await assertNoEndCalls(w, seedId);
    }
    // Already released pair before deadline reports released without a call
    {
      const w = await createStartWorld(t, { realReconciliation: true });
      w.seller.refuse('begin', { status: 409, error: 'context_generated_at', message: 'stale' });
      const run = await finished(w, await w.buy());
      const closeBefore = w.count('guard.closeBinding'), relBefore = w.count('lane.releaseUnsentStart');
      const res = await createStartResume(lastStartResumeParts())({ purchaseId: run.id, operationId: run.id, stage: 'cleanup' });
      assert.deepEqual([res.status, res.diagnostics?.reservation, w.count('guard.closeBinding'), w.count('lane.releaseUnsentStart')], ['cancelled', 'released', closeBefore, relBefore]);
    }
    // Ended purchase that never reserved anything reports reservation none (not purchase_release_unproven) before deadline
    {
      const home = newHome(t), wholeOs = PRICE_OS + 2n * BigInt(CEILING_OS) + BigInt(CREATE_STORAGE_RESERVE_OS);
      const w = await createStartWorld(t, { home, limitOs: wholeOs, realReconciliation: true, answer(page, given) {
        new SpendLedger(join(home, 'state'), 10_000n * DEM, () => new Date(given.clock.now())).setUserLimit(1n);
        return 'approve';
      } });
      const refused = await finished(w, await w.buy());
      assert.equal(refused.answer.code, 'purchase_budget_cap_exceeded');
      await w.service.cancel({ accountId: w.accountId, operationId: refused.id });
      const rs = createStartResume(lastStartResumeParts());
      const beforeClose = await rs({ purchaseId: refused.id, operationId: refused.id, stage: 'cleanup' });
      assert.deepEqual([beforeClose.status, beforeClose.diagnostics?.ended, beforeClose.diagnostics?.reservation], ['cancelled', false, 'none']);
      await w.journal.withLock(owner => w.guard.closeBinding(owner, { purchaseId: refused.id, approval: 1 }));
      const afterClose = await rs({ purchaseId: refused.id, operationId: refused.id, stage: 'cleanup' });
      assert.deepEqual([afterClose.status, afterClose.diagnostics?.ended, afterClose.diagnostics?.reservation], ['cancelled', true, 'none']);
    }
    // Journal behind readIssued (empty source answers null, endUnsentStart proof still holds)
    {
      const home = newHome(t);
      const { signal, log } = await startChild(t, { home, killAt: { name: 'sent' } }).ended;
      assert.equal(signal, 'SIGKILL', log);
      await unlockKilled(home);
      const w = await createStartWorld(t, { home, startAt: START + 25 * HOUR });
      const cid = w.newest().id, before = durableState(w), parts = lastStartResumeParts();
      assert.notEqual(await w.protocol.readIssued(w.readers.operation(cid)), null);
      const res = await createStartResume({ ...parts, protocol: { ...parts.protocol, readIssued: async () => null } })({ purchaseId: cid, operationId: cid, stage: 'cleanup' });
      assert.deepEqual([res.status, res.diagnostics?.reservation, durableState(w)], ['agreement_pending', 'purchase_release_unproven', before]);
      await assertNoEndCalls(w, cid);
    }
    // No Approval 1 record writes no byte and makes no cancel call
    {
      const home = newHome(t);
      const { signal, log } = await startChild(t, { home, killAt: { name: 'guard.recordApproval1', when: 'before' } }).ended;
      assert.equal(signal, 'SIGKILL', log);
      await unlockKilled(home);
      const w = await createStartWorld(t, { home, startAt: START + 25 * HOUR, realReconciliation: true });
      const id = w.newest().id, before = durableState(w);
      const res = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
      assert.deepEqual([res.status, w.count('service.cancel'), w.count('guard.closeBinding'), w.count('lane.releaseUnsentStart'), durableState(w)], ['agreement_pending', 0, 0, 0, before]);
    }
  });
});
