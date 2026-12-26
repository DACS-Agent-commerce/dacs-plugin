// Continue an anchored purchase in its original process, across the daily limit and the end of the seller delegation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPayWorld, DAY, DEM, settle, START } from '../helpers/pay-world.mjs';

const beforeMidnight = Math.ceil(START / DAY) * DAY - 120_000;
const resume = (world, purchaseId) => settle(world.buyer.resume({ purchaseId }));
const move = 'lane.rolloverIfDue', run = 'reconciliation.run', gate = 'reconciliation.requireReconciled';
const steps = ['guard.recordApproval2', 'lane.coverage', 'lane.registerStep', 'guard.beginStep', 'adapter.walletFor'];
const checked = [run, 'lane.coverage', 'lane.coverage', gate, gate];
const saved = world => [world.journalFile, world.ledgerFile].map(file => readFileSync(file, 'utf8'));

test('a full day leaves the move list unchanged and the question is asked only once', async t => {
  const world = await createPayWorld(t, { startAt: beforeMidnight, answer(page, buyer) {
    if (page.kind === 'pay-approval') {
      buyer.advance(180_000);
      buyer.ledger.setUserLimit(DEM);
    }
    return 'approve';
  } });
  const { id } = await world.startAnchored(), debits = world.ledger.keyedAll();
  const moves = () => JSON.parse(readFileSync(world.journalFile, 'utf8')).moves ?? [], before = moves();
  world.events.length = 0;
  const effects = world.effects(), first = await resume(world, id);
  // The yes was given before the move was refused. Pay closes this order and reports the limit as its cause.
  const ended = { code: 'order_recorded_never_paid', class: 'readback-only', retry: 'none', transportInvoked: null };
  assert.deepEqual([first.code, first.value?.status, first.value?.outcome, first.value?.next],
    [null, ended.code, { ...ended, cause: 'purchase_budget_cap_exceeded' }, 'none']);
  assert.deepEqual([world.readers.operation(id).status, (await world.saved(id)).entry.payment, world.count('service.cancel')], ['cancelled', 'failed', 1]);
  assert.deepEqual(world.names(run, gate, 'page.prepare', move, ...steps), [...checked, 'page.prepare', move]);
  assert.deepEqual([moves(), world.ledger.keyedAll(), world.effects()], [before, debits, { ...effects, pages: effects.pages + 1 }]);
  world.ledger.setUserLimit(500n * DEM);
  const files = saved(world), counts = world.effects();
  for (const turn of [1, 2]) {
    const next = await resume(world, id);
    assert.deepEqual([next.code, next.value?.status, next.value?.outcome, next.value?.next], [null, ended.code, ended, 'none'], turn);
    assert.deepEqual([world.count(gate), world.count(run), world.count('service.cancel')], [2, 1, 1]);
    assert.deepEqual([saved(world), world.effects(), world.count(move)], [files, counts, 1]);
  }
});
