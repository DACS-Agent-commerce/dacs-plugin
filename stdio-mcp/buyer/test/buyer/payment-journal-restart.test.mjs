import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {test} from 'node:test';
import {endCancelled, world} from './reconcile-fixture.mjs';
import {releaseGuard} from './purchase-world.mjs';

for (const part of ['handoff', 'guard', 'hash']) test(`reopening the journal before the saved payment ${part} keeps the reservation`, async t => {
  const w = await world(t), id = await w.buy('order');
  w.ports.paymentCoordinates = key => w.store.coordinates.get(key);
  const beforeHandoff = readFileSync(w.journalFile);
  await w.pay(id, {issued: false, states: [], guard: false});
  const earlier = part === 'handoff' ? beforeHandoff : readFileSync(w.journalFile);
  if (part !== 'handoff') await w.setPayment(id, 'issued');
  if (part === 'guard') await releaseGuard(w, id);
  if (part === 'hash') assert.ok(w.store.coordinates.reportHash(id, 'a'.repeat(64)));
  endCancelled(w, id);
  const history = w.readers.history(id);
  assert.equal(history.filter(row => row.type === 'payment_handoff').length, 1);
  assert.equal(history.some(row => row.type === 'protocol_native_wallet_guard_issued'), part === 'guard');
  assert.equal(Boolean(w.store.coordinates.get(id).reportedTxHash), part === 'hash');
  const saved = w.clientRows(id), charge = w.charged(id, 'payment'), effects = {...w.transport};
  w.close();
  writeFileSync(w.journalFile, earlier);
  await w.start();
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.equal(w.charged(id, 'payment'), charge);
  assert.equal(w.record(id, 'payment').settlements.length, 0);
  assert.equal(w.clientRows(id), saved);
  assert.deepEqual(w.transport, effects);
});

test('a failed payment with a handoff keeps the reservation after the journal is reopened', async t => {
  const w = await world(t), id = await w.buy('failed');
  w.ports.paymentCoordinates = key => w.store.coordinates.get(key);
  await w.pay(id, {issued: false, states: [], guard: false});
  const earlier = readFileSync(w.journalFile);
  await w.setPayment(id, 'issued');
  w.ops().transition(id, w.readers.operation(id).status, 'payment_failed', {data: {reason: 'failed'}});
  w.close();
  writeFileSync(w.journalFile, earlier);
  await w.start();
  const before = w.bytes();
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.deepEqual(w.bytes(), before);
});

test('a cancelled handoff with the matching payment reservation and no guard releases once', async t => {
  const w = await world(t), id = await w.buy('matching');
  w.ports.paymentCoordinates = key => w.store.coordinates.get(key);
  await w.pay(id, {issued: false, states: [], guard: false});
  endCancelled(w, id);
  for (let i = 0; i < 2; i++) {
    await w.start();
    await w.run();
    assert.equal(w.charged(id, 'payment'), 0n);
    assert.equal(w.record(id, 'payment').settlements.length, 1);
  }
});
