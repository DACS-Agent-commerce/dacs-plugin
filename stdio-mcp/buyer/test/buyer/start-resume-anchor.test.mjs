// Tests for used anchor-slot rules, anchorReopen with prepared or recorded slots, and resuming after the client left the anchor page.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { anchorPages, BOTH, coded, finished, NOTHING, ONE_CREATE, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR, settle, START } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');

const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-anchor-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };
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

test('a used anchor slot needs the full retained request for live continuation and gets no permit after restart', async t => {
  const home = newHome(t);
  const world = await createStartWorld(t, { home, realReconciliation: true });
  world.on('bridgeWallet.authorizePaidWrite', () => { world.stop('pause'); throw coded('writes_stopped'); });
  const first = await finished(world, await world.buy());
  const id = first.id, deadline = Date.parse(first.operation.expiresAt);
  world.stop(null);
  assert.deepEqual([first.operation.status, (await world.saved(id)).writeState], ['agreement_pending', 'approved']);

  const beforeCounts = { previews: world.count('bridgeWallet.preparePaidWrite'), pages: world.pages.length, permits: world.count('bridgeWallet.authorizePaidWrite'), claims: world.count('guard.claimPreparedWrite') };
  const resumeStartStage = createStartResume(lastStartResumeParts());
  const held = await resumeStartStage({ purchaseId: id, operationId: id, stage: 'agreementSubmit', approval: 1 });
  assert.equal(held.status, 'agreement_pending');
  assert.deepEqual([world.count('bridgeWallet.preparePaidWrite'), world.pages.length, world.count('bridgeWallet.authorizePaidWrite'), world.count('guard.claimPreparedWrite')], [beforeCounts.previews, beforeCounts.pages, beforeCounts.permits, beforeCounts.claims]);

  const kept = await world.guard.retained({ purchaseId: id, approval: 1, kind: 'anchor-create' });
  await world.journal.withLock(async owner => {
    const reg = await world.lane.registerStep(owner, { purchaseId: id, operationId: id, stages: ['anchor'] });
    const step = world.guard.beginStep(owner, { purchaseId: id, operationId: id, deadlineAt: deadline, approval: 1, stillCovers: s => reg.stillCovers(s) });
    try {
      assert.equal((await settle(world.guard.claimPreparedWrite(owner, { purchaseId: id, operationId: id, approval: 1, kind: 'anchor-create' }))).code, 'approval_write_spent');
      assert.equal((await settle(world.guard.refreshPreparedWrite(owner, { purchaseId: id, operationId: id, approval: 1, kind: 'anchor-create', content: kept.content, material: { createPreimage: kept.originalRequest.params[0].transaction.content.data[1], feeCeilingOs: kept.content.content.feeCeilingOs }, originalRequest: kept.originalRequest }))).code, 'approval_write_spent');
    } finally { step.end(); reg.release(); }
  });

  // 1 ms before deadline: zero cancel, close, release, retirement calls.
  const parts = lastStartResumeParts();
  let fixedNow = deadline - 1;
  const fixedResume = createStartResume({ ...parts, clock: { now: () => fixedNow } });
  const preDeadline = await fixedResume({ purchaseId: id, operationId: id, stage: 'agreementSubmit', approval: 1 });
  assert.equal(preDeadline.status, 'agreement_pending');
  assert.deepEqual([world.count('service.cancel'), world.count('service.retireUnsentAgreementPlan'), world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], [0, 0, 0, 0]);

  // At the deadline: saves expired once, retires plan once, closes Approval 1 once, asks lane once, zero wallet openings/pages/seller requests.
  fixedNow = deadline;
  world.advance(deadline - world.clock.now() + 10);
  const walletBefore = world.count('adapter.walletFor'), sellerBefore = world.seller.requests.length, pagesBefore = world.pages.length;
  const atDeadline = await fixedResume({ purchaseId: id, operationId: id, stage: 'agreementSubmit', approval: 1 });
  assert.deepEqual([atDeadline.status, (await world.saved(id)).approval1.closed], ['expired', true]);
  assert.deepEqual([world.count('service.cancel'), world.count('service.retireUnsentAgreementPlan'), world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], [1, 1, 1, 1]);
  assert.deepEqual([world.count('adapter.walletFor'), world.seller.requests.length, world.pages.length], [walletBefore, sellerBefore, pagesBefore]);
  // Each stage is freed once.
  const freed = await world.saved(id);
  assert.deepEqual([atDeadline.diagnostics.reservation, freed.held, freed.debits.map(({ settlements }) => settlements.length)], ['released', [], [1, 1]]);

  await t.test('at deadline with issued slot makes zero end calls', async t => {
    const w = await createStartWorld(t, { realReconciliation: true });
    w.on('guard.finalCheck', (run, { phase }) => { if (phase === 'broadcastTx') throw coded('stop_after_claim'); return run(); });
    const f = await finished(w, await w.buy());
    assert.equal((await w.saved(f.id)).writeState, 'issued');
    w.advance(Date.parse(f.operation.expiresAt) - w.clock.now() + 1000);
    await settle(createStartResume(lastStartResumeParts())({ purchaseId: f.id, operationId: f.id, stage: 'agreementSubmit', approval: 1 }));
    assert.deepEqual([w.count('service.cancel'), w.count('service.retireUnsentAgreementPlan'), w.count('guard.closeBinding'), w.count('lane.releaseUnsentStart')], [0, 0, 0, 0]);
  });

  await t.test('at deadline with saved anchorReceipt makes zero end calls', async t => {
    const w = await createStartWorld(t, { realReconciliation: true });
    w.on('savedPurchases.savePurchase', () => { throw coded('stop_before_close'); });
    const f = await finished(w, await w.buy());
    assert.ok(f.operation.state.protocol.agreement?.anchorReceipt);
    assert.equal((await w.saved(f.id)).approval1.closed === true, false);
    w.advance(Date.parse(f.operation.expiresAt) - w.clock.now() + 1000);
    await settle(createStartResume(lastStartResumeParts())({ purchaseId: f.id, operationId: f.id, stage: 'agreementSubmit', approval: 1 }));
    assert.deepEqual([w.count('service.cancel'), w.count('service.retireUnsentAgreementPlan'), w.count('guard.closeBinding'), w.count('lane.releaseUnsentStart')], [0, 0, 0, 0]);
  });

  await t.test('after crash retained anchor slot reads back with zero previews, permits or sends', async t => {
    const crashHome = newHome(t);
    const { signal, log } = await startChild(t, { home: crashHome, killAt: { name: 'guard.recordPreparedWrite', when: 'after' } }).ended;
    assert.equal(signal, 'SIGKILL', log);
    await unlockKilled(crashHome);
    const reopened = await createStartWorld(t, { home: crashHome, startAt: START + HOUR / 60, realReconciliation: true, realHistoryPort: true });
    const cid = reopened.newest().id;
    const retained = await reopened.guard.retained({ purchaseId: cid, approval: 1, kind: 'anchor-create' });
    assert.deepEqual([retained.operationId, retained.writeState, retained.originalRequest.method], [cid, 'approved', 'sendTransaction']);
    assert.deepEqual([reopened.count('bridgeWallet.preparePaidWrite'), reopened.count('bridgeWallet.authorizePaidWrite'), sentOf(reopened.effects())], [0, 0, NOTHING]);

    // Past the deadline another process ends it and frees each stage once. A third one finds nothing left to free.
    assert.deepEqual((await reopened.saved(cid)).held, BOTH);
    const startAt = Date.parse(reopened.newest().expiresAt) + 1000;
    await reopened.close();
    for (const after of [0, 1000]) {
      const { result, log: endLog } = await startChild(t, { home: crashHome, startAt: startAt + after, realReconciliation: true, realHistoryPort: true, resume: { stage: 'cleanup' } }).ended;
      assert.ok(result, endLog);
      assert.deepEqual([result.status, result.diagnostics.reservation, result.saved.held, result.saved.debits.map(({ settlements }) => settlements.length), result.counts.walletFor, sentOf(result.effects)], ['expired', 'released', [], [1, 1], 0, NOTHING]);
    }
  });
});

test('a prepared anchor asks on a new page and sends one CREATE while a recorded slot sends nothing', async t => {
  for (const stage of ['agreementSubmit', 'anchorReopen']) await t.test(`prepared plan without anchor-create record (${stage})`, async t => {
    const world = await createStartWorld(t, { realReconciliation: true, answer: page => page.kind === 'start' ? 'approve' : page.number === 1 ? (page.handle.cancel(), 'leave') : 'approve' });
    const first = await finished(world, await world.buy());
    assert.deepEqual([first.operation.status, sentOf(first.effects), (await world.saved(first.id)).writeState], ['agreement_pending', NOTHING, null]);
    const done = await createStartResume(lastStartResumeParts())({ purchaseId: first.id, operationId: first.id, stage, approval: 1 });
    assert.deepEqual([done.status, sentOf(world.effects()), world.node.included.length, anchorPages(world).length], ['awaiting_approval', ONE_CREATE, 1, 2]);
  });

  await t.test('anchorReopen with approved or unreadable slot sends nothing', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('bridgeWallet.authorizePaidWrite', () => { world.stop('pause'); throw coded('writes_stopped'); });
    const first = await finished(world, await world.buy());
    world.stop(null);
    assert.equal((await world.saved(first.id)).writeState, 'approved');
    const before = { pages: world.pages.length, permits: world.count('bridgeWallet.authorizePaidWrite'), claims: world.count('guard.claimPreparedWrite') };
    const rs = createStartResume(lastStartResumeParts());
    const held = await rs({ purchaseId: first.id, operationId: first.id, stage: 'anchorReopen', approval: 1 });
    assert.equal(held.status, 'agreement_pending');
    assert.deepEqual([world.pages.length, world.count('bridgeWallet.authorizePaidWrite'), world.count('guard.claimPreparedWrite'), sentOf(world.effects())], [before.pages, before.permits, before.claims, NOTHING]);

    world.on('guard.retained', (run, input) => { if (input.kind === 'anchor-create') throw coded('approval_write_unknown'); return run(); });
    const res = await settle(rs({ purchaseId: first.id, operationId: first.id, stage: 'anchorReopen', approval: 1 }));
    assert.equal(res.code, 'approval_intent_invalid');
    assert.deepEqual([world.pages.length, world.count('bridgeWallet.authorizePaidWrite'), world.count('guard.claimPreparedWrite'), sentOf(world.effects())], [before.pages, before.permits, before.claims, NOTHING]);
  });

  await t.test('anchorReopen with issued slot sends nothing', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('guard.finalCheck', (run, { phase }) => { if (phase === 'broadcastTx') throw coded('stop_after_claim'); return run(); });
    const first = await finished(world, await world.buy());
    assert.deepEqual([(await world.saved(first.id)).writeState, sentOf(first.effects)], ['issued', { ...ONE_CREATE, broadcasts: 0 }]);
    const before = { pages: world.pages.length, permits: world.count('bridgeWallet.authorizePaidWrite'), claims: world.count('guard.claimPreparedWrite') };
    const held = await createStartResume(lastStartResumeParts())({ purchaseId: first.id, operationId: first.id, stage: 'anchorReopen', approval: 1 });
    assert.equal(held.status, 'agreement_pending');
    assert.deepEqual([world.pages.length, world.count('bridgeWallet.authorizePaidWrite'), world.count('guard.claimPreparedWrite'), sentOf(world.effects())], [before.pages, before.permits, before.claims, sentOf(first.effects)]);
  });

  await t.test('anchorReopen with the saved readback returns that purchase and sends nothing more', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('savedPurchases.savePurchase', () => { throw coded('stop_before_close'); });
    const first = await finished(world, await world.buy());
    assert.ok(first.operation.state.protocol.agreement?.anchorReceipt);
    assert.equal(first.saved.record, null);
    world.on('savedPurchases.savePurchase', null);
    const asked = world.seller.requests.length, pages = world.pages.length;
    const done = await createStartResume(lastStartResumeParts())({ purchaseId: first.id, operationId: first.id, stage: 'anchorReopen', approval: 1 });
    assert.deepEqual(done.state.protocol.agreement.anchorReceipt, first.operation.state.protocol.agreement.anchorReceipt);
    assert.deepEqual([sentOf(world.effects()), world.pages.length, world.seller.requests.length], [ONE_CREATE, pages, asked]);
    const saved = await world.saved(first.id);
    assert.deepEqual([saved.record, saved.record?.payment, saved.held], [saved.entry, 'approved', ['anchor', 'payment']]);
  });

  await t.test('anchorReopen with unmatched anchor intent sends nothing', async t => {
    const world = await createStartWorld(t, { realReconciliation: true, answer: page => page.kind === 'start' ? 'approve' : (page.handle.cancel(), 'leave') });
    const first = await finished(world, await world.buy());
    assert.deepEqual([first.operation.status, (await world.saved(first.id)).writeState], ['agreement_pending', null]);
    world.ops.record(first.id, 'protocol_wallet_anchor_intent', { logicalAddress: 'addr', agreementHash: 'hash' });
    const before = { pages: world.pages.length, permits: world.count('bridgeWallet.authorizePaidWrite'), claims: world.count('guard.claimPreparedWrite') };
    const held = await createStartResume(lastStartResumeParts())({ purchaseId: first.id, operationId: first.id, stage: 'anchorReopen', approval: 1 });
    assert.equal(held.status, 'agreement_pending');
    assert.deepEqual([world.pages.length, world.count('bridgeWallet.authorizePaidWrite'), world.count('guard.claimPreparedWrite'), sentOf(world.effects())], [before.pages, before.permits, before.claims, NOTHING]);
  });
});

test('after the client left the anchor page the same process asks again for the same purchase', async t => {
  for (const secondAnswer of ['approve', 'deny']) await t.test(`second page ${secondAnswer}d`, async t => {
    const world = await createStartWorld(t, { realReconciliation: true, answer: page => page.kind === 'start' ? 'approve' : page.number === 1 ? (page.handle.cancel(), 'leave') : secondAnswer });
    const first = await finished(world, await world.buy());
    const id = first.id;
    assert.deepEqual([first.operation.status, sentOf(first.effects), (await world.saved(id)).writeState], ['agreement_pending', NOTHING, null]);
    const done = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementSubmit', approval: 1 });
    assert.deepEqual([world.count('guard.recordApproval1'), (await world.saved(id)).reservations.length, anchorPages(world).length], [1, 2, 2]);
    if (secondAnswer === 'approve') assert.deepEqual([done.status, sentOf(world.effects()), world.node.included.length], ['awaiting_approval', ONE_CREATE, 1]);
    else assert.deepEqual([done.status, sentOf(world.effects()), (await world.saved(id)).approval1.closed, (await world.saved(id)).held, done.diagnostics], ['cancelled', NOTHING, true, [], { ended: true, plan: 'retired', reservation: 'released' }]);
  });

  await t.test('control: after restart cleanup before deadline opens no page and changes nothing', async t => {
    const home = newHome(t);
    const world = await createStartWorld(t, { home, realReconciliation: true, answer: page => page.kind === 'start' ? 'approve' : (page.handle.cancel(), 'leave') });
    const first = await finished(world, await world.buy());
    const id = first.id;
    await world.close();
    const reopened = await createStartWorld(t, { home, startAt: START + HOUR / 60, realReconciliation: true, realHistoryPort: true });
    const beforeState = durableState(reopened);
    const res = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'cleanup' });
    assert.deepEqual([res.status, reopened.pages.length, reopened.count('adapter.walletFor'), sentOf(reopened.effects())], ['agreement_pending', 0, 0, NOTHING]);
    assert.deepEqual(durableState(reopened), beforeState);
  });
});
