import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

test('a recorded order needs its saved charge before closing the payment', async t => {
  const { world, id, restart, check, repeat } = await hold(t);
  const rename = world.db.prepare('UPDATE stdio_purchase_charges SET purchase_id = ? WHERE purchase_id = ?');
  assert.equal(rename.run('other', id).changes, 1);
  await repeat(world);
  await check(world);
  rename.run(id, 'other');
  const next = await restart();
  await repeat(next);
  await check(next, { calls: 1, entries: 1, checked: 1, cancelled: 1, released: true });
});

test('the closing revision and both request hashes are durable before the client call', async t => {
  const { world, id, restart, check, repeat } = await hold(t, {
    beforePay: buyer => buyer.on('guard.closeBinding', () => { throw new Error('unavailable'); }),
  });
  const first = await world.saved(id);
  assert.equal(first.approval2.closed, false);
  await repeat(world);
  await check(world);
  world.on('guard.closeBinding', () => ({ revision: first.revision }));
  await repeat(world);
  await check(world);
  world.on('guard.closeBinding');
  world.on('service.cancel', () => ({ cancelled: true }));
  await repeat(world);
  const saved = await world.saved(id);
  assert.equal(saved.approval2.closedRevision, saved.revision);
  for (const name of ['2:approval-proof', '2:payment']) {
    assert.equal(saved.slots[name].closed, true);
    assert.equal(saved.slots[name].requestHash, first.slots[name].requestHash);
  }
  await check(world, { calls: 1 });
  const next = await restart();
  await check(next);
  await repeat(next);
  await check(next, { calls: 1, entries: 1, checked: 1, cancelled: 1, released: true });
});

test('the issued payment holder stays on readback across the deadline', async t => {
  const { world, id, restart, check, repeat } = await hold(t, {
    expectedCode: 'buyer_operation_refused',
    beforePay: buyer => buyer.on('guard.withdrawPreparedWrite', () => { throw new Error('unavailable'); }),
  });
  async function issued(current) {
    await repeat(current);
    const saved = await current.saved(id);
    assert.deepEqual([saved.active, saved.entry.payment, saved.slots['2:payment'].writeState], [id, 'issued', 'issued']);
    await check(current);
  }
  await issued(world);
  await issued(await restart());
});
