// The purchase service of a running factory reads back an order while the wallet is stopped.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFactoryWorld, forget, observed } from '../helpers/factory-world.mjs';

const STOP = 'STOP in the state folder';

function reopened(path, id) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare('SELECT * FROM operations WHERE id = ?').get(id); } finally { db.close(); }
}

for (const expired of [true, false]) test(expired
  ? 'a stopped read shows expiry without saving it or a suspension'
  : 'a stopped read of an open order saves one suspension and reports a failed save', async t => {
  forget();
  const world = await createFactoryWorld(t, { openInitial: false });
  let elapsed = 0;
  const { factory } = world.openFactory({ seams: { clock: { now: () => world.clock.now() + elapsed } } });
  const { readers } = await factory.get();
  const { args: [{ db }], made: { service, accountId } } = observed.calls.buildPurchaseService[0];
  const { operation: { id: purchaseId } } = await service.prepare({ accountId, ...world.request, protocol: 'dacs-sr2-wallet-agreement', idempotencyKey: 'stopped-order' });
  const operation = () => readers.operation(purchaseId), history = () => readers.history(purchaseId);
  const path = world.keystorePath + '.purchases.sqlite', read = () => reopened(path, purchaseId);
  const original = read(), prior = history(), effects = world.effects(), reserved = world.reserved();
  assert.equal(world.links.length, 0);
  assert.equal(effects.broadcasts, 0);
  assert.equal(operation().status, 'agreement_pending');
  assert.equal(operation().accountId, accountId);
  assert.ok(!operation().state.protocol.sellerSuspension);
  const remaining = Date.parse(operation().expiresAt) - world.clock.now();
  assert.ok(remaining > 0);
  if (expired) elapsed = remaining + 1;
  world.raise(STOP);
  assert.equal(factory.stoppedCallback()(), true);
  const verify = () => service.verifyDeal({ accountId, operationId: purchaseId });
  if (!expired) {
    db.exec("CREATE TEMP TRIGGER refuse_update BEFORE UPDATE ON operations BEGIN SELECT RAISE(ABORT, 'save stopped'); END");
    try {
      await assert.rejects(verify(), error => {
        assert.equal(error.code, 'writes_stopped');
        assert.match(error.details.suspensionWriteError.message, /save stopped/);
        return true;
      });
    } finally { db.exec('DROP TRIGGER refuse_update'); }
    assert.deepEqual(read(), original);
    assert.deepEqual(history(), prior);
  }
  let first;
  try { first = await verify(); } finally {
    if (expired) assert.deepEqual(read(), original, 'the reopened operation is unchanged after projecting expiry');
  }
  const saved = read(), events = history(), suspension = operation().state.protocol.sellerSuspension;
  if (expired) {
    assert.ok(!suspension);
    assert.deepEqual(events, prior);
  } else {
    assert.ok(suspension.id);
    assert.equal(suspension.cause, 'writes_stopped');
    assert.deepEqual(events.slice(0, prior.length), prior);
    assert.deepEqual(events.slice(prior.length).map(row => row.type), ['seller_suspended']);
  }
  for (const result of [first, await verify()]) {
    assert.equal(result.operation.id, purchaseId);
    assert.equal(result.operation.status, expired ? 'expired' : 'agreement_pending');
    assert.deepEqual(result.verification, { outcome: 'readback_only', reason: 'writes_stopped' });
    assert.deepEqual(result.operation.state.protocol.sellerSuspension, suspension);
  }
  assert.deepEqual(history(), events);
  await factory.close();
  assert.deepEqual(read(), saved);
  assert.deepEqual(world.reserved(), reserved);
  assert.deepEqual(world.effects(), effects);
});
