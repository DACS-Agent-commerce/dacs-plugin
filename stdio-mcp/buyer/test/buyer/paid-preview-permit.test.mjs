import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPages, counts, open, previews, refused } from '../helpers/paid-preview.mjs';

test('The wallet chooses the signing height for an order record', async t => {
  const world = await open(t);
  world.on('bridgeWallet.preparePaidWrite', (run, request, options) => {
    assert.deepEqual(Object.keys(options), ['feeCeilingOs']);
    return run(request, { ...options, referenceBlock: world.node.height });
  });
  const { startRes: { value } } = await world.startAnchored();
  assert.deepEqual([value.status, value.outcome.code], ['cancelled', 'invalid_params']);
  assert.equal(value.message, 'This purchase could not go on and has ended. Its order record was not sent to the network. Nothing was paid.');
  checkPages(world, 'anchor', []);
  assert.deepEqual(counts(world), [0, 0, 0]);
});

test('A lower preview height counts toward the five tries for one approved payment', async t => {
  const world = await open(t), order = await world.startAnchored(), first = world.node.height;
  previews(world, 'wallet', () => {
    const n = world.count('wallet.preparePaidWrite');
    world.node.height = n === 2 ? first - 1 : first + n;
    return true;
  });
  world.on('wallet.authorizePaidWrite', () => {
    if (world.count('wallet.authorizePaidWrite') === 4) {
      world.node.height++;
      previews(world, 'wallet', () => true);
    }
    throw refused('paid_approval_stale');
  });
  const paid = await world.pay(order);
  assert.equal(paid.value?.status, 'settled_verified', paid.message ?? JSON.stringify(paid.value?.outcome));
  checkPages(world, 'payment', [true, true]);
  const heights = world.argsOf('guard.refreshPreparedWrite').map(([, input]) => input.content.content.referenceBlock);
  assert.deepEqual(heights, [first + 3, first + 4, first + 5, first + 6]);
  assert.deepEqual([world.count('wallet.preparePaidWrite'), world.count('wallet.authorizePaidWrite')], [6, 5]);
  assert.deepEqual(counts(world), [2, 2, 2]);
});

test('A payment without a preview height ends after bounded retries on repeated unsigned mismatch', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  let requests = 0;
  world.on('wallet.request', (run, request) => {
    if (request.method !== 'sendTransaction') return run();
    requests++;
    return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
  });
  const { value } = await world.pay(order);
  // The guard was issued, and its key was never called. The client checks that and ends the payment once.
  assert.deepEqual([value.status, value.outcome.code, value.outcome.cause], ['cancelled', 'cancelled', 'buyer_operation_refused']);
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual(world.history(order.id).slice(-3), ['protocol_native_wallet_guard_issued', 'payment_close_checked', 'cancelled']);
  const { entry, approval2, held } = await world.saved(order.id);
  assert.deepEqual([entry.payment, approval2.closed, held], ['failed', true, ['anchor']]);
  checkPages(world, 'payment', [false]);
  assert.deepEqual([requests, world.count('wallet.authorizePaidWrite'), world.count('guard.withdrawPreparedWrite')], [5, 5, 5]);
  assert.deepEqual(counts(world), [1, 1, 1]);
});

for (const code of ['node_window_unknown', 'paid_approval_expired', 'paid_approval_used']) {
  test(`An unsigned order record ends with the fixed order answer for ${code}`, async t => {
    const world = await open(t), beforePage = code === 'node_window_unknown';
    previews(world, 'bridgeWallet', () => false);
    world.on(beforePage ? 'bridgeWallet.preparePaidWrite' : 'bridgeWallet.authorizePaidWrite', () => { throw refused(code); });
    const { id, startRes: { value } } = await world.startAnchored();
    assert.deepEqual([value.status, value.outcome.code], ['cancelled', code]);
    assert.equal(value.message, 'This purchase could not go on and has ended. Its order record was not sent to the network. Nothing was paid.');
    assert.doesNotMatch(JSON.stringify(value), /private wallet detail/);
    checkPages(world, 'anchor', beforePage ? [] : [false]);
    assert.deepEqual([world.count('bridgeWallet.preparePaidWrite'), world.count('bridgeWallet.authorizePaidWrite')], [1, beforePage ? 0 : 1]);
    assert.deepEqual(counts(world), [0, 0, 0]);
    const saved = await world.saved(id);
    assert.deepEqual([saved.approval1.closed, saved.held], [true, []]);
  });
}
