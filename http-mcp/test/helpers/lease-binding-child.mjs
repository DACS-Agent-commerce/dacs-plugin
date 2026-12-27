import assert from 'node:assert/strict';
import { deliveryWorld } from './create-delivery-world.mjs';
import { leaseHash, returning } from './lease-return.mjs';

const world = deliveryWorld({ path: process.argv[2], seed: false });
try {
  const calls = [];
  const admission = returning(world, () => Number(process.argv[3]), request => {
    calls.push(request);
    return { ended: true };
  });
  await admission.resumeLeaseReturns();
  assert.deepEqual(calls, [{ address: world.load().terms.buyer.wallet, leaseHash }]);
} finally { world.close(); }
