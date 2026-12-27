import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPages, counts, open, previews, resume } from '../helpers/paid-preview.mjs';

for (const numbered of [false, true]) {
  const format = numbered ? 'with a preview height' : 'without a preview height';
  test(`Order and payment renew a changed fee and finish once ${format}`, async t => {
    const world = await open(t, { answer({ kind, number }, w) {
      if (['anchor', 'payment'].includes(kind) && number === 1) w.node.networkFee++;
      return 'approve';
    } });
    previews(world, 'bridgeWallet', () => numbered);
    previews(world, 'wallet', () => numbered);
    const order = await world.startAnchored();
    assert.equal(order.operation?.status, 'awaiting_approval', JSON.stringify(order.startRes.value?.outcome));
    checkPages(world, 'anchor', [numbered, numbered]);
    assert.deepEqual(counts(world), [1, 1, 1]);
    const paid = await world.pay(order);
    assert.equal(paid.value?.status, 'settled_verified', paid.message ?? JSON.stringify(paid.value?.outcome));
    checkPages(world, 'payment', [numbered, numbered]);
    assert.deepEqual(counts(world), [2, 2, 2]);
    assert.equal(world.count('guard.claimPreparedWrite') - world.count('guard.withdrawPreparedWrite'), 2);
    assert.equal((await resume(world, order.id)).value.status, 'settled_verified');
    assert.deepEqual(counts(world), [2, 2, 2]);
    const restarted = await restart(t, world);
    assert.equal((await resume(restarted, order.id)).value?.status, 'settled_verified');
    assert.deepEqual([counts(restarted), restarted.pages.length, restarted.count('wallet.preparePaidWrite')], [[0, 0, 0], 0, 0]);
  });
}

async function restart(t, world) {
  const startAt = world.clock.now();
  await world.close();
  return open(t, { home: world.home, startAt, allowAnchorHold: true });
}
