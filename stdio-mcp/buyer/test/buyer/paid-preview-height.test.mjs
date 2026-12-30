import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPages, counts, open, previews, refused } from '../helpers/paid-preview.mjs';
import { settle } from '../helpers/pay-world.mjs';

const { createPurchaseGates } = await import('../../src/purchase-gates.mjs');
const { FEE_CHANGED_TEXT, HEIGHT_REFUSED_TEXT, UNSIGNED_PAYMENT_TEXT } = await import('../../src/outcomes.mjs');

const isPayment = request => request?.method === 'sendTransaction';
const walletIsFree = async world => (await settle(createPurchaseGates(world.options).beforeNew())).code === null;
async function assertHeld(world, id) {
  const saved = await world.saved(id);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.active], ['issued', 'issued', id]);
  assert.deepEqual(saved.held, ['anchor', 'payment']);
  assert.equal(await walletIsFree(world), false);
}

// A withdrawal alone closes nothing. The client's own check of the uncalled key ends the payment once, and only the payment's amount is freed.
async function endedGuard(world, order, value, cause, message) {
  assert.deepEqual([value.status, value.outcome.class, value.outcome.code, value.outcome.cause, value.message],
    ['cancelled', 'readback-only', 'cancelled', cause, message]);
  const saved = await world.saved(order.id);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.slots['2:payment'].closed, saved.approval2.closed, saved.active, saved.held],
    ['failed', 'approved', true, true, null, ['anchor']]);
  assert.deepEqual(world.history(order.id).slice(-3), ['protocol_native_wallet_guard_issued', 'payment_close_checked', 'cancelled']);
  assert.deepEqual([world.count('service.nativePaymentLane'), world.count('service.cancel')], [1, 1]);
}

test('A fee change before signing without a preview height asks again and finishes once', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  let requests = 0;
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    requests++;
    if (requests === 1) {
      world.node.networkFee++;
      return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
    }
    return run();
  });
  const paid = await world.pay(order);
  assert.equal(paid.value?.status, 'settled_verified', paid.message ?? JSON.stringify(paid.value?.outcome));
  checkPages(world, 'payment', [false, false]);
  const renewed = world.pages.filter(page => page.kind === 'payment')[1];
  assert.match(renewed.card.rows[0][1], /^The network fee changed\. This payment was not signed or sent\. Please check the new amount\./);
  assert.deepEqual([requests, world.count('guard.withdrawPreparedWrite')], [2, 1]);
  assert.deepEqual(counts(world), [2, 2, 2]);
});

test('Three fee changes before signing without a preview height stop at the page limit', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  let requests = 0;
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    requests++;
    world.node.networkFee++;
    return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
  });
  const { value } = await world.pay(order);
  await endedGuard(world, order, value, 'paid_approval_stale', FEE_CHANGED_TEXT);
  checkPages(world, 'payment', [false, false, false]);
  assert.deepEqual([requests, world.count('guard.withdrawPreparedWrite')], [3, 3]);
  assert.deepEqual(counts(world), [1, 1, 1]);
});

test('A fee that changes and changes back before signing without a preview height completes once', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  const initialFee = world.node.networkFee;
  let requests = 0;
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    requests++;
    if (requests === 1) {
      world.node.networkFee = initialFee + 1;
      return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
    }
    return run();
  });
  world.on('guard.withdrawPreparedWrite', async run => {
    const out = await run();
    if (requests === 1) world.node.networkFee = initialFee;
    return out;
  });
  const paid = await world.pay(order);
  assert.equal(paid.value?.status, 'settled_verified', paid.message ?? JSON.stringify(paid.value?.outcome));
  checkPages(world, 'payment', [false]);
  assert.deepEqual([requests, world.count('guard.withdrawPreparedWrite')], [2, 1]);
  assert.deepEqual(counts(world), [2, 2, 2]);
});

test('paid_approval_height before the sign check withdraws and asks again', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  let requests = 0, signChecks = 0;
  world.on('guard.finalCheck', (run, arg) => {
    if (arg?.phase === 'sign' && arg.ahead !== true) signChecks++;
    return run();
  });
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    requests++;
    if (requests <= 2) return { success: false, data: null, error: { code: 'paid_approval_height' } };
    return run();
  });
  const paid = await world.pay(order);
  assert.equal(paid.value?.status, 'settled_verified', paid.message ?? JSON.stringify(paid.value?.outcome));
  checkPages(world, 'payment', [false, false, false]);
  const paymentPages = world.pages.filter(page => page.kind === 'payment');
  for (const page of paymentPages.slice(1)) {
    assert.equal(page.card.rows[0][1], 'The block height was too old before your earlier approval was used. This payment was not signed or sent. Please check the preview again. This is a new approval. The earlier one no longer counts.');
  }
  assert.deepEqual([requests, signChecks, world.count('guard.withdrawPreparedWrite')], [3, 2, 2]);
  assert.deepEqual(counts(world), [2, 2, 2]);
});

test('paid_approval_height after the sign check withdraws, asks again, and stops at three pages', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  let requests = 0, signChecks = 0;
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    requests++;
    world.rawGuard.finalCheck({ phase: 'sign' });
    signChecks++;
    throw refused('paid_approval_height');
  });
  const { value } = await world.pay(order);
  await endedGuard(world, order, value, 'paid_approval_height', HEIGHT_REFUSED_TEXT);
  assert.doesNotMatch(JSON.stringify(value), /private wallet detail/);
  checkPages(world, 'payment', [false, false, false]);
  assert.deepEqual([requests, signChecks, world.count('guard.withdrawPreparedWrite')], [3, 3, 3]);
  assert.deepEqual(counts(world), [1, 1, 1]);
  assert.equal(await walletIsFree(world), true);
});

for (const [label, decorate] of [
  ['seller answerClass', { answerClass: 'definite' }],
  ['numeric status', { status: 400 }],
  ['nested details status', { details: { status: 500 } }],
]) {
  test(`paid_approval_height with ${label} after the sign check stays unproven and held`, async t => {
    const world = await open(t), order = await world.startAnchored();
    previews(world, 'wallet', () => false);
    world.on('wallet.request', (run, request) => {
      if (!isPayment(request)) return run();
      world.rawGuard.finalCheck({ phase: 'sign' });
      return { success: false, data: null, error: { code: 'paid_approval_height', ...decorate } };
    });
    const { value } = await world.pay(order);
    assert.notEqual(value?.status, 'settled_verified');
    assert.doesNotMatch(String(value?.message), /not signed or sent/);
    assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
    assert.equal(world.node.broadcasts, 1);
    await assertHeld(world, order.id);
  });
}

test('paid_approval_height after the real wallet call stays unproven and held', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  world.on('service.protocolRecheck', () => { throw refused('rpc_unavailable'); });
  world.on('wallet.request', async (run, request) => {
    const answer = await run();
    if (isPayment(request)) throw Object.assign(new Error('late'), { code: 'paid_approval_height' });
    return answer;
  });
  await world.pay(order);
  assert.equal(world.node.broadcasts, 2);
  await assertHeld(world, order.id);
});

test('A stop between paid_approval_height and the save leaves no further attempt', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    world.rawGuard.finalCheck({ phase: 'sign' });
    world.stop('kill');
    throw refused('paid_approval_height');
  });
  const { value } = await world.pay(order);
  world.stop(null);
  assert.notEqual(value?.status, 'settled_verified');
  assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
  assert.equal(world.node.broadcasts, 1);
  checkPages(world, 'payment', [false]);
  const saved = await world.saved(order.id);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.active], ['approved', 'approved', null]);
  assert.equal(await walletIsFree(world), true);
});

test('paid_approval_height from nativePaymentLane does not ask again', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  world.on('service.nativePaymentLane', () => { throw refused('paid_approval_height'); });
  const { value } = await world.pay(order);
  assert.deepEqual([value.status, value.outcome.cause, value.message], ['order_recorded_never_paid', 'paid_approval_height', UNSIGNED_PAYMENT_TEXT]);
  assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
  assert.equal(world.argsOf('wallet.request').filter(([req]) => isPayment(req)).length, 0);
  checkPages(world, 'payment', [false]);
  assert.deepEqual(counts(world), [1, 1, 1]);
  assert.equal(await walletIsFree(world), true);
});

test('paid_approval_height from guard claim does not ask again', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  world.on('guard.claimPreparedWrite', () => { throw refused('paid_approval_height'); });
  const { value } = await world.pay(order);
  assert.deepEqual([value.status, value.outcome.cause, value.message], ['order_recorded_never_paid', 'paid_approval_height', UNSIGNED_PAYMENT_TEXT]);
  assert.equal(world.count('guard.withdrawPreparedWrite'), 0);
  assert.equal(world.argsOf('wallet.request').filter(([req]) => isPayment(req)).length, 0);
  checkPages(world, 'payment', [false]);
  assert.deepEqual(counts(world), [1, 1, 1]);
  assert.equal(await walletIsFree(world), true);
});

test('Three pages with a fee change between height refusals end the unsigned payment on the client\'s proof',async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  let requests = 0;
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    requests++;
    if (requests === 2) {
      world.node.networkFee++;
      return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
    }
    world.rawGuard.finalCheck({ phase: 'sign' });
    throw refused('paid_approval_height');
  });
  const { value } = await world.pay(order);
  await endedGuard(world, order, value, 'paid_approval_height', UNSIGNED_PAYMENT_TEXT);
  checkPages(world, 'payment', [false, false, false]);
  assert.deepEqual([requests, world.count('guard.withdrawPreparedWrite')], [3, 3]);
  assert.deepEqual(counts(world), [1, 1, 1]);
  assert.equal(await walletIsFree(world), true);
});

test('paid_approval_height on a numbered preview withdraws and asks again at the same block height', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => true);
  let requests = 0;
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    requests++;
    if (requests === 1) {
      world.rawGuard.finalCheck({ phase: 'sign' });
      throw refused('paid_approval_height');
    }
    return run();
  });
  const paid = await world.pay(order);
  assert.equal(paid.value?.status, 'settled_verified', paid.message ?? JSON.stringify(paid.value?.outcome));
  checkPages(world, 'payment', [true, true]);
  const paymentPages = world.pages.filter(page => page.kind === 'payment');
  assert.equal(paymentPages[1].card.rows[0][1], 'The block height was too old before your earlier approval was used. This payment was not signed or sent. Please check the preview again. This is a new approval. The earlier one no longer counts.');
  assert.deepEqual([requests, world.count('guard.withdrawPreparedWrite')], [2, 1]);
  assert.deepEqual(counts(world), [2, 2, 2]);
});
