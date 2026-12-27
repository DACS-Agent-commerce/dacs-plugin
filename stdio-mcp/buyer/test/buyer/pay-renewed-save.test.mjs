// Renewed payment page recovery when a post-commit save check fails on the real journal.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

let template;
const getTemplate = t => (template ??= createAnchoredTemplate(t));
const paymentPages = world => world.pages.filter(page => page.kind === 'payment');
const savedPayment = saved => JSON.parse(saved.slots['2:payment'].request).content.content;

/**
 * Open a purchase where page 1 is saved, page 2 is shown after a fee and height change, and
 * `fault` fires either after the real journal write (post-commit) or before it.
 */
async function failOnPage2Save(t, { mode, page2Action = 'approve', page3Action = 'deny' }) {
  let p1Height, p1Fee, p2Height, p2Fee, seen = 0, inRefresh = false, revBefore = null, faulted = false;
  const { world, anchored } = await openFromTemplate(t, await getTemplate(t), {
    answer(page, buyer) {
      if (page.kind !== 'payment') return 'approve';
      seen++;
      if (seen === 1) {
        p1Height = buyer.node.height;
        p1Fee = buyer.node.networkFee;
        buyer.node.height++;
        buyer.node.networkFee++;
        return 'approve';
      }
      if (seen === 2) {
        p2Height = buyer.node.height;
        p2Fee = buyer.node.networkFee;
        if (page2Action === 'stop') {
          buyer.stop('kill');
          return 'approve';
        }
        return 'approve';
      }
      return page3Action;
    },
  });

  if (mode === 'post-commit') {
    world.on('guard.refreshPreparedWrite', async (run, owner, input) => {
      inRefresh = true;
      revBefore = world.journal.liveView().revision;
      try {
        return await run(owner, input);
      } finally {
        inRefresh = false;
      }
    });
    world.on('lane.coverage', (run, input) => {
      if (inRefresh && !faulted && revBefore !== null && world.journal.liveView().revision > revBefore) {
        faulted = true;
        throw new Error('post_commit_check_failed');
      }
      return run(input);
    });
  } else if (mode === 'pre-commit') {
    world.on('guard.refreshPreparedWrite', () => {
      faulted = true;
      throw new Error('pre_commit_save_failed');
    });
  }
  world.on('guard.closeBinding', () => { throw new Error('close_failed'); });

  const start = world.effects();
  const first = await world.pay(anchored);
  assert.equal(first.code, null);
  assert.equal(paymentPages(world).length, 2);
  assert.equal(world.effects().signatures, start.signatures);
  assert.equal(world.effects().broadcasts, start.broadcasts);
  if (mode !== 'page-stop') assert.equal(faulted, true);

  const afterFirst = await world.saved(anchored.id);
  assert.equal(afterFirst.approval2.closed, false);
  assert.equal(afterFirst.slots['2:payment'].writeState, 'approved');
  const savedDetails = savedPayment(afterFirst);

  // Clear injected faults for resume.
  world.on('guard.refreshPreparedWrite');
  world.on('lane.coverage');
  world.on('guard.closeBinding');
  world.stop(null);

  return { world, anchored, start, p1Height, p1Fee, p2Height, p2Fee, savedDetails };
}

test('resume after a post-commit save check failure on page 2 continues with the saved preview when unchanged', async t => {
  const { world, anchored, start, p2Height, p2Fee, savedDetails } = await failOnPage2Save(t, { mode: 'post-commit' });
  const p2Digest = paymentPages(world)[1].card.digest;
  const p1Digest = paymentPages(world)[0].card.digest;
  assert.notEqual(p2Digest, p1Digest);
  assert.equal(savedDetails.debit.networkFeeDem, String(p2Fee));
  assert.equal(Object.hasOwn(savedDetails, 'referenceBlock'), false);

  // Keep node returning the exact same page 2 preview.
  world.node.height = p2Height;
  world.node.networkFee = p2Fee;
  const second = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
  assert.equal(second.code, null);
  assert.notEqual(second.value?.outcome?.cause, 'approval_card_invalid');
  assert.equal(second.value?.status, 'settled_verified');
  assert.equal(paymentPages(world).length, 2);
  assert.equal(world.effects().signatures, start.signatures + 1);
  assert.equal(world.effects().broadcasts, start.broadcasts + 1);
});

for (const nextAction of ['approve', 'deny']) {
  test(`resume after a post-commit save check failure on page 2 opens page 3 on a changed preview (${nextAction})`, async t => {
    const { world, anchored, start, p2Height, p2Fee, savedDetails } = await failOnPage2Save(t, { mode: 'post-commit', page3Action: nextAction });
    assert.equal(savedDetails.debit.networkFeeDem, String(p2Fee));
    assert.equal(Object.hasOwn(savedDetails, 'referenceBlock'), false);

    // Move to a third preview with a different fee and height.
    world.node.height = p2Height + 1;
    world.node.networkFee = p2Fee + 1;
    const second = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
    assert.equal(second.code, null);
    assert.equal(paymentPages(world).length, 3);
    assert.match(paymentPages(world)[2].html, /earlier one no longer counts/i);
    if (nextAction === 'approve') {
      assert.equal(second.value?.status, 'settled_verified');
      assert.equal(world.effects().signatures, start.signatures + 1);
      assert.equal(world.effects().broadcasts, start.broadcasts + 1);
    } else {
      assert.deepEqual([second.value?.outcome?.code, second.value?.outcome?.cause], ['order_recorded_never_paid', 'approval_declined']);
      assert.equal(world.effects().signatures, start.signatures);
      assert.equal(world.effects().broadcasts, start.broadcasts);
    }
  });
}

test('resume after a pre-commit save failure on page 2 still opens page 3 when the preview returns to page 1', async t => {
  const { world, anchored, start, p1Height, p1Fee, savedDetails } = await failOnPage2Save(t, { mode: 'pre-commit', page3Action: 'deny' });
  assert.equal(savedDetails.debit.networkFeeDem, String(p1Fee));
  assert.equal(Object.hasOwn(savedDetails, 'referenceBlock'), false);

  // Return to exact page 1 values; the voided page 1 approval must not count again.
  world.node.height = p1Height;
  world.node.networkFee = p1Fee;
  const second = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
  assert.equal(second.code, null);
  assert.equal(paymentPages(world).length, 3);
  assert.match(paymentPages(world)[2].html, /earlier one no longer counts/i);
  assert.deepEqual([second.value?.outcome?.code, second.value?.outcome?.cause], ['order_recorded_never_paid', 'approval_declined']);
  assert.equal(world.effects().signatures, start.signatures);
  assert.equal(world.effects().broadcasts, start.broadcasts);
});

test('resume after a stop on page 2 before saving opens page 3 when the node returns page 2', async t => {
  const { world, anchored, start, p1Fee, p2Height, p2Fee, savedDetails } = await failOnPage2Save(t, { mode: 'page-stop', page2Action: 'stop', page3Action: 'deny' });
  assert.equal(savedDetails.debit.networkFeeDem, String(p1Fee));
  assert.equal(Object.hasOwn(savedDetails, 'referenceBlock'), false);

  world.node.height = p2Height;
  world.node.networkFee = p2Fee;
  const second = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
  assert.equal(second.code, null);
  assert.equal(paymentPages(world).length, 3);
  assert.match(paymentPages(world)[2].html, /earlier one no longer counts/i);
  assert.deepEqual([second.value?.outcome?.code, second.value?.outcome?.cause], ['order_recorded_never_paid', 'approval_declined']);
  assert.equal(world.effects().signatures, start.signatures);
  assert.equal(world.effects().broadcasts, start.broadcasts);
});
