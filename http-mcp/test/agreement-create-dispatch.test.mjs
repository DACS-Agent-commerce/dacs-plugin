import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { payableFlow } = await import('./helpers/service-flows.mjs');

test('a paused purchase records no first dispatch through the journal route', async t => {
  const { app, purchase, broadcasts } = await payableFlow(t), { w } = await purchase();
  const { stopGuard } = app.h.app.services;
  stopGuard.commitObservation({ operationId: w.id, route: 'agreement-create/journal' });
  assert.equal(stopGuard.isSuspended(w.id), true);
  const answer = await w.put(w.first);
  assert.deepEqual([answer.status, answer.error], [409, 'writes_suspended']);
  assert.deepEqual([w.events(), await w.current(), broadcasts()], [[], undefined, 0]);
});
