// A clicked Start (intent/start with buyerClick: true) and a No (decline) whose client call meets a short stop
// save the pause row even when the stop is gone before the route checks again; a seller refusal does not.
import { refused, stagedWorld } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationError, SellerRefusedError } from '@kynesyslabs/dacs-client';
const { createStopGuard } = await import('../src/stop-guard.mjs');
const { createLogger } = await import('../src/util/log.mjs');

const STOP_CODES = ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout'];
const SILENT_LOGGER = createLogger({ level: 'error', sink: () => {} });

async function startWorldWithGuard(t, { endWithdrawn, endPurchase } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-short-stop-start-'));
  let guard = null;
  const guardProxy = {
    stoppedNow: (...a) => guard.stoppedNow(...a),
    rawStopped: (...a) => guard.rawStopped(...a),
    isSuspended: (...a) => guard.isSuspended(...a),
    afterAuthorization: (...a) => guard.afterAuthorization(...a),
    beginResume: (...a) => guard.beginResume(...a),
    checkEffect: (...a) => guard.checkEffect(...a),
    commitObservation: (...a) => guard.commitObservation(...a),
    noteObserved: (...a) => guard.noteObserved(...a),
    status: (...a) => guard.status(...a),
    start: (...a) => guard.start(...a),
    middleware: (opts) => (req, res, next) => guard.middleware(opts)(req, res, next),
  };
  const world = await stagedWorld(t, {
    routerOptions: { stopGuard: guardProxy, ...(endPurchase ? { endPurchase } : {}) },
    ...(endWithdrawn ? { options: { endWithdrawn } } : {}),
  });
  guard = createStopGuard({ stopped: () => false, db: world.db, dataDir, now: () => world.clock.at, logger: SILENT_LOGGER });
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const rows = () => world.db.prepare('SELECT operation_id, route, cause FROM stop_suspensions').all().map((row) => ({ ...row }));
  const clear = () => world.db.prepare('DELETE FROM stop_suspensions').run();
  return { world, rows, clear };
}

test('a clicked Start whose client call meets a short stop saves the pause row, and a seller refusal does not', async (t) => {
  const { world, rows, clear } = await startWorldWithGuard(t);
  for (const code of STOP_CODES) {
    clear();
    world.fail('agreementBeginRequest:entry', new OperationError(code, 'TEST short stop'));
    const answer = await world.start({ buyerClick: true });
    assert.deepEqual(refused(answer), [409, code], code);
    assert.deepEqual(rows(), [{ operation_id: world.id, route: 'intent/start', cause: code }], code);
  }
  clear();
  world.fail('agreementBeginRequest:entry', new SellerRefusedError('writes_stopped', 'TEST seller', 409));
  assert.deepEqual(refused(await world.start({ buyerClick: true })), [409, 'seller_refused']);
  assert.deepEqual(rows(), []);
});

// The client throws a refusal of the seller that it saved as an OperationError with the seller's code and numeric HTTP status.
const savedRefusal = (code) => new OperationError(code, 'TEST seller', { status: 409 });
const REFUSAL_PLACES = [
  ['the begin step', 'begin', ({ sessionBegin }, refusal) => ({ sessionBegin: { ...sessionBegin, refusal } })],
  ['the delegation step', 'delegation', ({ sessionDelegation }, refusal) => ({ sessionDelegation: { ...sessionDelegation, bootstrapRefusal: refusal } })],
  ['the identity step', 'presentation', ({ sessionDelegation }, refusal) => ({ sessionDelegation: { ...sessionDelegation, identityRefusal: refusal } })],
  ['the context step', 'context', (_p, refusal) => ({ contextAcceptance: { requestId: 'TEST-context' }, delegatedCommandHandoffs: { 'TEST-context': { stage: 'answered', answerClass: 'definite', refusal } } })],
];

for (const [place, stage, patch] of REFUSAL_PLACES) {
  test(`a clicked Start that meets the seller's refusal saved with ${place} saves no pause row, whatever code the seller chose`, async (t) => {
    const { world, rows } = await startWorldWithGuard(t);
    await world.openStage(stage);
    for (const code of STOP_CODES) {
      world.write({ protocol: patch(world.protocol(), { status: 409, error: code, message: 'TEST seller' }) });
      assert.equal((await world.start({ buyerClick: true })).status, 409, code);
      assert.deepEqual(rows(), [], code);
    }
  });
}

test('a clicked Start whose client call throws a saved refusal of the seller saves no pause row, also when the purchase was suspended meanwhile', async (t) => {
  const { world, rows } = await startWorldWithGuard(t);
  for (const code of STOP_CODES) {
    world.fail('agreementBeginRequest:entry', savedRefusal(code));
    assert.equal((await world.start({ buyerClick: true })).status, 409, code);
    assert.deepEqual(rows(), [], code);
  }
  world.points['agreementBeginRequest:entry'] = () => {
    world.write({ protocol: { sellerSuspension: { id: '5d1f0f5e-0000-4000-8000-000000000003', cause: 'writes_stopped', path: '/dacs/v1/sessions/begin', at: new Date(world.clock.at).toISOString() } } });
    throw savedRefusal('writes_stopped');
  };
  assert.deepEqual(refused(await world.start({ buyerClick: true })), [409, 'seller_suspended']);
  assert.deepEqual(rows(), []);
});

test('a clicked Start whose endWithdrawn meets a short stop saves the pause row', async (t) => {
  let thrown = null;
  const { world, rows, clear } = await startWorldWithGuard(t, {
    endWithdrawn: async () => { throw thrown; },
  });
  for (const code of STOP_CODES) {
    clear();
    thrown = new OperationError(code, 'TEST short stop');
    const answer = await world.start({ buyerClick: true });
    assert.deepEqual(refused(answer), [409, code], code);
    assert.deepEqual(rows(), [{ operation_id: world.id, route: 'intent/start', cause: code }], code);
  }
});

test('a clicked Start whose client call writes sellerSuspension and throws a stop code still saves the pause row, and no other code or Start does', async (t) => {
  const { world, rows, clear } = await startWorldWithGuard(t);
  const start = async (code, extra) => {
    clear();
    world.write({ protocol: { sellerSuspension: undefined } });
    world.points['agreementBeginRequest:entry'] = () => {
      world.write({ protocol: { sellerSuspension: { id: '5d1f0f5e-0000-4000-8000-000000000002', cause: 'writes_stopped', path: '/dacs/v1/sessions/begin', at: new Date(world.clock.at).toISOString() } } });
      throw new OperationError(code, 'TEST short stop');
    };
    assert.deepEqual(refused(await world.start(extra)), [409, 'seller_suspended'], code);
    return rows();
  };
  for (const code of STOP_CODES) {
    assert.deepEqual(await start(code, { buyerClick: true }), [{ operation_id: world.id, route: 'intent/start', cause: code }], code);
    assert.deepEqual(await start(code, {}), [], `${code}: a Start without a click`);
  }
  assert.deepEqual(await start('invalid_state', { buyerClick: true }), [], 'another code of the client');
});

for (const [stage, action] of [['begin', 'agreementBeginAccept'], ['begin', 'agreementIdentity'], ['delegation', 'agreementDelegation'], ['presentation', 'agreementIdentityAccept'],
  ['context', 'agreementContextAccept'], ['context', 'agreementPlan'], ['sign', 'agreementSubmit']]) {
  test(`the ${stage} step whose ${action} meets a short stop saves the pause row, and a seller refusal or another code does not`, async (t) => {
    const { world, rows, clear } = await startWorldWithGuard(t);
    await world.openStage(stage);
    // The second call of the begin step follows a saved claim, which needs no signature.
    if (action === 'agreementIdentity') world.saveThrough('claim');
    const signed = action === 'agreementIdentity' ? {} : world.signed[stage]();
    for (const code of STOP_CODES) {
      for (const error of [new SellerRefusedError(code, 'TEST seller', 409), savedRefusal(code)]) {
        world.fail(`${action}:entry`, error);
        const answer = await world.stage(stage, signed);
        assert.deepEqual([...refused(answer), answer.body.cause, rows()], [409, 'seller_refused', code, []], `${error.name} ${code}`);
      }
      world.fail(`${action}:entry`, new OperationError(code, 'TEST short stop'));
      assert.deepEqual(refused(await world.stage(stage, signed)), [409, 'writes_suspended'], code);
      assert.deepEqual(rows(), [{ operation_id: world.id, route: `intent/${stage}`, cause: code }], code);
      world.forget();
      assert.deepEqual(refused(await world.stage(stage, signed)), [409, 'writes_suspended'], `${code}: the step stays closed`);
      world.quiet();
      clear();
    }
    world.fail(`${action}:entry`, new OperationError('invalid_state', 'TEST client words'));
    assert.deepEqual([...refused(await world.stage(stage, signed)), rows()], [409, 'invalid_state', []], 'another code of the client');
  });
}

test('a step whose Start was replaced meanwhile still saves the pause of a short stop', async (t) => {
  const { world, rows } = await startWorldWithGuard(t);
  await world.openStage('context');
  world.points['agreementContextAccept:entry'] = () => {
    delete world.points['agreementContextAccept:entry'];
    world.starts.revoke(world.id);
    throw new OperationError('writes_stopped', 'TEST short stop');
  };
  assert.deepEqual(refused(await world.stage('context')), [409, 'intent_refused']);
  assert.deepEqual(rows(), [{ operation_id: world.id, route: 'intent/context', cause: 'writes_stopped' }]);
});

test('a No whose endPurchase call meets a short stop saves the pause row, and a seller refusal does not', async (t) => {
  let thrown = null;
  const { world, rows, clear } = await startWorldWithGuard(t, {
    endPurchase: async () => { throw thrown; },
  });
  for (const code of STOP_CODES) {
    clear();
    thrown = new OperationError(code, 'TEST short stop');
    const res = await world.send('decline', { token: world.token, page: 'start' });
    assert.deepEqual([res.status, res.body.error], [409, code], code);
    assert.deepEqual(rows(), [{ operation_id: world.id, route: 'decline', cause: code }], code);
  }
  clear();
  thrown = new SellerRefusedError('writes_stopped', 'TEST seller', 409);
  const refusedRes = await world.send('decline', { token: world.token, page: 'start' });
  assert.deepEqual([refusedRes.status, refusedRes.body.error], [409, 'seller_refused']);
  assert.deepEqual(rows(), []);
});
