// Tests for failed bind recovery, interrupted Start resume in the same process vs restart readback, seller-held stage replay, and invalid-slot refusals.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { BOTH, coded, finished, NOTHING, ONE_CREATE, sentOf } from '../helpers/start-checks.mjs';
import { unclaimedText } from '../helpers/start-answers.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR, settle, START } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');

const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-live-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };
async function unlockKilled(home) {
  const { createPurchaseJournal } = await import('../../src/journal.mjs'), LOCK = '.purchase-lock';
  const file = join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK)));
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

test('a failed anchor bind holds both stages, then terminal restart releases them before opening a wallet', async t => {
  const home = newHome(t);
  const world = await createStartWorld(t, { home, realReconciliation: true });
  world.on('lane.bindReservedWrite', () => { throw coded('purchase_reservation_unbound'); });
  const first = await finished(world, await world.buy());
  assert.deepEqual([first.answer.code, first.view?.outcome.code, first.view?.next, first.view?.message, first.saved.held, sentOf(first.effects)], [null, 'purchase_reservation_unbound', 'none', unclaimedText(first.operation.expiresAt), BOTH, NOTHING]);
  const id = first.id, deadline = Date.parse(first.operation.expiresAt);
  const resumeStartStage = createStartResume(lastStartResumeParts());
  const retry = await settle(resumeStartStage({ purchaseId: id, operationId: id, stage: 'agreementBeginRequest', approval: 1 }));
  assert.deepEqual([retry.code, world.count('guard.recordApproval1'), world.count('adapter.walletFor'), sentOf(world.effects())], ['purchase_reservation_unbound', 1, 0, NOTHING]);
  assert.deepEqual((await world.saved(id)).held, BOTH);

  await world.close();
  const again = await createStartWorld(t, { home, startAt: deadline + 1000, realReconciliation: true });
  await again.service.cancel({ accountId: again.accountId, operationId: id }).catch(error => { if (error?.code !== 'invalid_state') throw error; });
  assert.equal(again.readers.operation(id).status, 'expired');
  const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementBeginRequest', approval: 1 });
  assert.deepEqual([ended.status, (await again.saved(id)).held, (await again.saved(id)).approval1.closed], ['expired', [], true]);
  assert.deepEqual([again.count('guard.requireOpenApproval'), again.count('adapter.walletFor'), again.count('lane.releaseUnsentStart')], [0, 0, 1]);
});

test('an interrupted Start reuses the saved approval and binds once in this process while a restart only reads back', async t => {
  for (const [label, cutName] of [
    ['after Approval 1 before reservation', 'lane.reserveForPurchase'],
    ['after reservation before bind', 'lane.bindReservedWrite'],
  ]) await t.test(label, async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    let failOnce = true;
    world.on(cutName, async run => {
      if (failOnce) { failOnce = false; throw coded('interrupted'); }
      return run();
    });
    const first = await finished(world, await world.buy());
    // Once the amounts are reserved, the answer is a view that names them.
    assert.deepEqual([first.answer.code, first.view?.outcome.code, first.view?.message], cutName === 'lane.reserveForPurchase' ? ['interrupted', undefined, undefined] : [null, 'interrupted', unclaimedText(first.operation.expiresAt)]);
    const id = first.id, savedBefore = await world.saved(id);
    assert.ok(savedBefore.approval1);
    assert.equal(savedBefore.reservations.length, cutName === 'lane.reserveForPurchase' ? 0 : 2);
    const resumed = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementBeginRequest', approval: 1 });
    assert.deepEqual([resumed.status, world.count('guard.recordApproval1'), world.count('lane.bindReservedWrite'), sentOf(world.effects())], ['awaiting_approval', 1, cutName === 'lane.bindReservedWrite' ? 2 : 1, ONE_CREATE]);
    assert.equal((await world.saved(id)).reservations.length, 2);

    const home = newHome(t);
    const { signal, log } = await startChild(t, { home, killAt: { name: cutName, when: 'before' } }).ended;
    assert.equal(signal, 'SIGKILL', log);
    await unlockKilled(home);
    const reopened = await createStartWorld(t, { home, startAt: START + HOUR / 60, realReconciliation: true });
    const crashedId = reopened.newest().id, saved = await reopened.saved(crashedId), beforeState = durableState(reopened);
    assert.ok(saved.approval1 && !saved.approval1.closed);
    assert.equal(saved.reservations.length, cutName === 'lane.reserveForPurchase' ? 0 : 2);
    assert.equal(saved.reservations[0]?.binding ?? null, null);
    assert.equal(reopened.readers.operation(crashedId).id, crashedId);
    assert.ok(Array.isArray(reopened.readers.history(crashedId)));
    assert.equal(typeof reopened.readers.token(crashedId), 'string');
    reopened.readers.operationByKey('nonexistent');
    const cleaned = await createStartResume(lastStartResumeParts())({ purchaseId: crashedId, operationId: crashedId, stage: 'cleanup' });
    assert.equal(cleaned.status, 'agreement_pending');
    assert.deepEqual([reopened.count('lane.reserveForPurchase'), reopened.count('lane.bindReservedWrite'), reopened.count('adapter.walletFor'), reopened.pages.length, sentOf(reopened.effects()), reopened.effects().sellerRequests], [0, 0, 0, 0, NOTHING, 0]);
    assert.deepEqual(durableState(reopened), beforeState);
  });
});

test('each seller-held Start stage resumes from authenticated retained answers under an open approval without another reservation or seller send', async t => {
  const world = await createStartWorld(t, { realReconciliation: true });
  let failOnce = true;
  world.on('service.agreementBeginAccept', async run => {
    if (failOnce) { failOnce = false; const res = await run(); throw coded('network_timeout', String(res.claim)); }
    return run();
  });
  const first = await finished(world, await world.buy());
  assert.equal(first.operation.status, 'agreement_pending');
  const id = first.id, sellerBefore = world.seller.requests.length;
  const resumed = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementBeginAccept', approval: 1 });
  assert.equal(resumed.status, 'awaiting_approval');
  assert.equal(world.seller.requests.filter(r => r === 'begin').length, 1);
  assert.ok(sellerBefore >= 1);
  assert.deepEqual([world.count('guard.recordApproval1'), sentOf(world.effects()), (await world.saved(id)).reservations.length], [1, ONE_CREATE, 2]);

  const home = newHome(t);
  const { signal, log } = await startChild(t, { home, killAt: { name: 'service.agreementIdentity', when: 'before' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(home);
  const reopened = await createStartWorld(t, { home, startAt: START + HOUR / 60, realReconciliation: true });
  const crashedId = reopened.newest().id, beforeState = durableState(reopened);
  assert.equal(reopened.readers.operation(crashedId).id, crashedId);
  assert.ok(Array.isArray(reopened.readers.history(crashedId)));
  assert.equal(typeof reopened.readers.token(crashedId), 'string');
  reopened.readers.operationByKey('nonexistent');
  assert.deepEqual([reopened.seller.requests.length, reopened.count('lane.reserveForPurchase'), reopened.count('adapter.walletFor'), reopened.pages.length, sentOf(reopened.effects()), (await reopened.saved(crashedId)).record], [0, 0, 0, 0, NOTHING, null]);
  assert.deepEqual(durableState(reopened), beforeState);
});

test('a missing full request, changed parts or closed approval refuses before wallet and seller work', async t => {
  await t.test('missing kept original request refuses approval_intent_invalid', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('service.agreementDelegation', () => { world.stop('pause'); throw coded('writes_stopped'); });
    const first = await finished(world, await world.buy());
    world.stop(null);
    const id = first.id;
    const before = { messages: world.effects().messages, seller: world.seller.requests.length, pages: world.pages.length };
    // Projection-only retained answer (missing full original request) refuses approval_intent_invalid before wallet and seller work.
    const parts = lastStartResumeParts();
    const res = await settle(createStartResume({ ...parts, guard: { ...parts.guard, retained: async () => ({ material: {} }) } })({ purchaseId: id, operationId: id, stage: 'agreementDelegation', approval: 1 }));
    assert.equal(res.code, 'approval_intent_invalid');
    assert.deepEqual([world.effects().messages, world.seller.requests.length, world.pages.length, sentOf(world.effects())], [before.messages, before.seller, before.pages, NOTHING]);
    // Corrupting the kept request on disk is also refused with approval_intent_invalid before any step can open.
    const doc = JSON.parse(readFileSync(world.journalFile, 'utf8'));
    delete doc.useIntents[id]['1:delegation'].request;
    writeFileSync(world.journalFile, JSON.stringify(doc));
    await assert.rejects(world.journal.open(), { code: 'approval_intent_invalid' });
  });

  await t.test('changed reservation part refuses before wallet and seller work', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('service.agreementIdentity', () => { world.stop('pause'); throw coded('writes_stopped'); });
    const first = await finished(world, await world.buy());
    world.stop(null);
    const id = first.id;
    const row = world.db.prepare('SELECT terms FROM operations WHERE id = ?').get(id);
    const terms = JSON.parse(row.terms);
    terms.price.amountOs = '2500000001';
    world.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(terms), id);
    const walletBefore = world.count('adapter.walletFor'), sellerBefore = world.seller.requests.length;
    const res = await settle(createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementIdentity', approval: 1 }));
    assert.ok(['approval_material_invalid', 'purchase_reservation_key_conflict'].includes(res.code), res.code);
    assert.deepEqual([world.count('adapter.walletFor'), world.seller.requests.length, sentOf(world.effects())], [walletBefore, sellerBefore, NOTHING]);
    world.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(row.terms, id);
    const parts = lastStartResumeParts();
    const res2 = await settle(createStartResume({ ...parts, lane: { ...parts.lane, reserveForPurchase: () => { throw coded('purchase_reservation_key_conflict'); } } })({ purchaseId: id, operationId: id, stage: 'agreementIdentity', approval: 1 }));
    assert.equal(res2.code, 'purchase_reservation_key_conflict');
    assert.deepEqual([world.count('adapter.walletFor'), world.seller.requests.length], [walletBefore, sellerBefore]);
  });

  await t.test('closed Approval 1 refuses approval_binding_closed before wallet and seller work', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('service.agreementIdentity', () => { world.stop('pause'); throw coded('writes_stopped'); });
    const first = await finished(world, await world.buy());
    world.stop(null);
    const id = first.id;
    await world.journal.withLock(owner => world.guard.closeBinding(owner, { purchaseId: id, approval: 1 }));
    const walletBefore = world.count('adapter.walletFor'), sellerBefore = world.seller.requests.length;
    const res = await settle(createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementIdentity', approval: 1 }));
    assert.equal(res.code, 'approval_binding_closed');
    assert.deepEqual([world.count('adapter.walletFor'), world.seller.requests.length, sentOf(world.effects())], [walletBefore, sellerBefore, NOTHING]);
  });

  await t.test('purchase ended between the two locks refuses invalid_state before wallet and seller work', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('service.agreementIdentity', () => { world.stop('pause'); throw coded('writes_stopped'); });
    const first = await finished(world, await world.buy());
    world.stop(null);
    const id = first.id;
    const parts = lastStartResumeParts();
    let locks = 0;
    const wrapped = createStartResume({
      ...parts,
      runStepFrame: input => parts.runStepFrame({
        ...input,
        async record(ctx) {
          if (++locks === 1) {
            await world.service.cancel({ accountId: world.accountId, operationId: id });
            return input.record({ ...ctx, operation: world.readers.operation(id) });
          }
          return input.record(ctx);
        },
      }),
    });
    const reqOpenBefore = world.count('guard.requireOpenApproval'), reserveBefore = world.count('lane.reserveForPurchase'), walletBefore = world.count('adapter.walletFor'), sellerBefore = world.seller.requests.length;
    const res = await settle(wrapped({ purchaseId: id, operationId: id, stage: 'agreementIdentity', approval: 1 }));
    assert.equal(res.code, 'invalid_state');
    assert.deepEqual([world.count('guard.requireOpenApproval'), world.count('lane.reserveForPurchase'), world.count('adapter.walletFor'), world.seller.requests.length, sentOf(world.effects())], [reqOpenBefore, reserveBefore, walletBefore, sellerBefore, NOTHING]);
  });
});
