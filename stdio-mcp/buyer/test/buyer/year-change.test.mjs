// The daily limits of a purchase that is open while the year changes, through the real purchase factory. A second wallet over the same state folder uses up the
// number of purchases of both days. Both purchase switches are open in this file.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.NODE_ENV = 'test';
const { createFactoryWorld, DEM, settle } = await import('../helpers/factory-world.mjs');
const { amountsOf, countedOf, journalOf, movableClock } = await import('../helpers/purchase-rows.mjs');
const { isPaymentFeeRead } = await import('../helpers/world-effects.mjs');
const { reservationKey, SpendLedger } = await import('../../dist/spend.js');

const NEW_YEAR = Date.parse('2027-01-01T00:00:00.000Z'), OLD_DAY = '2026-12-31', NEW_DAY = '2027-01-01', LIMIT = 4_000n * DEM, FULL = { code: 'purchase_budget_cap_exceeded' };
const fileOf = folder => readFileSync(join(folder, 'spend-ledger.json'), 'utf8');

test('the daily limits hold through the change of day and year', async t => {
  const clock = movableClock(t);
  let isHeld = true, world = null;
  const w = world = await createFactoryWorld(t, { startAt: NEW_YEAR - 300_000, settings: { DEMOS_DAILY_CAP_DEM: '4000' }, chain(message) { if (isHeld && isPaymentFeeRead(message, world)) throw new TypeError('fetch failed'); } });
  new SpendLedger(w.stateDir, 10_000n * DEM, () => new Date(w.clock.now())).setUserLimit(LIMIT);
  const { adapter } = await w.factory.get(), { value: open, error } = await settle(adapter.buy(w.request)), id = open?.purchaseId;
  await Promise.allSettled(w.visits);
  assert.deepEqual([open?.status, w.links.length, w.node.broadcasts], ['awaiting_approval', 2, 1], error?.stack ?? JSON.stringify(open));
  isHeld = false;

  const folder = join(w.keyDir, 'second.keystore.purchase-budget'), second = new SpendLedger(folder, 10_000n * DEM, () => new Date(w.clock.now()), w.stateDir);
  /** The second wallet makes the purchases `from` to `to`, each with the smallest amount, so that only their number can be too much. */
  const fill = (from, to) => { for (let n = from; n <= to; n++) second.reserveKeyed(reservationKey(`purchase ${n}`, 'anchor'), { priceOs: 0n, networkFeeOs: 1n, storageFeeOs: 0n }, 'purchase'); };
  const budgets = () => [fileOf(`${w.keystorePath}.purchase-budget`), fileOf(folder)], count = () => [w.links.length, w.sigs.messages, w.sigs.transactions, w.node.confirms, w.node.broadcasts];
  const days = () => amountsOf(w, id).map(({ day, moves }) => [day, moves.map(({ fromDay, toDay }) => [fromDay, toDay])]);

  // The old day is full with the open purchase and 39 others.
  fill(1, 39);
  clock.move(NEW_YEAR - 1_000 - w.clock.now());
  clock.stop();
  const oldDay = budgets(), before = count();
  assert.throws(() => fill(40, 40), FULL);
  assert.equal((await settle(adapter.buy({ ...w.request, newPurchase: true }))).code, 'unpaid_purchase_account_limit', 'the wallet itself has an open purchase');
  assert.deepEqual([budgets(), count(), days()], [oldDay, before, [[OLD_DAY, []], [OLD_DAY, []]]]);

  // The new day begins, and nothing moves by itself.
  clock.move(1_000);
  assert.deepEqual([w.clock.now(), budgets()], [NEW_YEAR, oldDay]);

  // The open purchase goes on. Both of its amounts move to the new day once, and it is paid once.
  clock.go();
  const { value: paid, error: refused } = await settle(adapter.resume({ purchaseId: id })), moved = [[NEW_DAY, [[OLD_DAY, NEW_DAY]]], [NEW_DAY, [[OLD_DAY, NEW_DAY]]]];
  await Promise.allSettled(w.visits);
  assert.deepEqual([paid?.purchaseId, paid?.status, count()], [id, 'settled_verified', [4, 13, 2, 2, 2]], refused?.stack ?? JSON.stringify(paid));
  assert.deepEqual([days(), countedOf(w, id), journalOf(w).moves.map(({ stage, state }) => [stage, state])], [moved, [['anchor', false, true], ['payment', true, true]], [['anchor', 'done'], ['payment', 'done']]]);
  const [paidBudget, untouched] = budgets();
  assert.equal(untouched, oldDay[1], 'the other purchases of the old day stay with it');
  assert.equal((await settle(adapter.resume({ purchaseId: id }))).value?.status, 'settled_verified');
  await w.factory.close();
  const next = (await w.openFactory().factory.get()).adapter;
  assert.equal((await settle(next.resume({ purchaseId: id }))).value?.status, 'settled_verified');
  assert.deepEqual([budgets(), count()], [[paidBudget, untouched], [4, 13, 2, 2, 2]], 'a repeat and a restart move and count nothing');

  // The new day takes 40 purchases as well, and the moved one counts as one of them.
  fill(41, 78);
  fill(79, 79);
  const full = budgets();
  assert.throws(() => fill(80, 80), FULL);
  assert.equal((await settle(next.buy({ ...w.request, newPurchase: true }))).code, FULL.code);
  assert.deepEqual([budgets(), count()], [full, [4, 13, 2, 2, 2]], 'a refused purchase asks for nothing and reserves nothing');
});
