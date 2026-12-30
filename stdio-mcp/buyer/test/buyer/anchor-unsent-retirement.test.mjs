import assert from 'node:assert/strict';
import test from 'node:test';
import { coded, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { FAULTS, REAL, released, standing } from '../helpers/unsent-anchor.mjs';
import { fileWithheldOrder } from './unsent-withheld.mjs';

test('a direct release uses the withheld order proof when the plan store returns', async t => {
  const { world, id } = await runStart(t, { ...REAL, before(given) {
    FAULTS.connection(given);
    given.on('service.retireUnsentAgreementPlan', () => { throw coded('store_unavailable'); });
  } });
  assert.ok(world.count('service.retireUnsentAgreementPlan') > 0);
  await fileWithheldOrder(world, id);
  world.on('service.retireUnsentAgreementPlan', null);
  // A direct call exposes the reason if the client refuses the saved evidence.
  try {
    assert.equal(await world.journal.withLock(owner => world.reconciliation.release(owner, id)), true);
  } catch (error) {
    const reasons = [];
    for (let reason = error; reason && reasons.length < 5; reason = reason.cause)
      reasons.push([reason.code, reason.stack?.split('\n').slice(0, 6).join('\n')].join(' '));
    assert.fail(reasons.join('\n'));
  }
  assert.deepEqual([await standing(world, id), sentOf(world.effects())], [released(), NOTHING]);
});
