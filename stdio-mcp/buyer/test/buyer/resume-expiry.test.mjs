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
  const [journal, ledger] = saved(world);
  assert.deepEqual([result.code, result.value?.outcome.code, result.value?.outcome.cause, result.value?.outcome.class, result.value?.next,
    world.names(run, gate, 'page.prepare', move, ...steps), world.effects(), world.count('service.cancel'),
    world.readers.operation(id).status, (await world.saved(id)).entry.payment],
    [null, 'order_recorded_never_paid', undefined, 'readback-only', 'none', [run, 'lane.coverage', 'lane.coverage', gate, run, 'lane.coverage', 'lane.coverage'], effects, 1, 'expired', 'failed']);
  assert.notEqual(journal, files[0]);
  assert.equal(ledger, files[1]);
});

test('the client keeps its signing margin on a live delegation', async t => {
  const world = await createPayWorld(t);
  const { id, operation } = await world.startAnchored(), end = operation.state.protocol.sessionDelegation.payload.expiresAt;
  world.events.length = 0;
  const files = saved(world), effects = world.effects();
  world.clock.now = () => end - 1000;
  await assert.rejects(world.service.issueApprovalChallenge({ operationId: id, token: world.readers.token(id), address: operation.terms.buyer.wallet }),
    { code: 'payment_time_too_short' });
  assert.equal(world.history(id).filter(type => type === 'payment_handoff').length, 0);
  assert.deepEqual([world.count('wallet.request'), world.count('guard.claimPreparedWrite'), world.effects()], [0, 0, effects]);
  world.events.length = 0;
  const near = await resume(world, id);
  assert.deepEqual([near.code, near.value?.outcome.code, near.value?.outcome.cause, near.value?.outcome.class, near.value?.next], [null, 'order_recorded_never_paid', 'approval_expired', 'readback-only', 'none']);
  assert.deepEqual(world.names(run, gate, 'page.prepare', move, 'service.issueApprovalChallenge', ...steps), checked);
  const [journal, ledger] = saved(world);
  assert.notEqual(journal, files[0]);
  assert.deepEqual([world.count('service.cancel'), world.readers.operation(id).status, (await world.saved(id)).entry.payment], [1, 'cancelled', 'failed']);
  assert.deepEqual([ledger, world.effects()], [files[1], effects]);
});

test('the client checks the delegation margin before returning the wallet message', async t => {
  const world = await createPayWorld(t);
  let identity;
  world.on('service.agreementIdentity', (run, { operationId }) => {
    const end = world.readers.operation(operationId).state.protocol.sessionBegin.scope.expiresAt;
    world.advance(end - 8 * 60_000 - world.clock.now());
    identity = run();
    return identity;
  });
  await world.buy();
  await assert.rejects(identity, { code: 'seller_delegation_expiring' });
  assert.equal(world.count('service.agreementDelegation'), 0);
});
