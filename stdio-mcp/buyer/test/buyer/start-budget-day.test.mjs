// Declined or expired order-record pages keep the amount reserved for that UTC budget day only, never carry it over to the next day, and
// tell the buyer in plain words that the reserved amount still counts for today and that nothing was paid.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStartWorld, CEILING_OS, HOUR, PRICE_OS } from '../helpers/start-world.mjs';
import { assertUnsent, BOTH, finished, REFUSAL, runStart } from '../helpers/start-checks.mjs';

const { CREATE_STORAGE_RESERVE_OS } = await import('@kynesyslabs/dacs-client');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');

const ONE_PURCHASE_OS = PRICE_OS + BigInt(CREATE_STORAGE_RESERVE_OS) + 2n * BigInt(CEILING_OS);

test('a declined or expired order-record reservation ends with its budget day and never carries over to the next day', async t => {
  const cases = [
    ['declined', 'approval_declined', () => 'deny'],
    ['expired', 'approval_expired', world => { world.advance(300_001); return 'leave'; }],
  ];
  for (const [name, expectedCode, onFirstAnchor] of cases) await t.test(name, async t => {
    let isFirst = true;
    const world = await createStartWorld(t, {
      limitOs: ONE_PURCHASE_OS,
      answer(page, given) {
        if (page.kind === 'start') return 'approve';
        if (isFirst) { isFirst = false; return onFirstAnchor(given, page); }
        return 'approve';
      },
    });
    const day1 = new Date(world.clock.now()).toISOString().slice(0, 10);
    const first = await finished(world, await world.buy());
    assertUnsent(first, expectedCode);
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
    assert.deepEqual([nextDay.answer.code, nextDay.view?.status, nextDay.view?.outcome.code], [null, 'awaiting_approval', 'start_only_cut']);
    assert.deepEqual([nextDay.saved.held, world.ledger.spentToday()], [BOTH, ONE_PURCHASE_OS]);
    const day1After = world.ledger.keyedAll().filter(row => row.purchaseId === first.id);
    assert.deepEqual(day1After.map(row => [row.stage, row.day, row.moves.length]).sort(), [['anchor', day1, 0], ['payment', day1, 0]]);
  });
});

test('a declined or expired order-record answer tells the buyer in plain words that the amount still counts for today and never that something was paid', async t => {
  const assertNoPaidClaim = message => {
    assert.match(message, /Nothing was paid\./);
    const withoutNegation = message.replaceAll(/Nothing was paid\./g, '');
    assert.doesNotMatch(withoutNegation, /\b(?:paid|charged|spent|debited)\b/i, message);
  };
  for (const [name, expectedCode, onAnchor] of [
    ['declined', 'approval_declined', () => 'deny'],
    ['expired', 'approval_expired', world => { world.advance(300_001); return 'leave'; }],
  ]) await t.test(name, async t => {
    const world = await createStartWorld(t, { answer: (page, given) => page.kind === 'start' ? 'approve' : onAnchor(given, page) });
    const tools = createPurchaseTools(world.buyer);
    const { isError, result: view } = await tools.buy({ ...world.requestOf(), new_purchase: false });
    assert.deepEqual([isError, view.outcome.class, view.outcome.code, view.diagnostics.reservation], [false, 'refused', expectedCode, 'purchase_release_unproven']);
    assert.match(view.message, /not sent/i);
    assert.match(view.message, /still counts toward today's daily limit/i);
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
