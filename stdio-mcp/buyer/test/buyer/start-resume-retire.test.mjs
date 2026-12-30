// Tests that declining or expiring a first anchor page retires its plan so the same wallet can start a second purchase.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { anchorPages, BOTH, coded, finished, NOTHING, refuseRelease, runStart, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');

const NEW = { newPurchase: true }, OTHER = 'another-report';
const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-retire-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };

/** No stage is held any more, and the ledger freed each one once. */
const assertFreedOnce = (saved, { reservation }) => assert.deepEqual([reservation, saved.held, saved.debits.map(({ settlements }) => settlements.length)], ['released', [], [1, 1]]);

test('after the first anchor page is declined or expires the same wallet can approve a second purchase and reach its own anchor page', async t => {
  for (const [label, onAnchor, expectedStatus, expectedCode] of [
    ['declined', () => 'deny', 'cancelled', 'approval_declined'],
    ['expired', (world, page) => page.number === 1 ? (world.advance(300_001), 'leave') : 'deny', 'cancelled', 'approval_expired'],
  ]) await t.test(label, async t => {
    const run = await runStart(t, { onAnchor }), { world, view, saved } = run;
    assert.deepEqual([view?.outcome.code, run.operation.status, saved.approval1.closed, sentOf(run.effects)], [expectedCode, expectedStatus, true, NOTHING]);
    assert.deepEqual([world.count('bridgeWallet.authorizePaidWrite'), world.count('service.retireUnsentAgreementPlan'), world.count('lane.releaseUnsentStart')], [0, 1, 1]);
    assert.equal(view.diagnostics.plan, 'retired');
    assertFreedOnce(saved, view.diagnostics);
    // Second distinct purchase on the same wallet reaches its own capture and CREATE page, then stops on decline.
    const next = await finished(world, await world.buy(OTHER, NEW));
    assert.deepEqual([next.view?.outcome.code, anchorPages(world).length, world.count('guard.recordApproval1'), world.count('bridgeWallet.preparePaidWrite')], ['approval_declined', 2, 2, 2]);
    assert.notEqual(next.id, run.id);
    assert.deepEqual(sentOf(next.effects), NOTHING);
  });

  await t.test('negative control without retirement keeps the prepared plan fencing the wallet lane', async t => {
    const run = await runStart(t, { onAnchor: (world, page) => page.number === 1 ? (world.advance(Date.parse(world.newest().expiresAt) - world.clock.now() + 1), 'leave') : 'deny', before(world) { world.on('service.retireUnsentAgreementPlan', async () => ({ retired: false })); } });
    assert.equal(run.operation.status, 'expired');
    const prepared = (await run.world.durableJournal.entries()).map(([, row]) => row).filter(row => row?.stage === 'prepared');
    assert.equal(prepared.length, 1);
    // In sdk-new, agreement-create-claim.mjs lets a cancelled purchase retry release checks, while an expired one still skips a plan with a
    // saved refusal. With that saved, a second purchase of this wallet asks for its own CREATE and is stopped by the plan before any preview, page, permit or send.
    run.world.ops.record(run.id, 'protocol_wallet_anchor_release_refused', { planId: prepared[0].planId, code: 'agreement_plan_busy' });
    const { world } = run, next = await finished(world, await world.buy(OTHER, NEW));
    assert.notEqual(next.id, run.id);
    assert.deepEqual(world.readers.history(next.id).filter(({ type }) => type.startsWith('protocol_wallet_anchor_')).map(({ type, data }) => [type, data.reason]),
      [['protocol_wallet_anchor_intent', undefined], ['protocol_wallet_anchor_not_issued', 'wallet-fenced']]);
    assert.deepEqual([world.count('guard.recordApproval1'), world.count('bridgeWallet.preparePaidWrite'), anchorPages(world).length, world.count('bridgeWallet.authorizePaidWrite'), sentOf(world.effects())], [2, 1, 1, 0, NOTHING]);
    assert.doesNotMatch(next.view?.message ?? '', /was recorded|sent once/);
    run.world.on('service.retireUnsentAgreementPlan', null);
    assert.deepEqual(await run.world.service.retireUnsentAgreementPlan({ accountId: run.world.accountId, operationId: run.id }), { retired: true });
    assert.equal((await run.world.durableJournal.entries()).map(([, row]) => row).filter(row => row?.stage === 'prepared').length, 0);
  });

  await t.test('lost retirement reply is retried idempotently in same process and after restart before second purchase', async t => {
    for (const isRestart of [false, true]) await t.test(isRestart ? 'after restart' : 'same process', async t => {
      let failOnce = true;
      const home = newHome(t);
      const world = await createStartWorld(t, { home, realReconciliation: true, answer: page => page.kind === 'start' ? 'approve' : 'deny' });
      world.on('service.retireUnsentAgreementPlan', async run => {
        const res = await run();
        if (failOnce) { failOnce = false; throw coded('journal_io_error'); }
        return res;
      });
      // Before the restart the lane refuses too, so that the other process has the amounts left to free.
      if (isRestart) refuseRelease(world);
      const first = await finished(world, await world.buy());
      assert.equal(first.view?.diagnostics?.plan, 'journal_io_error');
      assert.deepEqual(first.saved.held, isRestart ? BOTH : []);
      const deadline = Date.parse(first.operation.expiresAt);
      if (!isRestart) {
        world.advance(deadline - world.clock.now() + 1000);
        const resumeStartStage = createStartResume(lastStartResumeParts());
        const ended = await resumeStartStage({ purchaseId: first.id, operationId: first.id, stage: 'agreementSubmit', approval: 1 });
        assert.equal(ended.diagnostics?.plan, 'retired');
        assertFreedOnce(await world.saved(first.id), ended.diagnostics);
        const next = await finished(world, await world.buy(OTHER, NEW));
        assert.deepEqual([next.view?.outcome.code, anchorPages(world).length], ['approval_declined', 2]);
      } else {
        await world.close();
        const { result: ended, log } = await startChild(t, { home, startAt: deadline + 1000, realReconciliation: true, realHistoryPort: true, resume: { purchaseId: first.id, stage: 'cleanup' } }).ended;
        assert.ok(ended, log);
        assert.equal(ended.diagnostics?.plan, 'retired');
        assertFreedOnce(ended.saved, ended.diagnostics);
        const again = await createStartWorld(t, { home, startAt: deadline + 2000, realReconciliation: true, answer: page => page.kind === 'start' ? 'approve' : 'deny' });
        assert.deepEqual((await again.saved(first.id)).debits, ended.saved.debits);
        const next = await finished(again, await again.buy(OTHER, NEW));
        assert.deepEqual([next.view?.outcome.code, anchorPages(again).length], ['approval_declined', 1]);
      }
    });
  });
});
