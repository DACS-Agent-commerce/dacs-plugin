import assert from 'node:assert/strict';
import {test} from 'node:test';
import {HOUR, world} from './reconcile-fixture.mjs';

test('a reported payment is checked after 25 hours on reopening with the same handoff', async t => {
  const w = await world(t), id = await w.buy('late'), hash = await w.pay(id);
  const token = w.readers.token(id), sent = {...w.transport}, signatures = w.counts.signatures;
  const claims = () => w.readers.history(id).filter(row => ['approved', 'payment_handoff', 'protocol_native_wallet_guard_issued'].includes(row.type));
  const saved = claims();
  assert.equal(saved.length, 3);
  w.clock.offset += 25 * HOUR;
  await w.start();
  assert.equal(w.readers.token(id), token);
  await w.land(id, hash);
  await w.service.protocolRecheck({operationId: id, token});
  assert.equal(w.readers.operation(id).status, 'settled_verified');
  await w.run();
  assert.equal(w.entry(id).payment, 'done');
  assert.equal(w.record(id, 'payment').settlements.length, 1);
  assert.deepEqual([claims(), w.transport, w.counts.signatures], [saved, sent, signatures]);
});
