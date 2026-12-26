import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPages, counts, open, previews, refused } from '../helpers/paid-preview.mjs';

test('A stale authorization of an unchanged payment without a height ends on the first page', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  world.on('wallet.authorizePaidWrite', () => { throw refused('paid_approval_stale'); });
  const result = await world.pay(order);
  assert.equal(result.value?.status, 'order_recorded_never_paid');
  assert.equal(result.value.outcome.cause, 'buyer_operation_refused');
  assert.doesNotMatch(result.value.message, /private wallet detail|fee changed/i);
  checkPages(world, 'payment', [false]);
  assert.deepEqual(counts(world), [1, 1, 1]);
  assert.equal(world.count('wallet.preparePaidWrite'), 2);
});

for (const code of ['node_window_unknown', 'paid_approval_expired', 'paid_approval_used']) {
  test(`An unsigned payment ends with the fixed purchase answer for ${code}`, async t => {
    const world = await open(t), order = await world.startAnchored();
    assert.equal(order.operation?.status, 'awaiting_approval');
    const beforePage = code === 'node_window_unknown';
    previews(world, 'wallet', () => false);
    world.on(beforePage ? 'wallet.preparePaidWrite' : 'wallet.authorizePaidWrite', () => { throw refused(code); });
    const { value } = await world.pay(order);
    assert.deepEqual([value.status, value.outcome.code, value.outcome.cause],
      ['order_recorded_never_paid', 'order_recorded_never_paid', 'buyer_operation_refused']);
    assert.match(value.message, /No payment was signed or sent/);
    assert.doesNotMatch(JSON.stringify(value), /private wallet detail/);
    checkPages(world, 'payment', beforePage ? [] : [false]);
    assert.deepEqual([world.count('wallet.preparePaidWrite'), world.count('wallet.authorizePaidWrite')], [1, beforePage ? 0 : 1]);
    assert.deepEqual(counts(world), [1, 1, 1]);
    const saved = await world.saved(order.id);
    assert.equal(saved.approval2.closed, true);
    assert.deepEqual(saved.held, ['anchor']);
  });
}
