// Tests that each Start stage continues at its own call without repeating earlier seller requests or signatures.
import assert from 'node:assert/strict';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { anchorPages, coded, finished, ONE_CREATE, sentOf } from '../helpers/start-checks.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');

test('each Start stage continues at its own call and repeats no earlier seller request or signature', async t => {
  const STAGES = [
    ['agreementBeginRequest', 'service.agreementBeginRequest', []],
    ['agreementBeginAccept', 'service.agreementBeginAccept', ['session-begin']],
    ['agreementIdentity', 'service.agreementIdentity', []],
    ['agreementDelegation', 'service.agreementDelegation', ['delegation']],
    ['agreementIdentityAccept', 'service.agreementIdentityAccept', ['identity-presentation']],
    ['agreementContextAccept', 'service.agreementContextAccept', ['identity-presentation']],
    ['agreementPlan', 'service.agreementPlan', ['identity-presentation']],
    ['agreementSubmit', 'service.agreementSubmit', ['agreement-signature', 'anchor-create']],
  ];
  for (const [stage, stopHook, expectedSlots] of STAGES) await t.test(stage, async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    let stopped = false, seenCalls = 0;
    world.on(stopHook, async run => {
      if (stopHook === 'service.agreementBeginRequest' && ++seenCalls === 1) return run();
      if (!stopped) { stopped = true; world.stop('pause'); throw coded('writes_stopped'); }
      return run();
    });
    const first = await finished(world, await world.buy());
    assert.equal(first.operation.status, 'agreement_pending');
    world.stop(null);
    world.on(stopHook, null);
    const id = first.id, checked = [];
    const parts = lastStartResumeParts();
    const observed = createStartResume({
      ...parts,
      startWork: input => parts.startWork({
        ...input,
        beforeUsedSlot: async slot => { checked.push(slot.kind); return input.beforeUsedSlot(slot); },
      }),
    });
    const res = await observed({ purchaseId: id, operationId: id, stage, approval: 1 });
    assert.deepEqual([res.status, sentOf(world.effects()), anchorPages(world).length], ['awaiting_approval', ONE_CREATE, 1]);
    for (const route of ['begin', 'bootstrap', 'identity']) {
      assert.equal(world.seller.requests.filter(r => r === route).length, 1, `${stage}: route ${route}`);
    }
    assert.deepEqual(checked, expectedSlots);
  });

  await t.test('unknown stage refuses invalid_state', async t => {
    await createStartWorld(t, { realReconciliation: true });
    const parts = lastStartResumeParts();
    assert.throws(() => parts.startWork({ purchaseId: 'pur_' + 'a'.repeat(16), operationId: 'pur_' + 'a'.repeat(16), approval: 1, stage: 'unknownStage' }), { code: 'invalid_state' });
  });
});
