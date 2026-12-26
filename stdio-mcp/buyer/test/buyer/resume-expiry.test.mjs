// Continue an anchored purchase in its original process, across the daily limit and the end of the seller delegation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPayWorld, settle } from '../helpers/pay-world.mjs';

const resume = (world, purchaseId) => settle(world.buyer.resume({ purchaseId }));
const move = 'lane.rolloverIfDue', run = 'reconciliation.run', gate = 'reconciliation.requireReconciled';
const steps = ['guard.recordApproval2', 'lane.coverage', 'lane.registerStep', 'guard.beginStep', 'adapter.walletFor'];
const checked = [run, 'lane.coverage', 'lane.coverage', gate, gate];
const saved = world => [world.journalFile, world.ledgerFile].map(file => readFileSync(file, 'utf8'));

test('the delegated payment stops at expiry and the client keeps its margin before expiry', async t => {
  const world = await createPayWorld(t);
  const { id, operation } = await world.startAnchored(), end = operation.state.protocol.sessionDelegation.payload.expiresAt;
  world.events.length = 0;
  const files = saved(world), effects = world.effects();
  world.clock.now = () => end;
  const result = await resume(world, id);
  assert.deepEqual([result.code, result.value?.outcome.code, result.value?.outcome.class, result.value?.next], [null, 'seller_delegation_expired', 'readback-only', 'none']);
  assert.deepEqual([world.names(run, gate, 'page.prepare', move, ...steps), saved(world), world.effects()], [checked, files, effects]);

  world.events.length = 0;
  world.clock.now = () => end - 1000;
  let challengeCode;
  world.on('service.issueApprovalChallenge', async run => {
    try { return await run(); } catch (error) { challengeCode = error.code; throw error; }
  });
  const near = await resume(world, id);
  // Pay ends the recorded order after the yes. The client's margin warning is outside the fixed Pay reasons.
  assert.equal(challengeCode, 'seller_delegation_expiring');
  assert.deepEqual([near.code, near.value?.status, near.value?.outcome, near.value?.next], [null, 'order_recorded_never_paid', {
    code: 'order_recorded_never_paid', class: 'readback-only', cause: 'buyer_operation_refused', retry: 'none', transportInvoked: null,
  }, 'none']);
  assert.deepEqual(world.names(run, gate, 'page.prepare', move, 'service.issueApprovalChallenge', ...steps), [...checked, 'page.prepare', move, 'service.issueApprovalChallenge']);
  const journal = JSON.parse(files[0]), [after, ledger] = saved(world);
  journal.entries[id].payment = 'failed';
  journal.revision++;
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual([JSON.parse(after), ledger, world.effects()], [journal, files[1], { ...effects, pages: effects.pages + 1 }]);
});
