// A stop while a payment without a preview height is asked about again. The purchase stays open, a page that a stop cut off approves nothing, and
// a later step of the same process neither asks nor pays, because a claim of this payment was already tried on its connection.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPages, counts, open, previews, refused, resume } from '../helpers/paid-preview.mjs';

const isPayment = request => request?.method === 'sendTransaction', ORDER_ONLY = [1, 1, 1];
/** Where the payment and its approval stand, and what is still reserved. */
async function standing(world, id) {
  const { entry, slots, approval2, active, held } = await world.saved(id);
  return { status: world.readers.operation(id).status, entry: entry.payment, slot: slots['2:payment'].writeState, isClosed: approval2.closed, active, held };
}
/** The client has handed the payment out, and nothing of it is claimed. */
const OPEN = { status: 'payment_handoff', entry: 'approved', slot: 'approved', isClosed: false, active: null, held: ['anchor', 'payment'] };
/** The step answered with the stop after `shown` pages, and neither it nor the next step ended the purchase, asked again or paid. */
async function assertStaysOpen(world, id, { code, value }, shown) {
  assert.deepEqual([code, value?.outcome.code], [null, 'writes_stopped']);
  assert.deepEqual([await standing(world, id), counts(world)], [OPEN, ORDER_ONLY]);
  world.stop(null);
  previews(world, 'wallet', () => false);
  const next = await resume(world, id);
  assert.deepEqual([next.code, next.value?.status], [null, 'payment_handoff']);
  assert.deepEqual([await standing(world, id), counts(world)], [OPEN, ORDER_ONLY]);
  checkPages(world, 'payment', Array(shown).fill(false));
}

test('A stop during the preview after the third fee change ends nothing and leaves the approval open', async t => {
  const world = await open(t), order = await world.startAnchored();
  previews(world, 'wallet', () => {
    if (world.count('guard.withdrawPreparedWrite') === 3) world.stop('kill');
    return false;
  });
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    world.node.networkFee++;
    return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
  });
  await assertStaysOpen(world, order.id, await world.pay(order), 3);
});

test('A page about a refused block height that a stop cuts off approves nothing', async t => {
  let seen = 0, requests = 0;
  const world = await open(t, { answer(page, buyer) {
    if (page.kind === 'payment' && ++seen === 2) buyer.stop('kill');
    return 'approve';
  } }), order = await world.startAnchored();
  previews(world, 'wallet', () => false);
  world.on('wallet.request', (run, request) => {
    if (!isPayment(request)) return run();
    if (++requests === 1) throw refused('paid_approval_height');
    return run();
  });
  await assertStaysOpen(world, order.id, await world.pay(order), 2);
  assert.equal(requests, 1);
});
