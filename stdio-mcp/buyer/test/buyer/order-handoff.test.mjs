import assert from 'node:assert/strict';
import test from 'node:test';
import { doubles } from '../helpers/purchase-doubles.mjs';
import { approve, awaitingApproval, createWorld, DAY, prepare, releaseGuard } from './purchase-world.mjs';

test('A service with order acknowledgement retains access to a claimed payment after one day', async t => {
  const world = await createWorld(t);
  await world.open();
  const { id } = await awaitingApproval(world, 'claimed'), other = await prepare(world, 'unclaimed');
  await approve(world, id);
  await releaseGuard(world, id);
  const token = world.readers.token(id), earlier = world.readers.history(id);
  assert.equal(world.readers.operation(id).state.protocol.nativePaymentLaneIssued, true);
  world.close();
  const prior = doubles.change;
  t.after(() => { doubles.change = prior; });
  doubles.change = (name, made) => name === 'createPurchaseService' ? { ...made, acknowledgePaidOrders: assert.fail } : made;
  world.clock.offset += DAY + 1;
  await world.open();
  assert.equal(world.service.acknowledgePaidOrders, assert.fail);
  const { ops } = world.factories.createPurchaseService.options;
  assert.equal(ops.getByHandoff(id, token).id, id);
  assert.equal(ops.getByHandoff(other.id, world.readers.token(other.id)), null);
  assert.deepEqual(world.readers.history(id), earlier);
});
