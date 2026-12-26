// Each step answers from the authenticated purchase and checks the client's result against it.
import { refused, stagedWorld } from './helpers/staged-start-world.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const refusal = [409, 'intent_refused'];

test('Start checks the returned begin scope before reading the wallet nonce', async t => {
  const world = await stagedWorld(t);
  world.alters.agreementBeginRequest = result => {
    result.operation.state.protocol.sessionBegin.scope.jobId = 'another-job';
    return result;
  };
  assert.deepEqual(refused(await world.start()), refusal);
  assert.deepEqual([world.record(), world.nonces], [null, []]);
});

test('begin checks the complete delegation payload before opening delegation', async t => {
  const world = await stagedWorld(t), record = await world.openStage('begin');
  world.alters.agreementIdentity = result => {
    result.delegation.payload.expiresAt += 1;
    return result;
  };
  assert.deepEqual(refused(await world.stage('begin', world.signed.begin())), refusal);
  assert.equal(world.record(), record);
  assert.deepEqual(world.actions(), ['agreementBeginAccept', 'agreementIdentity']);
});

for (const field of ['agreementHash', 'agreementMessage']) {
  test(`context checks the returned ${field} against the saved plan`, async t => {
    const world = await stagedWorld(t), record = await world.openStage('context');
    world.alters.agreementPlan = result => {
      const planned = { ...world.protocol().planned, agreementMessage: 'saved message' };
      world.write({ protocol: { planned } });
      result.operation = world.row();
      result.request = { agreementMessage: planned.agreementMessage, agreementHash: planned.plan.agreementHash, [field]: 'other' };
      return result;
    };
    assert.deepEqual(refused(await world.stage('context')), refusal);
    assert.equal(world.record(), record);
    assert.deepEqual(world.actions(), ['agreementContextAccept', 'agreementPlan']);
    assert.equal((await world.stage('context')).status, 200);
    assert.deepEqual(world.actions(), ['agreementContextAccept', 'agreementPlan']);
  });
}

test('the mounted Start needs the original purchase facade for private begin', async t => {
  const world = await stagedWorld(t, { options: w => ({ purchases: { ...w.purchases } }) });
  assert.deepEqual(refused(await world.start()), [503, 'not_configured']);
  assert.deepEqual([world.selected.length, world.actions(), world.sends, world.nonces, world.record()], [1, [], [], [], null]);
});
