// How late a payment may still be signed: a minute before the first of the approval, the seller's session, the seller's code and the begin ends.
// A payment that is later is not claimed and not signed, and its purchase ends. Once it is signed, this time stops nothing.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const SECOND = 1000, MINUTE = 60 * SECOND, FIVE_MINUTES = 5 * MINUTE;
let template = null;
const kinds = world => world.pages.map(({ kind }) => kind);
/** Give the driver the saved purchase with one of its times changed. */
const change = (world, edit) => world.on('readers.operation', run => { const copy = structuredClone(run()); edit(copy.state.protocol); return copy; });

/** The client requires seven minutes left in the saved session to start a payment. */
const AS_SAVED = 'the session as it was saved';
/** Which saved time ends first, and when. */
const FIRST = {
  [AS_SAVED]: world => { const end = world.anchoredAt.state.protocol.sessionDelegation.payload.expiresAt; world.advance(end - FIVE_MINUTES - 4 * SECOND - world.clock.now()); return end; },
  "the seller's session": world => { const end = world.clock.now() + 3 * MINUTE; change(world, protocol => { protocol.sessionDelegation.payload.expiresAt = end; }); return end; },
  "the seller's code": world => { const end = world.clock.now() + 3 * MINUTE; change(world, protocol => { protocol.sessionCommandCapability.expiresAt = end; }); return end; },
  'the begin': world => { const end = world.clock.now() + 7.5 * MINUTE; change(world, protocol => { protocol.sessionBegin.scope.expiresAt = end; }); return end; },
  'the approval': world => world.clock.now() + FIVE_MINUTES,
};
/** Pay, with the page of the payment approved `left` before the first of those times, or at once. */
async function payWith(t, first, left = null) {
  let end = null;
  // Give the signing step a shorter session or begin once the first question is on screen.
  const duringQuestion = first === "the seller's session" || first === 'the begin';
  const answer = (page, world) => {
    if (page.kind === 'pay-approval' && duringQuestion) end = FIRST[first](world);
    if (page.kind === 'pay-approval' && first === 'the begin') world.advance(3.5 * MINUTE);
    if (page.kind === 'payment' && left !== null) world.advance(end - left - world.clock.now());
    return 'approve';
  };
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { answer }), start = world.effects();
  world.anchoredAt = anchored.operation;
  if (!duringQuestion) end = FIRST[first](world);
  return { world, anchored, id: anchored.id, sent: () => { const now = world.effects(); return [world.count('guard.claimPreparedWrite'), now.signatures - start.signatures, now.broadcasts - start.broadcasts]; } };
}

for (const first of Object.keys(FIRST)) {
  if (first === AS_SAVED) {
    test(`the first payment question ends before opening when ${first} is in its last six minutes`, async t => {
      const { world, anchored, id, sent } = await payWith(t, first, 10 * SECOND), { code, value } = await world.pay(anchored);
      assert.deepEqual([code, value.outcome.code, value.outcome.cause, sent(), kinds(world)], [null, 'order_recorded_never_paid', 'approval_expired', [0, 0, 0], []]);
      assert.deepEqual([(await world.saved(id)).approval2, (await world.saved(id)).entry.payment], [null, 'failed']);
    });
    continue;
  }
  test(`a payment page that is approved ten seconds before the end of ${first} claims and signs nothing and ends the purchase`, async t => {
    const { world, anchored, id, sent } = await payWith(t, first, 10 * SECOND), { code, value } = await world.pay(anchored);
    assert.deepEqual([code, value.outcome.code, value.outcome.cause, sent(), kinds(world)], [null, 'order_recorded_never_paid', 'approval_expired', [0, 0, 0], ['pay-approval', 'payment']]);
    assert.deepEqual([(await world.saved(id)).approval2.closed, (await world.saved(id)).entry.payment], [true, 'failed']);
  });
  test(`a payment page that is approved in time before the end of ${first} pays once, and that time stops nothing after the signature`, async t => {
    const { world, anchored, sent } = await payWith(t, first, 75 * SECOND);
    world.on('wallet.request', async (run, request) => { const done = await run(); if (request.method === 'sendTransaction') world.advance(25 * SECOND); return done; });
    const { code, value } = await world.pay(anchored);
    assert.deepEqual([code, value.status, sent(), kinds(world)], [null, 'settled_verified', [1, 1, 1], ['pay-approval', 'payment']]);
  });
}

test('a purchase without one of these saved times signs nothing for its payment', async t => {
  for (const drop of [protocol => { delete protocol.sessionCommandCapability; }, protocol => { delete protocol.sessionBegin.scope.expiresAt; }]) {
    const { world, anchored, sent } = await payWith(t, 'the approval');
    change(world, drop);
    const { value } = await world.pay(anchored);
    assert.deepEqual([value.outcome.cause, sent(), kinds(world), world.count('service.approve')], ['approval_expired', [0, 0, 0], [], 0]);
  }
});

test('a kept approval with less than a minute left is not used by the next call, which ends the purchase', async t => {
  const { world, anchored, id, sent } = await payWith(t, 'the approval');
  world.on('wallet.authorizePaidWrite', async run => { const permit = await run(); world.stop('kill'); return permit; });
  assert.equal((await world.pay(anchored)).value.outcome.code, 'writes_stopped');
  world.on('wallet.authorizePaidWrite');
  world.stop(null);
  world.advance(FIVE_MINUTES - 50 * SECOND);
  const { value } = await settle(world.payDriver.resume({ purchaseId: id }));
  assert.deepEqual([value.outcome.code, value.outcome.cause, sent(), kinds(world)], ['order_recorded_never_paid', 'approval_write_spent', [0, 0, 0], ['pay-approval', 'payment']]);
});
