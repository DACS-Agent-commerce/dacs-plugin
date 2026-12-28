// The purchase store and the wallet entry are reopened independently.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import test from 'node:test';
import {endCancelled, inScope, world} from './reconcile-fixture.mjs';

import {releaseGuard, report, transfer} from './purchase-world.mjs';

test('a saved handoff, guard and reported hash keep the payment pending on an earlier journal revision', async t => {
  const w = await world(t), id = await w.buy('history');
  await w.bind(id, 'payment');
  const earlier = readFileSync(w.journalFile);
  const hash = await w.pay(id);
  const history = w.readers.history(id);
  assert.ok(history.some(row => row.type === 'payment_handoff'));
  assert.ok(history.some(row => row.type === 'protocol_native_wallet_guard_issued'));
  assert.ok(history.some(row => row.data?.txHash === hash));
  endCancelled(w, id);
  const saved = w.clientRows(id);
  w.close();
  writeFileSync(w.journalFile, earlier);
  await w.start();
  w.answer = w.unavailable;
  const before = w.bytes();
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.deepEqual(w.bytes(), before);
  assert.equal(w.clientRows(id), saved);
  await inScope(w, id, 'payment', async ({readChecked}) => {
    const records = await readChecked();
    assert.throws(() => w.evidence.acceptRevocation(w.binding(id, 'payment'), {records}), {code: 'purchase_revocation_unproven'});
  });
});

test('a failed payment with a reported hash awaits readback', async t => {
  const w = await world(t), id = await w.buy('failed');
  await w.pay(id, {issued: false});
  w.ops().transition(id, w.readers.operation(id).status, 'payment_failed', {data: {reason: 'failed'}});
  w.answer = w.unavailable;
  const before = w.bytes();
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.deepEqual(w.bytes(), before);
});

for (const reported of [false, true]) test(`reconciliation checks the saved wallet guard${reported ? ' and failed transfer' : ''} against the payment journal`, async t => {
  const w = await world(t), id = await w.buy('order');
  await w.pay(id, {issued: false, guard: false, states: []});
  const earlier = readFileSync(w.journalFile);
  await w.setPayment(id, 'issued');
  await releaseGuard(w, id);
  if (reported) {
    const hash = transfer(w, id, {body: {status: 'failed'}});
    await report(w, id, hash);
    assert.equal(w.store.coordinates.get(id).reportedTxHash, hash);
  }
  endCancelled(w, id);
  w.close();
  writeFileSync(w.journalFile, earlier);
  await w.start();
  const before = w.bytes();
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.deepEqual(w.bytes(), before);
  await inScope(w, id, 'payment', async ({readChecked}) => {
    const records = await readChecked();
    assert.throws(() => w.evidence.acceptRevocation(w.binding(id, 'payment'), {records}), {code: 'purchase_revocation_unproven'});
  });
});

test('a saved transfer hash counts from the moment the client records it', async t => {
  const w = await world(t), id = await w.buy('order');
  await w.pay(id, {issued: false, guard: false, states: []});
  w.store.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?').run('c'.repeat(64), id);
  endCancelled(w, id);
  w.ports.paymentCoordinates = key => w.store.coordinates.get(key);
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.equal(w.record(id, 'payment').released, false);
});

test('a cancelled payment with no wallet guard or transfer releases once', async t => {
  const w = await world(t), id = await w.buy('order');
  await w.pay(id, {issued: false, guard: false, states: []});
  endCancelled(w, id);
  await w.run();
  await w.start();
  await w.run();
  assert.equal(w.charged(id, 'payment'), 0n);
  assert.equal(w.record(id, 'payment').settlements.length, 1);
});
