// A process that stops at any save between the claim of an order record and the free wallet: the next start needs the proof saved with the close, or
// one in the wallet's history that the wallet withheld the request.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, assertBuysNext, assertClientClaim, fileRecords, newHome, orderRecords, REAL, released, standing, stillHeld, unlockKilled } from '../helpers/unsent-anchor.mjs';

const CLAIM = 'guard.claimPreparedWrite', SENDING = { name: 'guard.startSending', phase: 'confirmTx' }, SAVE = 'saves.updateApprovals';
const PLAN = { name: 'plans.put', stage: 'denied-unsigned' };
/** Buy in a process that is killed at `killAt`, take its lock file away and open the wallet again. */
async function restart(t, killAt, fault) {
  const home = newHome(t), { signal, log } = await startChild(t, { home, ...REAL, fault, killAt }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(home);
  const world = await createStartWorld(t, { home, startAt: START + HOUR / 60, ...REAL });
  return { home, world, id: world.newest().id };
}
/** Nothing but reads, and never a request for the order record of the stopped process. */
const assertSentNothing = world => assert.deepEqual([sentOf(world.effects()), world.node.included.length], [NOTHING, 0]);

// Before the close is saved, a restart does not inherit the original process's knowledge that the wallet stopped before sending.
async function proveWithheld(world, id) {
  assertClientClaim(world, id);
  await fileRecords(world, id, ['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld']);
}

/** Each stop, what the step meets, and whether a next purchase runs too: once per kind of plan that the client can have left behind. */
const CUTS = {
  'after the claim': [{ name: 'bridgeWallet.request', when: 'before' }, undefined, true],
  'before the closing mark': [{ name: SAVE, call: 1, when: 'before' }, 'connection'],
  'after the closing mark': [{ name: SAVE, call: 1, when: 'after' }, 'connection'],
  'after the purchase ended': [{ name: 'service.cancel', when: 'after' }, 'connection'],
  'before the client gives up its plan': [{ ...PLAN, when: 'before' }, 'connection'],
  'after the client gave up its plan': [{ ...PLAN, when: 'after' }, 'connection'],
  'before the wallet is free': [{ name: SAVE, call: 2, when: 'before' }, 'connection', true],
  'after the wallet is free': [{ name: SAVE, call: 2, when: 'after' }, 'connection', true],
};
test('after a stop at any save, only a saved proof lets a restart finish the release once', async t => {
  for (const [name, [killAt, fault, buysNext]] of Object.entries(CUTS)) await t.test(name, async t => {
    const { home, world: first, id } = await restart(t, killAt, fault);
    assertSentNothing(first);
    const closed = killAt.name === SAVE && killAt.call === 2 && killAt.when === 'after';
    assert.equal(first.reconciliation.heldStep(id), closed ? null : 'anchor-readback-unavailable');
    const retiring = killAt.name === PLAN.name && killAt.when === 'before';
    // The close saved the proof of the process that refused the key, so nothing has to be filed. A key row already closed
    // before plan retirement cannot be reconciled with a later signature, so a new process may not assume the wallet is free.
    if (!closed) await proveWithheld(first, id);
    await first.close();
    const world = await createStartWorld(t, { home, startAt: START + HOUR / 60, ...REAL });
    assertSentNothing(world);
    const expected = retiring ? { ...released(), isClosed: false, heldStep: 'anchor-readback-unavailable' } : released();
    assert.deepEqual(await standing(world, id), expected);
    // One more read of everything changes no byte.
    const before = readFileSync(world.journalFile, 'utf8');
    await world.journal.withLock(owner => world.reconciliation.run(owner));
    assert.equal(readFileSync(world.journalFile, 'utf8'), before);
    assert.deepEqual(await standing(world, id), expected);
    if (retiring) await assertBlocksNext(world, id);
    if (buysNext) await assertBuysNext(world, id);
    await world.close();
  });
});

test('a stop that comes while a start is running leaves a claimed or an unsent order record as it is, and the next start releases it with proof of withholding', async t => {
  for (const [name, killAt, writeState] of [['claimed', { name: 'bridgeWallet.request', when: 'before' }, 'claimed'], ['unsent', { name: SAVE, call: 1, when: 'after' }, 'unsent']]) await t.test(name, async t => {
    const home = newHome(t), { signal, log } = await startChild(t, { home, ...REAL, fault: writeState === 'unsent' ? 'connection' : undefined, killAt }).ended, startAt = START + HOUR / 60;
    assert.equal(signal, 'SIGKILL', log);
    await unlockKilled(home);
    const world = await createStartWorld(t, { home, startAt, ...REAL, skipReconcileRun: true }), { id } = world.newest(), before = [readFileSync(world.journalFile, 'utf8'), world.history(id)];
    // The start asked before this point, and nobody had stopped it then.
    world.on('lane.reconcileAtOpen', run => { world.stop('kill'); return run(); });
    await world.journal.withLock(owner => world.reconciliation.run(owner));
    assert.deepEqual([[readFileSync(world.journalFile, 'utf8'), world.history(id)], ['saves.updateApprovals', 'service.cancel', 'service.retireUnsentAgreementPlan'].map(world.count)], [before, [0, 0, 0]]);
    assert.deepEqual(await standing(world, id), stillHeld({ writeState, heldStep: 'anchor-readback-unavailable' }));
    await proveWithheld(world, id);
    await world.close();
    const next = await createStartWorld(t, { home, startAt, ...REAL });
    assert.deepEqual([await standing(next, id), sentOf(next.effects())], [released(), NOTHING]);
    await next.close();
  });
});

test('a process that stops before the claim leaves an unclaimed order record, which the start neither ends nor holds', async t => {
  const { world, id } = await restart(t, { name: CLAIM, when: 'before' });
  assertSentNothing(world);
  assert.deepEqual(await standing(world, id), stillHeld({ writeState: 'approved' }));
});

test('a process that stops after the signature, when its first request may have started, keeps the wallet held', async t => {
  const { world, id } = await restart(t, { ...SENDING, when: 'before' });
  assertSentNothing(world);
  assert.deepEqual((await orderRecords(world)).map(({ state }) => state), ['signed', 'confirm-started']);
  assert.deepEqual(await standing(world, id), stillHeld({ writeState: 'claimed', heldStep: 'anchor-readback-unavailable' }));
  await assertBlocksNext(world, id);
});

test('a process that stops after its first request was saved as started keeps the wallet held', async t => {
  const { world, id } = await restart(t, { ...SENDING, when: 'after' });
  assertSentNothing(world);
  assert.deepEqual(await standing(world, id), stillHeld({ heldStep: 'anchor-readback-unavailable' }));
  await assertBlocksNext(world, id);
});
