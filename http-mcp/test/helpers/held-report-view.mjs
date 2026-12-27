// Keep the purchase hold for the passive report route in this process.
import { purchasePathHeld } from '../../src/sdk/purchase-hold.mjs';
import assert from 'node:assert/strict';

assert.equal(purchasePathHeld(), true);
const { driveReadbacks, worlds } = await import('./output-surfaces.mjs');
await worlds(async world => {
  await driveReadbacks(world, true);
  assert.equal(world.reached.size, 9);
  console.log('HELD_REPORT ' + JSON.stringify([...world.reached]));
}, ['default']);
