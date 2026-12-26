import assert from 'node:assert/strict';
import test from 'node:test';
import { MANY } from '../helpers/buyer-world.mjs';
import { createScenarioFixture, resultOf } from '../helpers/scenario-fixture.mjs';

test('the registered buy tool enters Start only for a page answer of boolean true', async t => {
  const fixture = await createScenarioFixture();
  t.after(() => fixture.dispose());
  const scenario = new URL('../helpers/server-page-answer.mjs', import.meta.url).href;
  const decisions = [true, false, 'true', 'approved', 1, { approved: true }, null];
  const rows = await resultOf(fixture, scenario, { decisions, purchaseLimits: MANY });
  assert.deepEqual(rows, decisions.map(value => ({
    decisions: 1, starts: value === true ? 1 : 0, effects: 0,
    code: value === false ? 'approval_declined' : 'buyer_operation_refused',
  })));
});
