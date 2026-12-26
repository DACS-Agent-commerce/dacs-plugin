import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

let template;
for (const renewed of [false, true]) {
  test(`the ${renewed ? 'renewed' : 'first'} payment page shows and enforces the signing deadline`, async t => {
    let signBy;
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
      answer(page, buyer) {
        if (page.kind === 'payment') {
          if (renewed && page.number === 1) {
            buyer.node.height++;
            buyer.node.networkFee++;
          } else buyer.advance(signBy - buyer.clock.now());
        }
        return 'approve';
      },
    });
    signBy = world.clock.now() + 120_000;
    world.on('readers.operation', run => {
      const current = structuredClone(run());
      current.state.protocol.sessionCommandCapability.expiresAt = signBy + 60_000;
      return current;
    });
    const start = world.effects(), { code, value } = await world.pay(anchored);
    const pages = world.pages.filter(page => page.kind === 'payment');
    assert.equal(pages.length, renewed ? 2 : 1);
    for (const page of pages) {
      await page.visit;
      assert.equal(page.expiresAt, signBy);
      assert.ok(page.html.includes(`Sign before ${new Date(signBy).toISOString()}`));
    }
    if (renewed) assert.equal(pages[0].reply, 200);
    const last = pages.at(-1);
    await assert.rejects(last.handle.decision, /Approval expired/);
    assert.notEqual(last.reply, 200);
    assert.deepEqual([code, value.outcome.code, value.outcome.cause], [null, 'order_recorded_never_paid', 'approval_expired']);
    assert.match(value.message, /The time to sign the payment ran out\./);
    assert.match(value.message, /No payment was signed or sent\./);
    assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures, world.effects().broadcasts], [0, start.signatures, start.broadcasts]);
  });
}

test('the first payment question shows the signing cutoff and ends there before requesting a challenge', async t => {
  let signBy;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
    answer(page, buyer) {
      if (page.kind === 'pay-approval') buyer.advance(signBy - buyer.clock.now());
      return 'approve';
    },
  });
  signBy = world.clock.now() + 120_000;
  world.on('readers.operation', run => {
    const current = structuredClone(run());
    current.state.protocol.sessionBegin.scope.expiresAt = signBy + 60_000;
    return current;
  });
  const start = world.effects(), { value } = await world.pay(anchored);
  const [page] = world.pages;
  await page.visit;
  assert.equal(page.expiresAt, signBy);
  assert.ok(page.html.includes(`Sign before ${new Date(signBy).toISOString()}. Later approvals cannot be used.`));
  await assert.rejects(page.handle.decision, /Approval expired/);
  assert.notEqual(page.reply, 200);
  assert.deepEqual([value.outcome.cause, world.count('service.cancel'), world.count('service.issueApprovalChallenge')], ['approval_expired', 1, 0]);
  assert.deepEqual([world.pages.length, world.effects().signatures, world.effects().broadcasts], [1, start.signatures, start.broadcasts]);
});

const MINUTE = 60_000, DELEGATION_MARGIN = 5 * MINUTE, SIGN_MARGIN = MINUTE;

for (const beforeEnd of [5.5 * MINUTE, 4 * MINUTE]) {
  const label = beforeEnd === 5.5 * MINUTE ? '5 minutes 30 seconds' : '4 minutes';
  test(`the first payment question ends before opening when ${label} remain before delegation end`, async t => {
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
    const end = anchored.operation.state.protocol.sessionDelegation.payload.expiresAt;
    world.advance(end - beforeEnd - world.clock.now());
    const start = world.effects(), { code, value } = await world.pay(anchored);
    assert.deepEqual([code, value.outcome.code, value.outcome.cause], [null, 'order_recorded_never_paid', 'approval_expired']);
    assert.match(value.message, /never paid\.|was not paid\./);
    assert.deepEqual([world.pages.length, world.count('service.cancel'), world.count('service.issueApprovalChallenge')], [0, 1, 0]);
    assert.deepEqual([world.effects().signatures, world.effects().broadcasts], [start.signatures, start.broadcasts]);
  });
}

test('the first payment question opened 9 minutes before delegation end shows the accepted cutoff', async t => {
  let signBy;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
    answer(page, buyer) {
      if (page.kind === 'pay-approval') buyer.advance(signBy - 1000 - buyer.clock.now());
      return 'approve';
    },
  });
  const end = anchored.operation.state.protocol.sessionDelegation.payload.expiresAt;
  world.advance(end - 9 * MINUTE - world.clock.now());
  signBy = end - DELEGATION_MARGIN - SIGN_MARGIN;
  const { code, value } = await world.pay(anchored);
  const [page] = world.pages;
  await page.visit;
  assert.equal(page.expiresAt, signBy);
  assert.ok(page.html.includes(`Sign before ${new Date(signBy).toISOString()}. Later approvals cannot be used.`));
  assert.equal(world.count('service.issueApprovalChallenge'), 1);
  assert.equal(code, null);
  assert.notEqual(value.outcome.code, 'seller_delegation_expiring');
});
