import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPages, counts, open, previews, refused, resume } from '../helpers/paid-preview.mjs';

for (const numbered of [false, true]) {
  const format = numbered ? 'with a preview height' : 'without a preview height';
  for (const change of [false, true]) test(`Resume an unclaimed payment ${format}, format change ${change}`, async t => {
    const world = await open(t);
    if (change) {
      previews(world, 'bridgeWallet', () => numbered);
      world.on('bridgeWallet.authorizePaidWrite', () => {
        previews(world, 'bridgeWallet', () => !numbered);
        throw refused('paid_approval_stale');
      });
    }
    const order = await world.startAnchored();
    assert.equal(order.operation?.status, 'awaiting_approval', JSON.stringify(order.startRes.value?.outcome));
    if (change) checkPages(world, 'anchor', [numbered, !numbered]);
    previews(world, 'wallet', () => numbered);
    world.on('wallet.authorizePaidWrite', () => { throw refused('rpc_unavailable'); });
    await world.pay(order);
    const { slots, approval2, held } = await world.saved(order.id);
    assert.deepEqual([slots['2:payment']?.writeState, approval2?.closed, held], ['approved', false, ['anchor', 'payment']]);
    assert.deepEqual(counts(world), [1, 1, 1]);
    const height = change ? !numbered : numbered;
    previews(world, 'wallet', () => height);
    const paid = await resume(world, order.id);
    assert.equal(paid.value?.status, 'settled_verified', paid.message ?? JSON.stringify(paid.value?.outcome));
    checkPages(world, 'payment', change ? [numbered, height] : [numbered]);
    assert.deepEqual(counts(world), [2, 2, 2]);
    assert.equal(world.count('wallet.authorizePaidWrite'), 2);
  });
}
