import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createRestartCheck as restartCheck } from '../src/sdk/restart-readback.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';

export { RECHECK_BOUNDS, startRestartReadback } from '../src/sdk/restart-readback.mjs';

// Observe the two callbacks supplied by the app while using the usual restart check.
let checks;
export function createRestartCheck(options) {
  checks = options;
  return restartCheck(options);
}

test('the app checks for a stop at restart release and remembers it after the file goes', async t => {
  const app = new URL('../src/app.mjs', import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === app && specifier === './sdk/restart-readback.mjs') return { url: import.meta.url, shortCircuit: true };
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  const { switchOnHarness } = await import('./helpers/switch-on-world.mjs');
  const { seedPurchase } = await import('./helpers/relay-world.mjs');
  const { h } = await switchOnHarness(t);
  assert.equal(purchasePathHeld(), true);
  const { db } = h.app, file = join(h.config.dataDir, 'KILL');
  const rows = () => db.prepare('SELECT operation_id, route, cause FROM stop_suspensions ORDER BY operation_id').all().map(row => Object.values(row));
  for (const operationId of ['first', 'second']) seedPurchase(db, { operationId });
  assert.equal(checks.paused('first'), false);
  assert.deepEqual(rows(), []);
  writeFileSync(file, '');
  assert.equal(checks.paused('first'), true);
  unlinkSync(file);
  assert.deepEqual(rows(), [['first', 'restart-readback', 'stopped']]);
  assert.equal(checks.paused('first'), true);
  assert.equal(checks.stopped('first'), false);
  assert.equal(checks.paused('second'), false);
  writeFileSync(file, '');
  assert.equal(checks.stopped('second'), true);
  unlinkSync(file);
  assert.equal(checks.paused('second'), true);
  assert.deepEqual(rows(), [['first', 'restart-readback', 'stopped'], ['second', 'restart-readback', 'stopped']]);
});
