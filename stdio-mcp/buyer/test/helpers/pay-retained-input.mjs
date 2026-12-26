import assert from 'node:assert/strict';
import { settle } from './pay-world.mjs';

// Compare the current wallet preview with a variation of the earlier approval supplied by the guard.
export async function resumeWithEarlierApproval(world, anchored, change) {
  world.on('wallet.authorizePaidWrite', async run => {
    const permit = await run();
    world.stop('kill');
    return permit;
  });
  const first = await world.pay(anchored);
  assert.equal(first.value.outcome.code, 'writes_stopped');
  assert.equal(world.count('guard.claimPreparedWrite'), 0);
  world.on('wallet.authorizePaidWrite', null);
  world.stop(null);
  world.node.height++;
  world.on('guard.retained', async run => {
    const saved = structuredClone(await run());
    change(saved.content);
    return saved;
  });
  const answer = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
  assert.equal(world.count('guard.retained'), 1);
  assert.equal(world.count('wallet.preparePaidWrite'), 2);
  return answer;
}
