// A stop that appears after a call has passed its first look and before it has the wallet lock, or right before a Start is ended. Nothing is
// closed, freed or saved then, the answer has the code of the stop, and the next call after the stop ends the purchase.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { assertSaysKept, BOTH, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { begun, lostAnswer, repeated, saveStatus } from '../helpers/start-repeat.mjs';
import { createStartWorld, HOUR, settle, START } from '../helpers/start-world.mjs';

const STOPPED = { class: 'held', code: 'writes_stopped', reason: 'kill', retry: 'none', transportInvoked: null };
const ENDS = ['service.cancel', 'service.retireUnsentAgreementPlan', 'guard.closeBinding', 'lane.releaseUnsentStart', 'reconciliation.run'], endsOf = world => ENDS.map(world.count);
const FORMS = { 'the same order again': world => world.buy(), 'a call with the ID': (world, id) => settle(world.buyer.resume({ purchaseId: id })) };
/** Everything that is saved about a purchase, and what this process did outside its files. */
const standing = async (world, id) => ({ saved: await world.saved(id), operation: world.readers.operation(id), history: world.readers.history(id), journal: readFileSync(world.journalFile, 'utf8'), effects: world.effects() });
/** Runs `ask` with a stop that appears when the call takes the lock for the `turn`-th time. */
async function askWithStop(world, ask, turn) {
  let locks = 0;
  world.on('journal.withLock', run => { if (++locks === turn) world.stop('kill'); return run(); });
  const answer = await ask();
  world.on('journal.withLock', null);
  world.stop(null);
  assert.ok(locks >= turn, `${locks} of ${turn} locks`);
  return answer;
}
async function assertHeldBack(world, id, ask, turn, status, outcome = STOPPED) {
  const before = await standing(world, id), ends = endsOf(world), { code, message, value } = await askWithStop(world, () => ask(world, id), turn);
  assert.deepEqual([code, value?.purchaseId, value?.outcome, value?.next, value?.status], [null, id, outcome, 'none', status], message);
  assertSaysKept(value);
  assert.deepEqual([endsOf(world), await standing(world, id)], [ends, before]);
}

test('a Start that sent nothing is not ended when a stop appears right before its end', async t => {
  const run = await runStart(t, { onAnchor: () => 'deny', before(world) {
    world.on('guard.beginStep', begin => { const step = begin(); return { ...step, end() { step.end(); world.stop('kill'); } }; });
  } }), { world, view, id, saved } = run;
  assert.deepEqual([run.answer.code, view?.outcome, view?.status, view?.next, view?.diagnostics], [null, STOPPED, 'agreement_pending', 'none', { ended: false, plan: 'none', reservation: 'writes_stopped' }], run.answer.message);
  assertSaysKept(view);
  assert.deepEqual([saved.held, saved.approval1.closed, endsOf(world), sentOf(run.effects)], [BOTH, false, [0, 0, 0, 0, 0], NOTHING]);
  world.stop(null);
  world.on('guard.beginStep', null);
  world.advance(HOUR);
  const { value } = await world.buy(), after = await world.saved(id);
  assert.deepEqual([value?.purchaseId, value?.status, after.held, after.approval1.closed, world.count('lane.releaseUnsentStart')], [id, 'expired', [], true, 1]);
});

test('an unfinished Start whose time is over is not ended while a stop is set, in both forms of the call, and the call after the stop ends it once', async t => {
  for (const [name, ask] of Object.entries(FORMS)) await t.test(name, async t => {
    const { world, id } = await begun(t, { before: lostAnswer });
    world.advance(HOUR);
    // A call with the ID looks at the purchase under a first lock and ends it under a second one. No answer of the seller is saved, so the stop is a refusal.
    for (const turn of ask === FORMS['a call with the ID'] ? [1, 2] : [1]) await assertHeldBack(world, id, ask, turn, 'agreement_pending', { ...STOPPED, class: 'refused' });
    const { value } = await ask(world, id), saved = await world.saved(id);
    assert.deepEqual([value?.status, saved.held, saved.approval1.closed, world.count('lane.releaseUnsentStart')], ['expired', [], true, 1]);
  });
});

test('an ended Start keeps its amounts while a stop is set, and the call after the stop frees them once', async t => {
  for (const [name, ask] of Object.entries(FORMS)) await t.test(name, async t => {
    const { world, id } = await begun(t, { before: lostAnswer, change: (made, { id: made1 }) => saveStatus(made, made1, 'expired') });
    world.advance(HOUR);
    await assertHeldBack(world, id, ask, 1, 'expired');
    await ask(world, id);
    assert.deepEqual([(await world.saved(id)).held, world.count('lane.releaseUnsentStart')], [[], 1]);
  });
});

test('a recorded order whose time is over is not cancelled while a stop is set, and the same order after the stop ends it', async t => {
  const run = await begun(t), { world, id } = run;
  world.advance(HOUR);
  await assertHeldBack(world, id, FORMS['the same order again'], 1, 'awaiting_approval');
  const { view, saved } = await repeated(run);
  assert.deepEqual([view.status, saved.held, world.count('service.cancel')], ['order_recorded_never_paid', BOTH, 1]);
});

test('a release that was cut off is not finished while a stop is set, and the answer has the code of the stop', async t => {
  for (const [name, ask] of Object.entries(FORMS)) await t.test(name, async t => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'stop-while-waiting-')));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const { signal, log } = await startChild(t, { home, answer: { start: 'approve', anchor: 'deny' }, killAt: { name: 'ledger.settle', call: 1, when: 'before' } }).ended;
    assert.equal(signal, 'SIGKILL', log);
    rmSync(join(home, readdirSync(home, { recursive: true }).find(file => file.endsWith('.purchase-lock'))));
    const world = await createStartWorld(t, { home, startAt: START + HOUR, realReconciliation: true, realHistoryPort: true }), { id } = world.newest();
    assert.equal(world.reconciliation.heldStep(id), 'unmatched-reservation');
    await assertHeldBack(world, id, ask, 1, 'cancelled');
    await ask(world, id);
    assert.deepEqual([(await world.saved(id)).held, world.reconciliation.heldStep(id)], [[], null]);
  });
});
