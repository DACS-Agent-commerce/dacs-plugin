// The amounts of an order record whose page was declined or expired: freed, another purchase of the same UTC budget day can use them once.
// Kept, they count for that day only and never carry over to the next day. The buyer reads in plain words whether they still count, and that
// nothing was paid.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStartWorld, CEILING_OS, HOUR, PRICE_OS } from '../helpers/start-world.mjs';
import { assertSaysKept, assertUnsent, BOTH, finished, ONE_CREATE, refuseRelease, REFUSAL, runStart, sentOf } from '../helpers/start-checks.mjs';

const { CREATE_STORAGE_RESERVE_OS } = await import('@kynesyslabs/dacs-client');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');

const ONE_PURCHASE_OS = PRICE_OS + BigInt(CREATE_STORAGE_RESERVE_OS) + 2n * BigInt(CEILING_OS);
const ENDINGS = [
  ['declined', 'approval_declined', () => 'deny'],
  ['expired', 'approval_expired', world => { world.advance(300_001); return 'leave'; }],
];
/** A world whose daily limit fits one purchase. Its first order-record page ends with `onFirstAnchor`, and every other page is approved. */
function limitedWorld(t, onFirstAnchor) {
  let isFirst = true;
  return createStartWorld(t, { limitOs: ONE_PURCHASE_OS, answer(page, given) {
    if (page.kind === 'start' || !isFirst) return 'approve';
    isFirst = false;
    return onFirstAnchor(given, page);
  } });
}

test('a new purchase of the same day can use the freed amount of a declined or expired order-record page again, once', async t => {
  for (const [name, expectedCode, onFirstAnchor] of ENDINGS) await t.test(name, async t => {
    const world = await limitedWorld(t, onFirstAnchor), first = await finished(world, await world.buy());
    assertUnsent(first, expectedCode);
    assert.equal(world.ledger.spentToday(), 0n);

    const second = await finished(world, await world.buy('same-day-report'));
    assert.deepEqual([second.view?.status, sentOf(second.effects), second.saved.held, world.ledger.spentToday()], ['awaiting_approval', ONE_CREATE, BOTH, ONE_PURCHASE_OS]);
    const day = new Date(world.clock.now()).toISOString().slice(0, 10);
    assert.deepEqual(world.ledger.keyedAll().map(row => [row.purchaseId, row.stage, row.day, row.released, row.settlements.length]).sort(),
      [[first.id, 'anchor', day, true, 1], [first.id, 'payment', day, true, 1], [second.id, 'anchor', day, false, 0], [second.id, 'payment', day, false, 0]].sort());

    // The amount is in use again, so a third purchase is refused before any page.
    const pagesBefore = world.pages.length, third = await world.buy('third-report');
    assert.deepEqual([third.code, world.pages.length, world.ledger.spentToday()], ['purchase_budget_cap_exceeded', pagesBefore, ONE_PURCHASE_OS]);
  });
});

test('a declined or expired order-record reservation ends with its budget day and never carries over to the next day', async t => {
  for (const [name, expectedCode, onFirstAnchor] of ENDINGS) await t.test(name, async t => {
    const world = await limitedWorld(t, onFirstAnchor);
    refuseRelease(world);
    const day1 = new Date(world.clock.now()).toISOString().slice(0, 10);
    const first = await finished(world, await world.buy());
    assertUnsent(first, expectedCode, { isKept: true });
    assert.equal(world.ledger.spentToday(), ONE_PURCHASE_OS);
    assert.throws(() => world.ledger.checkPurchase(1n, 'purchase'), { code: 'purchase_budget_cap_exceeded' });

    // Same UTC day: the kept reservation still counts, so another purchase for the same daily limit is refused before any page.
    const pagesBefore = world.pages.length;
    const sameDay = await world.buy('same-day-report');
    assert.deepEqual([sameDay.code, world.pages.length], ['purchase_budget_cap_exceeded', pagesBefore]);

    // Next UTC day: the kept reservation stays on day 1, never carries over, does not block reconciliation, and the full limit is available.
    world.advance(13 * HOUR);
    const day2 = new Date(world.clock.now()).toISOString().slice(0, 10);
    assert.notEqual(day2, day1);
    assert.equal(world.ledger.spentToday(), 0n);
    assert.doesNotThrow(() => world.ledger.checkPurchase(ONE_PURCHASE_OS, 'purchase'));
    const day1Debits = world.ledger.keyedAll().filter(row => row.purchaseId === first.id);
    assert.deepEqual(day1Debits.map(row => [row.stage, row.day, row.moves.length, row.released]).sort(),
      [['anchor', day1, 0, false], ['payment', day1, 0, false]]);
    const recon = await world.journal.withLock(owner => world.lane.reconcileAtOpen(owner));
    assert.deepEqual(recon.unmatched, []);

    const nextDay = await finished(world, await world.buy('next-day-report'));
    assert.deepEqual([nextDay.answer.code, nextDay.view?.status, nextDay.view?.outcome.class], [null, 'awaiting_approval', 'progress']);
    assert.deepEqual([nextDay.saved.held, world.ledger.spentToday()], [BOTH, ONE_PURCHASE_OS]);
    const day1After = world.ledger.keyedAll().filter(row => row.purchaseId === first.id);
    assert.deepEqual(day1After.map(row => [row.stage, row.day, row.moves.length]).sort(), [['anchor', day1, 0], ['payment', day1, 0]]);
  });
});

test('a declined or expired order-record answer tells the buyer in plain words whether the amount still counts for the day it was reserved and never that something was paid', async t => {
  const assertNoPaidClaim = message => {
    assert.match(message, /Nothing was paid\./);
    const withoutNegation = message.replaceAll(/Nothing was paid\./g, '');
    assert.doesNotMatch(withoutNegation, /\b(?:paid|charged|spent|debited)\b/i, message);
  };
  for (const isKept of [false, true]) for (const [name, expectedCode, onAnchor] of ENDINGS) await t.test(`${name}, and the amount is ${isKept ? 'kept' : 'freed'}`, async t => {
    const world = await createStartWorld(t, { answer: (page, given) => page.kind === 'start' ? 'approve' : onAnchor(given, page) });
    if (isKept) refuseRelease(world);
    const tools = createPurchaseTools(world.buyer);
    const { isError, result: view } = await tools.buy({ ...world.requestOf(), new_purchase: false });
    assert.deepEqual([isError, view.outcome.class, view.outcome.code, view.diagnostics.reservation], [false, 'refused', expectedCode, isKept ? 'purchase_release_unproven' : 'released']);
    assert.match(view.message, /not sent/i);
    if (isKept) assertSaysKept(view); else assert.doesNotMatch(view.message, /still counts/i);
    assertNoPaidClaim(view.message);
  });

  await t.test('released unsent start before CREATE does not claim the amount still counts', async t => {
    const run = await runStart(t, { before(world) { world.seller.refuse('begin', REFUSAL); } });
    assertUnsent(run, 'context_generated_at', { attempted: false });
    assert.match(run.view.message, /not sent/i);
    assert.doesNotMatch(run.view.message, /still counts/i);
    assertNoPaidClaim(run.view.message);
  });
});
