import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';

for (const [phase, kind] of [['Start', 'session-begin'], ['Pay', 'approval-proof']]) {
  test(`${phase} checks the Agreement deadline after preparing the signature and before the wallet request`, async t => {
    const world = await createPayWorld(t, phase === 'Start' ? { deadlineSecAfterCommit: 5 } : {});
    const anchored = phase === 'Pay' ? await world.startAnchored() : null;
    // Keep the delegation and the purchase open while just the Agreement runs out.
    const deadline = world.clock.now() + 120_000;
    if (anchored) world.on('readers.operation', run => {
      const current = structuredClone(run());
      current.state.protocol.agreement.artifact.terms.deadline = deadline;
      return current;
    });
    let before;
    world.on('guard.expect', async (run, owner, input) => {
      const expected = await run();
      if (input.kind === kind) {
        const { protocol } = world.readers.operation(input.purchaseId).state;
        const until = anchored ? deadline : protocol.challengeScope.generatedAt + 5000;
        before = world.effects();
        assert.ok(world.clock.now() < until);
        world.advance(until - world.clock.now());
      }
      return expected;
    });
    const result = anchored ? await world.pay(anchored) : await world.buy();
    assert.ok(before, `${phase} reached its signature expectation`);
    const after = world.effects();
    assert.equal(after.messages, before.messages, 'no wallet request at the Agreement deadline');
    assert.equal(after.signatures, before.signatures);
    assert.equal(after.broadcasts, before.broadcasts);
    assert.notEqual(result.value?.status, 'settled_verified');
  });
}

test('Pay inside the signing margin ends before preparing the proof', async t => {
  const world = await createPayWorld(t), anchored = await world.startAnchored();
  const before = world.effects(), deadline = world.clock.now() + 5000;
  world.on('readers.operation', run => {
    const current = structuredClone(run());
    current.state.protocol.agreement.artifact.terms.deadline = deadline;
    return current;
  });
  const result = await world.pay(anchored), after = world.effects();
  assert.equal(world.argsOf('guard.expect').filter(([, input]) => input.kind === 'approval-proof').length, 0);
  assert.deepEqual([after.messages, after.signatures, after.broadcasts], [before.messages, before.signatures, before.broadcasts]);
  assert.deepEqual([result.code, result.value.outcome.code, result.value.outcome.cause], [null, 'order_recorded_never_paid', 'approval_expired']);
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
});
