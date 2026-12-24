// While the purchase path is held, a payment that is out is read by the process's passive reader alone: it answers what it
// observed, never settles the purchase and uses no reader of a buyer session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseRows } from './helpers/database-rows.mjs';
import { paidPurchase } from './helpers/paid-readback-world.mjs';

test('while the path is held, the page\'s recheck of an included payment is the passive reader\'s answer and changes nothing', async (t) => {
  const p = await paidPurchase(t), { db } = p.w.h.app, rows = databaseRows(db), journal = await p.services().clientJournal.entries();
  const session = p.w.captured.serviceOptions.length, { operation, verification } = await p.verify();
  assert.deepEqual([operation.status, verification.outcome, verification.observation.code, verification.termsMatch], ['broadcast_reported', 'readback_only', 'passive_reader_unavailable', null]);
  assert.equal(databaseRows(db), rows);
  assert.deepEqual(await p.services().clientJournal.entries(), journal);
  assert.deepEqual([p.node.asked, p.node.sent, p.deliveries, p.w.captured.serviceOptions.length], [[], [], [], session]);
});
