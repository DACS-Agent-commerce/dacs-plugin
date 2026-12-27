import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createPayWorld, settle } from '../helpers/pay-world.mjs';

async function stoppedClaim(t, enterGuard) {
  const world = await createPayWorld(t), { id } = await world.startAnchored();
  world.events.length = 0;
  const resume = () => settle(world.buyer.resume({ purchaseId: id }));
  const standing = () => [world.journalFile, world.ledgerFile].map(file => readFileSync(file, 'utf8'));
  const start = world.effects();
  let before;
  world.on('guard.claimPreparedWrite', (run, owner, input) => {
    before = standing();
    if (enterGuard === 'network') {
      const observed = world.guards.effectsStopped;
      world.guards.effectsStopped = () => {
        world.guards.effectsStopped = observed;
        world.stop('kill');
        return true;
      };
      return run();
    }
    world.stop('kill');
    if (enterGuard === 'unconfirmed') return run(owner, { ...input, kind: 'unknown' });
    if (!enterGuard) throw Object.assign(new Error('writes_stopped'), { code: 'writes_stopped' });
    return run();
  });
  const stopped = await resume();
  assert.deepEqual([stopped.code, stopped.value?.outcome.code, world.count('service.cancel')], [null, 'writes_stopped', 0]);
  assert.equal(world.count('guard.claimPreparedWrite'), 1);
  assert.deepEqual(standing(), before);
  const saved = await world.saved(id);
  assert.deepEqual([saved.approval2.closed, saved.slots['2:payment'].writeState, saved.entry.payment, saved.active, saved.held],
    [false, 'approved', 'approved', null, ['anchor', 'payment']]);
  assert.deepEqual([world.effects().signatures, world.effects().broadcasts], [start.signatures, start.broadcasts]);
  world.on('guard.claimPreparedWrite');
  world.stop(null);
  return { world, start, resume };
}

test('a stop during the guard checks leaves the saved payment and both reservations unchanged', async t => {
  const { world, start, resume } = await stoppedClaim(t, true);
  const paid = await resume(), after = world.effects();
  assert.equal(world.count('guard.refreshPreparedWrite'), 1);
  assert.equal(world.count('guard.claimPreparedWrite'), 2);
  assert.deepEqual([paid.value.status, after.signatures - start.signatures, after.broadcasts - start.broadcasts], ['settled_verified', 1, 1]);
  assert.deepEqual([world.count('service.approve'), world.count('page.prepare'), world.count('service.cancel')], [1, 2, 0]);
  assert.deepEqual([(await resume()).value, world.effects()], [paid.value, after]);
});

test('a stop at the claim before the guard registers an attempt allows one continuation', async t => {
  const { world, start, resume } = await stoppedClaim(t, false);
  const paid = await resume(), after = world.effects();
  assert.deepEqual([paid.code, paid.value?.status, after.signatures - start.signatures, after.broadcasts - start.broadcasts], [null, 'settled_verified', 1, 1]);
  assert.deepEqual([world.count('service.approve'), world.count('page.prepare'), world.count('service.cancel')], [1, 2, 0]);
  assert.deepEqual([(await resume()).value, world.effects()], [paid.value, after]);
});

test('a registered attempt without a confirmed guard stop ends before a changed payment is shown', async t => {
  const { world, start, resume } = await stoppedClaim(t, 'unconfirmed');
  world.node.height++;
  world.node.networkFee++;
  const { value } = await resume();
  assert.equal(value.outcome.cause, 'approval_write_spent');
  assert.deepEqual([world.count('guard.retained'), world.count('page.prepare'), world.count('guard.claimPreparedWrite')], [1, 2, 1]);
  assert.deepEqual([world.effects().signatures, world.effects().broadcasts], [start.signatures, start.broadcasts]);
});

test('a stop during the network check allows a changed preview and one explicit payment', async t => {
  const { world, start, resume } = await stoppedClaim(t, 'network');
  world.node.height++;
  world.node.networkFee++;
  const paid = await resume(), after = world.effects();
  assert.deepEqual([paid.value.status, after.signatures - start.signatures, after.broadcasts - start.broadcasts], ['settled_verified', 1, 1]);
  assert.deepEqual([world.count('service.approve'), world.count('page.prepare'), world.count('guard.claimPreparedWrite')], [1, 3, 2]);
  assert.deepEqual([(await resume()).value, world.effects()], [paid.value, after]);
});

test('a stop with an issued claim and no withdrawal proof keeps the payment held on resume', async t => {
  const world = await createPayWorld(t), { id } = await world.startAnchored();
  world.events.length = 0;
  const start = world.effects(), resume = () => settle(world.buyer.resume({ purchaseId: id }));
  world.on('guard.claimPreparedWrite', async run => {
    await run();
    world.stop('kill');
    throw Object.assign(new Error('writes_stopped'), { code: 'writes_stopped' });
  });
  world.on('guard.withdrawPreparedWrite', async () => { throw Object.assign(new Error('unproven'), { code: 'approval_write_unproven' }); });
  const first = await resume();
  assert.equal(first.value.outcome.code, 'writes_stopped');
  world.stop(null);
  const next = await resume(), saved = await world.saved(id);
  assert.equal(next.value.outcome.class, 'unknown');
  assert.deepEqual([saved.slots['2:payment'].writeState, saved.entry.payment, saved.active, saved.held], ['issued', 'issued', id, ['anchor', 'payment']]);
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.count('service.cancel'), world.count('page.prepare')], [1, 0, 2]);
  assert.deepEqual([world.effects().signatures, world.effects().broadcasts], [start.signatures, start.broadcasts]);
});
