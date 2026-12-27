import assert from 'node:assert/strict';
import test from 'node:test';
import { assertHeld, assertUnsent, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { expectResult } from '../helpers/tool-client.mjs';

const { WireError } = await import('@kynesyslabs/dacs/wire');
const { toToolResult } = await import('../../src/seller-output.mjs');
const PROFILE = 'tp1_participant_profile_mismatch', DETAIL = 'participant check detail';

function checkResult(view) {
  const result = toToolResult('dacs_buy', view);
  expectResult(result, result.structuredContent);
  assert.equal(result.structuredContent.outcome.code, 'buyer_operation_refused');
  for (const word of [PROFILE, DETAIL]) assert.ok(!JSON.stringify(result).includes(word));
}

test('the local participant check gives the buyer the general refusal code and holds the purchase', async t => {
  const run = await runStart(t, { before(world) {
    world.on('service.agreementIdentity', async () => { throw new WireError(PROFILE, 500, DETAIL); });
  } });
  assertHeld(run, { code: 'buyer_operation_refused', writeState: null });
  assert.deepEqual([run.view.outcome.class, run.view.outcome.transportInvoked, run.effects.sellerRequests, sentOf(run.effects)], ['unknown', null, 1, NOTHING]);
  checkResult(run.view);
});

test('a seller refusal using the participant check code keeps both seller fields out of the purchase result', async t => {
  const run = await runStart(t, { before(world) {
    world.seller.refuse('begin', { status: 409, error: PROFILE, message: DETAIL });
  } });
  assertUnsent(run, 'buyer_operation_refused', { attempted: false });
  assert.equal(run.effects.sellerRequests, 1);
  for (const word of [PROFILE, DETAIL]) assert.ok(!JSON.stringify(run.view).includes(word));
  checkResult(run.view);
});
