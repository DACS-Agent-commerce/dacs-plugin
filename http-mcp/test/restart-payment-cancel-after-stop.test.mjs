// The cancel from the chat of a payment that stopped before signing, in the app itself, after a start under the stop file saved
// the purchase's own pause and a later start came without the file.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { FREED, unresolved } = await import('./helpers/ungranted-handout.mjs');

const pausesOf = (db) => db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all().map((row) => row.operation_id);

test('a payment that stopped before signing is cancelled from the chat after a start under the stop file and a restart without it, and its pause stays saved', { timeout: 180_000 }, async (t) => {
  const w = await declinedPaymentWorld(t), order = await w.handedOut('paused'), kill = join(w.h.config.dataDir, 'KILL');
  assert.equal((await order.steps.bind()).status, 200);
  writeFileSync(kill, '');
  await w.restart();
  assert.deepEqual(pausesOf(w.h.app.db), ['*', order.id]);
  const stopped = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: order.id });
  assert.equal(JSON.parse(stopped.content[0].text).error, 'writes_stopped');
  unlinkSync(kill);
  await w.restart();
  assert.deepEqual(pausesOf(w.h.app.db), [order.id], 'a clean start removes the general row and keeps the purchase\'s own pause');

  // Held and paused: the wallet gets no signature, and it stays blocked for another purchase.
  const { status, body } = await order.steps.bind();
  assert.deepEqual([status, body.error], [403, 'relay_access_denied']);
  await assert.rejects(w.prepare('while-paused'), unresolved(order));
  const before = w.seen();
  assert.deepEqual(await w.cancel(order), FREED);
  assert.deepEqual(pausesOf(w.h.app.db), [order.id]);
  assert.equal((await order.steps.bind()).status, 403);
  assert.deepEqual(w.seen(), { ...before, relayed: before.relayed + 1 }, 'no payment dialog, no signature and nothing at the node');
  assert.notEqual((await w.prepare('after-the-cancel')).operation.id, order.id);
});
