// One purchase whose seller gives a scripted answer to one of its requests, through the real purchase factory and the client's own seller connector. A test
// file imports seller-connector-hook.mjs before this one, because the world's own double of the whole connector then stays out.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { shortenLimit } from './bad-answer.mjs';
import { createFactoryWorld, settle } from './factory-world.mjs';
import { noteSellerRequests } from './observed-start.mjs';
import { countedOf, movableClock } from './purchase-rows.mjs';
import { requests } from './seller-connector-hook.mjs';

const DELIVERED = () => ({ status: 'settled', delivery: { status: 'delivered' }, evidenceAddress: null, evidenceHash: null });
export const PAID = [['anchor', false, true], ['payment', true, true]];

/**
 * Buy once. `change(own, others)` gives the seller's answer to the request `name`: `own()` makes the seller's own one, and `others` has its earlier answers by
 * their short names. `asked` has the bytes of each such request, and `left()` counts pages, message signatures, transaction signatures, confirms, broadcasts
 * and requests to the seller. From the send of the payment to the end of the purchase each time limit of exactly `limit` ms runs at one hundredth.
 */
export async function answeredPurchase(t, name, change, { limit } = {}) {
  movableClock(t);
  let restore = () => {};
  t.after(() => restore());
  const others = {}, asked = [], w = await createFactoryWorld(t, { connector: 'real', onNode(event, { node }) { if (limit && event === 'broadcastTx' && node.broadcasts === 2) restore = shortenLimit(limit); } });
  const { adapter, readers } = await w.factory.get();
  w.sellers.at(-1).answer(DACS_SELLER_HTTP_PATHS.payments, DELIVERED);
  noteSellerRequests(w, async (route, { body = '' }, own) => {
    if (route === name) { asked.push(Buffer.from(body)); return change(own, others); }
    return others[route] = await own();
  });
  const left = () => [w.links.length, w.sigs.messages, w.sigs.transactions, w.node.confirms, w.node.broadcasts, requests.length], { value: view, error } = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  restore();
  assert.ok(view, error?.stack);
  return { w, adapter, readers, view, id: view.purchaseId, asked, left };
}

/** The test of one answer to the payment command. With `isGood` it is the seller's own one, which is saved. */
export function paymentAnswerTest(name, change, { isGood = false, ...options } = {}) {
  test(`one payment is sent and all of it counts with ${name} to the payment command`, async t => {
    const { w, adapter, readers, view, id, asked, left } = await answeredPurchase(t, 'payments', change, options), { sellerRequests, stage } = readers.operation(id).state.protocol;
    assert.deepEqual([view.status, view.outcome.class, stage], ['settled_verified', 'unknown', isGood ? 'native-payment-evidence-held' : 'payment-observed'], 'the chain has the payment, and the delivery is not known');
    assert.deepEqual([left(), asked.length], [[4, 13, 2, 2, 2, 14], 1], 'one payment command and one payment');
    const saved = Object.values(sellerRequests).filter(({ bodyB64 }) => asked[0].equals(Buffer.from(bodyB64, 'base64url')));
    assert.deepEqual(saved.map(({ bodyHash, lastClass, answer }) => [bodyHash, lastClass, Boolean(answer)]), [[createHash('sha256').update(asked[0]).digest('hex'), isGood ? 'result' : 'unknown', isGood]]);
    assert.deepEqual(countedOf(w, id), PAID);

    const before = left(), again = await settle(adapter.resume({ purchaseId: id }));
    await Promise.allSettled(w.visits);
    assert.deepEqual([again.value?.purchaseId, again.value?.status, left(), countedOf(w, id)], [id, 'settled_verified', before, PAID], 'the purchase by its ID repeats nothing');
  });
}
