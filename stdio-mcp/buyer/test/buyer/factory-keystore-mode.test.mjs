import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import test from 'node:test';
import { createFactoryWorld, forget } from '../helpers/factory-world.mjs';

test('the first approval reports keystore_unreadable for a keystore that others can read', async t => {
  t.after(forget);
  const world = await createFactoryWorld(t);
  chmodSync(world.keystorePath, 0o644);
  const { factory } = world.openFactory({ changes: { keystorePassphrase: 'TEST-other-passphrase' } });
  const { adapter } = await factory.get();
  const view = await adapter.buy(world.request);
  await Promise.all(world.visits);
  assert.equal(world.links.length, 1);
  assert.deepEqual(view.outcome, { class: 'refused', code: 'keystore_unreadable', retry: 'explicit-new', transportInvoked: false });
  assert.deepEqual([view.status, view.next], ['cancelled', 'none']);
  assert.deepEqual(world.effects(), { messages: 0, transactions: 0, confirms: 0, broadcasts: 0, requests: 0 });
  const debits = world.reserved().filter(row => row.purchaseId === view.purchaseId);
  assert.deepEqual(debits.map(row => [row.stage, row.released]).sort(), [['anchor', true], ['payment', true]]);
});
