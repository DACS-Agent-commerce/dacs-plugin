// Continue an anchored purchase in its original process, across the daily limit and the end of the seller delegation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld, settle } from '../helpers/pay-world.mjs';

const resume = (world, purchaseId) => settle(world.buyer.resume({ purchaseId }));
const move = 'lane.rolloverIfDue', run = 'reconciliation.run', gate = 'reconciliation.requireReconciled';
const steps = ['guard.recordApproval2', 'lane.coverage', 'lane.registerStep', 'guard.beginStep', 'adapter.walletFor'];
const checked = [run, 'lane.coverage', 'lane.coverage', gate, gate];

test('the delegation caps the guard and wallet while the client can still issue a challenge', async t => {
  const world = await createPayWorld(t);
  const { id, operation } = await world.startAnchored(), end = operation.state.protocol.sessionDelegation.payload.expiresAt;
  world.events.length = 0;
  const effects = world.effects();
  // One millisecond before the seven minutes that a payment needs. At the seven minutes themselves no page opens any more.
  world.clock.now = () => end - 420_001;
  world.on('readers.operation', read => ({ ...read(), expiresAt: new Date(end + 60_000).toISOString() }));
  const owners = [], trace = [];
  world.on('journal.withLock', (lock, callback) => lock(async owner => {
    owners.push(owner);
    try { return await callback(owner); } finally { trace.push('unlock'); }
  }));
  for (const label of [run, move, steps[0], steps[2], steps[3]]) {
    world.on(label, (call, owner) => {
      trace.push([label, owners.indexOf(owner), world.journal.isLive(owner)]);
      return call();
    });
  }
  world.on('adapter.walletFor', (call, owner) => {
    trace.push(['adapter.walletFor', owners.indexOf(owner), world.journal.isLive(owner)]);
    throw new Error('wallet unavailable');
  });
  const answer = await resume(world, id);
  assert.deepEqual(world.names(run, gate, 'page.prepare', move, ...steps), [...checked, 'page.prepare', move, ...steps], answer.code ?? answer.value?.outcome.code);
  assert.equal(new Set(owners).size, owners.length);
  assert.deepEqual(trace, ['unlock', [run, 1, true], 'unlock', ...[move, steps[0], ...steps.slice(2)].map(label => [label, 2, true]), 'unlock', 'unlock']);
  for (const name of ['guard.beginStep', 'adapter.walletFor']) assert.equal(world.argsOf(name)[0][1].deadlineAt, end, name);
  assert.deepEqual(world.effects(), { ...effects, pages: effects.pages + 1 });
});
