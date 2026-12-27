import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { walletBlockedText } = await import('../../src/purchase-gates.mjs');

let template;
const getTemplate = t => (template ??= createAnchoredTemplate(t));
const paymentPages = world => world.pages.filter(page => page.kind === 'payment');

for (const nextAction of ['deny', 'approve']) {
  test(`a renewed payment page voids the earlier approval after a stop even when the fee returns (${nextAction})`, async t => {
    let firstHeight, firstFee, seen = 0;
    const { world, anchored } = await openFromTemplate(t, await getTemplate(t), {
      answer(page, buyer) {
        if (page.kind !== 'payment') return 'approve';
        seen++;
        if (seen === 1) {
          firstHeight = buyer.node.height;
          firstFee = buyer.node.networkFee;
          buyer.node.height++;
          buyer.node.networkFee++;
          return 'approve';
        }
        if (seen === 2) {
          buyer.stop('kill');
          return 'approve';
        }
        return nextAction;
      },
    });
    const start = world.effects();
    const first = await world.pay(anchored);
    assert.deepEqual([first.code, first.value?.outcome.code], [null, 'writes_stopped']);
    assert.equal(paymentPages(world).length, 2);
    assert.equal(world.effects().signatures, start.signatures);
    assert.equal(world.effects().broadcasts, start.broadcasts);

    world.stop(null);
    world.node.height = firstHeight;
    world.node.networkFee = firstFee;
    const second = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
    const pages = paymentPages(world);
    assert.equal(pages.length, 3);
    assert.match(pages[2].html, /earlier one no longer counts/i);
    if (nextAction === 'deny') {
      assert.deepEqual([second.code, second.value?.outcome.code, second.value?.outcome.cause], [null, 'order_recorded_never_paid', 'approval_declined']);
      assert.equal(world.effects().signatures, start.signatures);
      assert.equal(world.effects().broadcasts, start.broadcasts);
    } else {
      assert.deepEqual([second.code, second.value?.status], [null, 'settled_verified']);
      assert.equal(world.effects().signatures, start.signatures + 1);
      assert.equal(world.effects().broadcasts, start.broadcasts + 1);
    }
  });
}

test('a renewed payment page voids the earlier approval after an error and enforces the page cap', async t => {
  let firstHeight, firstFee, seen = 0;
  const { world, anchored } = await openFromTemplate(t, await getTemplate(t), {
    answer(page, buyer) {
      if (page.kind !== 'payment') return 'approve';
      seen++;
      if (seen === 1) {
        firstHeight = buyer.node.height;
        firstFee = buyer.node.networkFee;
        buyer.node.height++;
        buyer.node.networkFee++;
        return 'approve';
      }
      if (seen === 2) throw new Error('page_failed');
      buyer.stop('kill');
      return 'approve';
    },
  });
  world.on('guard.closeBinding', () => { throw new Error('close_failed'); });
  const start = world.effects();
  const first = await world.pay(anchored);
  assert.equal(first.code, null);
  assert.equal(paymentPages(world).length, 2);
  assert.equal(world.effects().signatures, start.signatures);
  assert.equal(world.effects().broadcasts, start.broadcasts);

  world.node.height = firstHeight;
  world.node.networkFee = firstFee;
  const second = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
  assert.deepEqual([second.code, second.value?.outcome.code], [null, 'writes_stopped']);
  assert.equal(paymentPages(world).length, 3);
  assert.equal(world.effects().signatures, start.signatures);
  assert.equal(world.effects().broadcasts, start.broadcasts);

  world.stop(null);
  world.on('guard.closeBinding');
  const third = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
  assert.deepEqual([third.code, third.value?.outcome.code, third.value?.outcome.cause], [null, 'order_recorded_never_paid', 'paid_approval_stale']);
  assert.equal(paymentPages(world).length, 3);
  assert.equal(world.effects().signatures, start.signatures);
  assert.equal(world.effects().broadcasts, start.broadcasts);
});

test('purchase_wallet_blocked before issue at claim passes through without closing or cancelling', async t => {
  const blockerId = 'pur_0000000000000099';
  const details = { blockingPurchaseId: blockerId, stage: 'anchor', paying: true };
  const expectedText = walletBlockedText(blockerId, 'anchor', true);
  const { world, anchored } = await openFromTemplate(t, await getTemplate(t));
  world.on('guard.claimPreparedWrite', () => {
    const error = new Error(expectedText);
    error.code = 'purchase_wallet_blocked';
    error.details = details;
    throw error;
  });
  const start = world.effects();
  const res = await world.pay(anchored);
  assert.equal(res.code, 'purchase_wallet_blocked');
  assert.equal(res.error.message, expectedText);
  assert.deepEqual(res.error.details, details);
  assert.equal(world.count('service.cancel'), 0);
  const saved = await world.saved(anchored.id);
  assert.equal(saved.approval2.closed, false);
  assert.equal(world.effects().signatures, start.signatures);
  assert.equal(world.effects().broadcasts, start.broadcasts);
});

test('purchase_wallet_blocked after the payment slot is issued stays held', async t => {
  const blockerId = 'pur_0000000000000099';
  const { world, anchored } = await openFromTemplate(t, await getTemplate(t));
  world.on('guard.claimPreparedWrite', async (run, owner, input) => {
    await run(owner, input);
    const error = new Error(walletBlockedText(blockerId, 'anchor', true));
    error.code = 'purchase_wallet_blocked';
    error.details = { blockingPurchaseId: blockerId, stage: 'anchor', paying: true };
    throw error;
  });
  world.on('guard.withdrawPreparedWrite', () => { throw new Error('unproven'); });
  const start = world.effects();
  const res = await world.pay(anchored);
  assert.equal(res.code, null);
  assert.equal(res.value.outcome.class, 'unknown');
  assert.equal(res.value.status, 'payment_handoff');
  assert.equal(world.count('service.cancel'), 0);
  const saved = await world.saved(anchored.id);
  assert.equal(saved.approval2.closed, false);
  assert.equal(saved.slots['2:payment'].writeState, 'issued');
  assert.equal(world.effects().signatures, start.signatures);
  assert.equal(world.effects().broadcasts, start.broadcasts);
});
