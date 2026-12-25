// A signed seller 408 or 5xx answer whose saved state allows a new Start to go on answers 202
// context_attempt_pending ("not finished") on context and presentation rather than a refusal.
import { refused, stagedWorld } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError, SellerUnavailableError } from '@kynesyslabs/dacs-client';

const pendingEntry = (status, code) => ({
  contextAcceptance: { requestId: 'TEST-context' },
  delegatedCommandHandoffs: { 'TEST-context': { stage: 'answered', answerClass: 'unknown', refusal: { status, error: code, message: 'TEST pending' } } },
});

test('a signed seller 503 on context whose saved state allows a new Start answers 202 not finished', async (t) => {
  const world = await stagedWorld(t);
  await world.openStage('context');
  world.points['agreementContextAccept:entry'] = () => {
    world.write({ protocol: pendingEntry(503, 'seller_effect_pending') });
    throw new SellerUnavailableError('TEST seller 503', 'status-5xx', { answerClass: 'unknown', code: 'seller_effect_pending' });
  };
  const answer = await world.stage('context');
  assert.deepEqual(refused(answer), [202, 'context_attempt_pending']);
  assert.match(answer.body.message, /has not finished/);
});

test('a signed seller 408 on context whose saved state allows a new Start answers 202 not finished', async (t) => {
  const world = await stagedWorld(t);
  await world.openStage('context');
  world.points['agreementContextAccept:entry'] = () => {
    world.write({ protocol: pendingEntry(408, 'peer_expired') });
    throw new SellerUnavailableError('TEST seller 408', 'status-4xx', { answerClass: 'unknown', code: 'peer_expired' });
  };
  const answer = await world.stage('context');
  assert.deepEqual(refused(answer), [202, 'context_attempt_pending']);
  assert.match(answer.body.message, /has not finished/);
});

test('a context answer that the client saved as unknown and throws with the seller\'s code answers 202 not finished', async (t) => {
  for (const [status, code] of [[503, 'seller_effect_pending'], [408, 'peer_expired'], [503, 'plan_in_progress']]) {
    const world = await stagedWorld(t);
    await world.openStage('context');
    world.points['agreementContextAccept:entry'] = () => {
      world.write({ protocol: pendingEntry(status, code) });
      throw new OperationError(code, 'TEST pending', { status });
    };
    assert.deepEqual(refused(await world.stage('context')), [202, 'context_attempt_pending'], code);
  }
});

test('a signed seller 503 on presentation whose saved state allows a new Start answers 202 not finished', async (t) => {
  const world = await stagedWorld(t);
  await world.openStage('presentation');
  world.points['agreementIdentityAccept:entry'] = () => {
    throw new SellerUnavailableError('TEST seller 503', 'status-5xx', { answerClass: 'unknown', code: 'seller_unavailable' });
  };
  const answer = await world.stage('presentation', world.signed.presentation());
  assert.deepEqual(refused(answer), [202, 'context_attempt_pending']);
  assert.match(answer.body.message, /has not finished/);
});

test('a signed seller 503 on context whose saved state is a definite refusal stays unavailable rather than 202', async (t) => {
  const world = await stagedWorld(t);
  await world.openStage('context');
  world.points['agreementContextAccept:entry'] = () => {
    world.write({
      protocol: {
        contextAcceptance: { requestId: 'TEST-context' },
        delegatedCommandHandoffs: { 'TEST-context': { stage: 'answered', answerClass: 'definite', refusal: { status: 409, error: 'context_refused', message: 'TEST refused' } } },
      },
    });
    throw new SellerUnavailableError('TEST seller 503', 'status-5xx', { answerClass: 'unknown', code: 'seller_unavailable' });
  };
  const answer = await world.stage('context');
  assert.deepEqual(refused(answer), [503, 'seller_unavailable']);
});
