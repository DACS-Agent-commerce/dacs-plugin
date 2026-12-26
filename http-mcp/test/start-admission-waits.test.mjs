// The purchase and its handoff must still be current when a delivery check finishes.
import { MINUTE, refused, stagedWorld } from './helpers/staged-start-world.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const refusal = [409, 'intent_refused'];

for (const [name, change, code = 'intent_refused'] of [
  ['expiry', world => { world.clock.at += 31 * MINUTE; }],
  ['closure', world => world.write({ status: 'cancelled' })],
  ['a wallet unlink', world => world.unlink(), 'wrong_wallet'],
  ['a later status', world => world.write({ status: 'awaiting_approval' })],
  ['a change of terms', world => world.write({ terms_hash: 'ab'.repeat(32) })],
]) {
  test(`Start checks for ${name} after checking withdrawal and before taking a reserved id`, async t => {
    let reserved = 0;
    const world = await stagedWorld(t, { options: {
      reservedStartId() { reserved += 1; return 'reserved'; },
      async endWithdrawn() { change(world); return false; },
    } });
    const answer = await world.start();
    assert.deepEqual([reserved, world.selected.length], [0, 0]);
    assert.deepEqual(refused(answer), [409, code]);
    assert.equal(world.record(), null);
    world.quiet();
  });
}

test('sign checks the current Start after the delivery call returns', async t => {
  const createDelivery = {
    forOperation: () => null,
    async askClient({ ask, check }) {
      check();
      const result = await ask();
      world.starts.revoke(world.id);
      return result;
    },
  };
  const world = await stagedWorld(t, { routerOptions: { createDelivery } });
  await world.openStage('sign');
  const answer = await world.stage('sign', world.signed.sign());
  assert.deepEqual(refused(answer), refusal);
  assert.deepEqual([world.record(), world.starts.get(world.intent)], [null, null]);
  assert.deepEqual(world.actions(), ['agreementSubmit']);
});
