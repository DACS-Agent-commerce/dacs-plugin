// A restart reads the saved cancellation of a payment before settling its reservation.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { copyHome } from '../helpers/pay-release.mjs';
import { createPayWorld } from '../helpers/pay-world.mjs';

const { canReadIssuance } = await import('../../src/purchase-store.mjs');

function checkOrder(saved) {
  const order = saved.debits.find(row => row.stage === 'anchor');
  assert.equal(order.released, true);
  assert.equal(order.settlements.length, 1);
  assert.match(order.settlements[0].id, /:executed$/);
  assert.deepEqual(order.remaining, order.parts);
  assert.ok(order.remaining.networkFeeOs > 0n);
}

test('a restart after cancellation releases the unsigned payment once and keeps the recorded order charged', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pay-cancel-')));
  chmodSync(home, 0o700);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const { error, log } = await new Promise(resolve => execFile(process.execPath,
    [fileURLToPath(new URL('../helpers/pay-cancel-child.mjs', import.meta.url)), home],
    { env, signal: t.signal, timeout: 540_000 }, (error, stdout, stderr) => resolve({ error, log: stderr + stdout })));
  assert.equal(error?.signal, 'SIGKILL', log);
  unlinkSync(join(home, 'wallet.purchase-lock'));

  await t.test('the same cancellation with the earlier open approval keeps both amounts', async t => {
    const earlier = copyHome(t, home);
    copyFileSync(join(earlier, 'before-claim.json'), join(earlier, 'wallet.purchases.json'));
    const world = await createPayWorld(t, { home: earlier, allowAnchorHold: true, confirmOrderRead: true }), { id } = world.newest();
    const saved = await world.saved(id);
    assert.equal(saved.approval2.closed, false);
    assert.equal(saved.slots['2:payment'].writeState, 'approved');
    checkOrder(saved);
    assert.deepEqual(saved.held, ['payment']);
    const payment = saved.debits.find(row => row.stage === 'payment');
    assert.deepEqual(payment.remaining, payment.parts);
    assert.deepEqual(payment.settlements, []);
    assert.equal(world.reconciliation.heldStep(id), 'payment-readback-unavailable');
  });

  const world = await createPayWorld(t, { home, allowAnchorHold: true, confirmOrderRead: true }), { id } = world.newest();
  assert.equal(world.readers.operation(id).status, 'cancelled');
  // With the issuance reader the stopped process never starts cancellation. The next one cancels once.
  // The client saves its check of the unissued transfer directly before the end.
  assert.deepEqual(world.history(id).slice(canReadIssuance ? -4 : -3), canReadIssuance
    ? ['payment_handoff', 'protocol_native_wallet_guard_issued', 'payment_close_checked', 'cancelled']
    : ['protocol_native_wallet_guard_issued', 'seller_suspended', 'cancelled']);
  assert.equal(world.history(id).filter(type => type === 'cancelled').length, 1);
  const saved = await world.saved(id), payment = saved.debits.find(row => row.stage === 'payment');
  assert.deepEqual([saved.approval2.closed, saved.active, saved.held], [true, null, []]);
  checkOrder(saved);
  assert.deepEqual(payment.remaining, {networkFeeOs: 0n, storageFeeOs: 0n, priceOs: 0n});
  assert.equal(payment.released, true);
  assert.equal(payment.settlements.length, 1);
  assert.match(payment.settlements[0].id, /:revoked$/);

  const view = await world.buyer.resume({ purchaseId: id });
  assert.deepEqual([view.status, view.outcome.code, view.outcome.class], ['cancelled', 'cancelled', 'readback-only']);
  assert.deepEqual((await world.saved(id)).debits, saved.debits);
  const { keystoreEntries, signatures, confirms, broadcasts, pages } = world.effects();
  assert.deepEqual([keystoreEntries, signatures, confirms, broadcasts, pages, world.count('service.cancel')], [0, 0, 0, 0, 0, 0]);
});
