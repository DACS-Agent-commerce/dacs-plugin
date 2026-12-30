// One open server, with a stop during its first payment read and another Listing requested after the stop.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { createPaymentWorld, PAYMENTS } from '../helpers/start-payment-world.mjs';

// Keep both approval clocks together while preparing the sent payment. Reads run at normal speed.
const real = performance.now.bind(performance), origin = real();
let ready;
mock.method(performance, 'now', () => ready ? ready.time + real() - ready.at : origin + (real() - origin) / 20);
const world = await createPaymentWorld({ after, mock }), { node, seller, requests } = world;
const stop = join(world.stateDir, 'STOP'), raise = () => writeFileSync(stop, ''), lift = () => rmSync(stop, { force: true });
const id = await world.pay(0, { mode: 'hidden', leaves: true });
ready = { time: performance.now(), at: real() };
world.keep('open');
const issued = { mark: 'issued', released: false, settlements: 0, isWhole: true };
const paid = { mark: 'done', released: true, settlements: 1, isWhole: true };

for (const { moment, atSeller, missing } of [
  { moment: 'during the payment read' },
  { moment: 'during a lost seller reply', atSeller: true },
  { moment: 'before an unavailable payment read and a later verified read', missing: true },
]) {
  test(`another Listing after a stop ${moment} settles the verified payment once`, async t => {
    lift();
    world.restore('open');
    node.include();
    world.register([id]);
    const left = world.left(), pages = world.pages.length;
    const { call, close } = await world.server();
    t.after(close);
    const buy = async request => (await call('dacs_buy', request)).structuredContent;
    async function show(step, answer) {
      const { structuredContent: view } = await call('dacs_purchase_status', { purchaseId: id });
      const reason = answer?.code ?? answer?.outcome?.code ?? null;
      t.diagnostic(JSON.stringify({ step, id, entry: world.journal().entries[id], status: view.status, outcome: view.outcome, reason, blockingPurchaseId: answer?.blockingPurchaseId ?? null }));
      return view;
    }

    // Inspect the saved journal before opening: calling dacs_purchase_status now opens a PAYMENT_OUT purchase (af0efb91).
    t.diagnostic(JSON.stringify({ step: 'before opening', id, entry: world.journal().entries[id] }));
    assert.deepEqual(world.payment(id), issued);
    if (atSeller) seller.answer(PAYMENTS, () => { raise(); throw new Error('answer unavailable'); });
    else node.onRead = name => { if (name === 'getTransactionStatus') { node.onRead = () => {}; raise(); } };
    const first = await buy(requests[0]);
    assert.equal((await show('stopped during opening', first)).status, 'settled_verified');
    assert.equal(first.code, 'writes_stopped');
    const stopped = await buy(requests[1]);
    await show('another Listing while stopped', stopped);
    assert.equal(stopped.code, 'writes_stopped');
    assert.deepEqual(world.payment(id), issued);
    lift();
    const before = await show('stop lifted');
    assert.equal(before.status, 'settled_verified');
    assert.equal(before.outcome.class, atSeller ? 'unknown' : 'suspended');
    assert.deepEqual(world.payment(id), issued);

    // End the next Start at its first page, before any approval or signature.
    world.onPage = raise;
    let reads = 0, available = !missing;
    node.onRead = name => {
      if (name !== 'getTransactionStatus') return;
      reads++;
      if (!available) throw new TypeError('read unavailable');
    };
    if (!available) {
      const blocked = await buy(requests[1]);
      const held = await show('proof unavailable', blocked);
      assert.deepEqual([blocked.code, blocked.blockingPurchaseId], ['purchase_wallet_blocked', id]);
      assert.ok(blocked.message.includes(id) && blocked.message.includes('dacs_purchase_status'));
      assert.deepEqual([held.outcome, world.payment(id), world.left(), world.pages.length, reads], [before.outcome, issued, left, pages, 1]);
      available = true;
      reads = 0;
    }
    const next = await buy(requests[1]);
    await world.visited();
    const afterRequest = await show('another Listing with proof', next);
    assert.deepEqual(world.payment(id), paid);
    assert.deepEqual([afterRequest.status, afterRequest.outcome], [before.status, before.outcome]);
    assert.deepEqual([reads, world.pages.length, world.left(), node.broadcasts], [1, pages + 1, left, 2]);
    assert.deepEqual(seller.asked, atSeller ? [PAYMENTS] : []);
    lift();
    const later = await buy(requests[2]);
    await show('later Listing', later);
    assert.notEqual(later.code, 'purchase_wallet_blocked');
    assert.deepEqual([reads, world.payment(id), world.left()], [1, paid, left]);
  });
}

test('another Listing keeps a payment with unknown status held for its own purchase', async t => {
  lift();
  world.restore('open');
  const left = world.left(), pages = world.pages.length, { call, close } = await world.server();
  t.after(close);
  const ask = async (isIncluded = false) => {
    const { structuredContent: blocked } = await call('dacs_buy', requests[1]);
    assert.deepEqual([blocked.code, blocked.blockingPurchaseId], ['purchase_wallet_blocked', id]);
    assert.deepEqual([world.payment(id), world.left(), world.pages.length, seller.asked], [issued, left, pages, []]);
    if (isIncluded) assert.ok(!reads.includes('getTransactionStatus'));
    const { structuredContent: view } = await call('dacs_purchase_status', { purchaseId: id });
    t.diagnostic(JSON.stringify({ id, entry: world.journal().entries[id], status: view.status, outcome: view.outcome, reason: blocked.code, blockingPurchaseId: blocked.blockingPurchaseId }));
    assert.equal(view.outcome.class, 'unknown');
    // Since af0efb91, dacs_purchase_status runs scoped reconciliation on a PAYMENT_OUT purchase, releasing the proven included payment in the journal/ledger.
    assert.deepEqual([world.payment(id), world.left(), world.pages.length, seller.asked], [isIncluded ? paid : issued, left, pages, []]);
  };
  const reads = [];
  await ask(false);
  node.include();
  node.onRead = name => reads.push(name);
  await ask(true);
});
