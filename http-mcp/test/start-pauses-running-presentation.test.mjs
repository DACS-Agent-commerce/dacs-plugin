// A clicked Start while a `presentation` request of the same purchase still runs: it is refused, replaces no Start and leaves the pause.
import { refused, stagedWorld } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { createStopGuard } = await import('../src/stop-guard.mjs');

const STEP_RUNNING = 'An earlier step of this purchase is still being finished. This request signed and sent nothing. Try again shortly.';

async function pausedWorld(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-running-presentation-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let guard = null;
  const stopGuard = Object.fromEntries(['stoppedNow', 'rawStopped', 'isSuspended', 'afterAuthorization', 'beginResume', 'checkEffect', 'commitObservation', 'noteObserved', 'status', 'start']
    .map((name) => [name, (...args) => guard[name](...args)]));
  const world = await stagedWorld(t, { routerOptions: { stopGuard: { ...stopGuard, middleware: (options) => (req, res, next) => guard.middleware(options)(req, res, next) } } });
  guard = createStopGuard({ stopped: () => false, db: world.db, dataDir, now: () => world.clock.at });
  const rows = () => world.db.prepare('SELECT operation_id, observed_at, cause, route FROM stop_suspensions').all().map((row) => ({ ...row }));
  return { world, rows, pause: () => guard.commitObservation({ operationId: world.id, route: 'test', cause: 'stopped' }) };
}

test('a clicked Start waits for a running presentation request before it lifts a pause, and the next click lifts it', async (t) => {
  const { world, rows, pause } = await pausedWorld(t), record = await world.openStage('presentation');
  const gate = world.hold('agreementIdentityAccept:end'), late = world.stage('presentation', world.signed.presentation());
  await gate.reached;
  pause();
  const saved = rows(), calls = world.calls.length;
  assert.equal(saved.length, 1);

  const click = await world.start({ buyerClick: true });
  assert.deepEqual([...refused(click), click.body.message], [409, 'intent_refused', STEP_RUNNING]);
  assert.deepEqual([rows(), world.record(), world.calls.length, world.nonces], [saved, record, calls, []], 'the pause and the Start stay, and nothing is asked');

  gate.release();
  assert.deepEqual(refused(await late), [409, 'writes_suspended'], 'the running request meets the pause');
  assert.deepEqual(rows(), saved);
  assert.ok(world.protocol().contextChallenge.answer, 'what the running request saved stays');

  const next = await world.start({ buyerClick: true });
  assert.deepEqual([next.status, next.body.start.resume.kind, next.body.start.resume.next], [200, 'pending', 'context']);
  assert.deepEqual(rows(), []);
  assert.deepEqual(world.sends, ['identity', 'challenge'], 'the presentation is sent once');
});

test('without a pause a new Start is refused the same way while a presentation request runs, and that request goes on', async (t) => {
  const { world, rows } = await pausedWorld(t), record = await world.openStage('presentation');
  const gate = world.hold('agreementIdentityAccept:end'), late = world.stage('presentation', world.signed.presentation());
  await gate.reached;
  for (const extra of [{}, { buyerClick: true }]) {
    const answer = await world.start(extra);
    assert.deepEqual([...refused(answer), answer.body.message], [409, 'intent_refused', STEP_RUNNING]);
  }
  gate.release();
  assert.equal((await late).status, 200);
  assert.deepEqual([world.record().id, world.record().stage, rows()], [record.id, 'context', []]);
});
