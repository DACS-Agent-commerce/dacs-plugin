import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPages, counts, open, previews, refused } from '../helpers/paid-preview.mjs';

test('Five stale authorizations of an unchanged payment without a height end on the first page', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  world.on('wallet.authorizePaidWrite', () => { throw refused('paid_approval_stale'); });
  const result = await world.pay(order);
  assert.equal(result.value?.status, 'order_recorded_never_paid');
  assert.equal(result.value.outcome.cause, 'buyer_operation_refused');
  assert.doesNotMatch(result.value.message, /private wallet detail|fee changed/i);
  checkPages(world, 'payment', [false]);
  assert.deepEqual(counts(world), [1, 1, 1]);
  assert.deepEqual([world.count('wallet.preparePaidWrite'), world.count('wallet.authorizePaidWrite')], [6, 5]);
  assert.equal(world.count('guard.withdrawPreparedWrite'), 0);
});

test('A fee that returns to the approved amount after a stale permit pays once without a preview height', async t => {
  const world = await open(t), order = await world.startAnchored(), refusedCodes = [];
  world.on('wallet.authorizePaidWrite', async run => {
    if (world.count('wallet.authorizePaidWrite') !== 1) return run();
    world.node.networkFee++;
    try { return await run(); } catch (error) { refusedCodes.push(error.code); throw error; }
    finally { world.node.networkFee--; }
  });
  const result = await world.pay(order);
  assert.deepEqual(refusedCodes, ['paid_approval_stale']);
  assert.equal(result.value?.status, 'settled_verified');
  checkPages(world, 'payment', [false]);
  assert.deepEqual([world.count('wallet.preparePaidWrite'), world.count('wallet.authorizePaidWrite')], [2, 2]);
  assert.deepEqual(counts(world), [2, 2, 2]);
});

for (const changes of [1, 5]) {
  test(`A numbered payment rechecks the approved fee at the same height with ${changes} fee ${changes === 1 ? 'change' : 'changes'}`, async t => {
    const world = await open(t), order = await world.startAnchored(), height = world.node.height;
    previews(world, 'wallet', () => true);
    const refusals = [];
    world.on('wallet.request', async (run, request) => {
      if (request.method !== 'sendTransaction' || refusals.length >= changes) return run();
      world.node.networkFee++;
      try {
        const answer = await run();
        refusals.push(answer.error?.code);
        return answer;
      } finally { world.node.networkFee--; }
    });
    const result = await world.pay(order);
    assert.deepEqual(refusals, Array(changes).fill('paid_approval_mismatch'));
    assert.equal(result.value?.status, changes === 1 ? 'settled_verified' : 'cancelled');
    if (changes === 5) assert.equal(result.value.outcome.cause, 'buyer_operation_refused');
    checkPages(world, 'payment', [true]);
    assert.deepEqual([world.count('wallet.authorizePaidWrite'), world.count('guard.withdrawPreparedWrite')], [changes === 1 ? 2 : 5, changes]);
    const refreshed = world.argsOf('guard.refreshPreparedWrite').map(([, input]) => input.content.content.referenceBlock);
    assert.deepEqual(refreshed, Array(changes === 1 ? 1 : 4).fill(height));
    assert.deepEqual(counts(world), changes === 1 ? [2, 2, 2] : [1, 1, 1]);
  });
}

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
    assert.equal(value.message, 'The payment was not signed or sent.');
    assert.doesNotMatch(JSON.stringify(value), /private wallet detail/);
    checkPages(world, 'payment', beforePage ? [] : [false]);
    assert.deepEqual([world.count('wallet.preparePaidWrite'), world.count('wallet.authorizePaidWrite')], [1, beforePage ? 0 : 1]);
    assert.deepEqual(counts(world), [1, 1, 1]);
    const saved = await world.saved(order.id);
    assert.equal(saved.approval2.closed, true);
    assert.deepEqual(saved.held, ['anchor']);
  });
}
