// Tests that declining or expiring a first anchor page retires its plan so the same wallet can start a second purchase.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { anchorPages, coded, finished, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');

const NEW = { newPurchase: true }, OTHER = 'another-report';
const newHome = t => { const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-retire-'))); t.after(() => rmSync(home, { recursive: true, force: true })); return home; };

test('after the first anchor page is declined or expires the same wallet can approve a second purchase and reach its own anchor page', async t => {
  for (const [label, onAnchor, expectedStatus, expectedCode] of [
    ['declined', () => 'deny', 'cancelled', 'approval_declined'],
    ['expired', (world, page) => page.number === 1 ? (world.advance(300_001), 'leave') : 'deny', 'cancelled', 'approval_expired'],
  ]) await t.test(label, async t => {
    const run = await runStart(t, { onAnchor }), { world, view, saved } = run;
    assert.deepEqual([view?.outcome.code, run.operation.status, saved.approval1.closed, sentOf(run.effects)], [expectedCode, expectedStatus, true, NOTHING]);
    assert.deepEqual([world.count('bridgeWallet.authorizePaidWrite'), world.count('service.retireUnsentAgreementPlan'), world.count('lane.releaseUnsentStart')], [0, 1, 1]);
    assert.equal(view.diagnostics.plan, 'retired');
    // Second distinct purchase on the same wallet reaches its own capture and CREATE page, then stops on decline.
    const next = await finished(world, await world.buy(OTHER, NEW));
    assert.deepEqual([next.view?.outcome.code, anchorPages(world).length, world.count('guard.recordApproval1'), world.count('bridgeWallet.preparePaidWrite')], ['approval_declined', 2, 2, 2]);
    assert.notEqual(next.id, run.id);
    assert.deepEqual(sentOf(next.effects), NOTHING);
  });

  await t.test('negative control without retirement keeps the prepared plan fencing the wallet lane', async t => {
    const run = await runStart(t, { onAnchor: () => 'deny', before(world) { world.on('service.retireUnsentAgreementPlan', async () => ({ retired: false })); } });
    assert.equal(run.operation.status, 'cancelled');
    const prepared = (await run.world.durableJournal.entries()).map(([, row]) => row).filter(row => row?.stage === 'prepared');
    assert.equal(prepared.length, 1);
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
      const first = await finished(world, await world.buy());
      assert.equal(first.view?.diagnostics?.plan, 'journal_io_error');
      const deadline = Date.parse(first.operation.expiresAt);
      if (!isRestart) {
        world.advance(deadline - world.clock.now() + 1000);
        const resumeStartStage = createStartResume(lastStartResumeParts());
        const ended = await resumeStartStage({ purchaseId: first.id, operationId: first.id, stage: 'agreementSubmit', approval: 1 });
        assert.equal(ended.diagnostics?.plan, 'retired');
        const next = await finished(world, await world.buy(OTHER, NEW));
        assert.deepEqual([next.view?.outcome.code, anchorPages(world).length], ['approval_declined', 2]);
      } else {
        await world.close();
        const again = await createStartWorld(t, { home, startAt: deadline + 1000, realReconciliation: true, answer: page => page.kind === 'start' ? 'approve' : 'deny' });
        const resumeStartStage = createStartResume(lastStartResumeParts());
        const ended = await resumeStartStage({ purchaseId: first.id, operationId: first.id, stage: 'cleanup' });
        assert.equal(ended.diagnostics?.plan, 'retired');
        const next = await finished(again, await again.buy(OTHER, NEW));
        assert.deepEqual([next.view?.outcome.code, anchorPages(again).length], ['approval_declined', 1]);
      }
    });
  });
});
