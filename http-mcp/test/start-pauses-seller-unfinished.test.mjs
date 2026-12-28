// A signed seller 408 or 5xx answer whose saved state allows a new Start to go on answers 202
// context_attempt_pending ("not finished") on context and, once the signed presentation is saved, on presentation.
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { refused, stagedWorld } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError, SellerUnavailableError } from '@kynesyslabs/dacs-client';

const pendingEntry = (status, code) => ({
  contextAcceptance: { requestId: 'TEST-context' },
  delegatedCommandHandoffs: { 'TEST-context': { route: DACS_SELLER_HTTP_PATHS.context, stage: 'answered', answerClass: 'unknown', refusal: { status, error: code, message: 'TEST pending' } } },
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

test('an error of the client\'s own on context keeps its code while the saved context answer is unknown', async (t) => {
  for (const [details, expected] of [[undefined, [409, 'invalid_state']], [{ status: 503 }, [202, 'context_attempt_pending']]]) {
    const world = await stagedWorld(t);
    await world.openStage('context');
    world.points['agreementContextAccept:entry'] = () => {
      world.write({ protocol: pendingEntry(503, 'seller_effect_pending') });
      throw new OperationError('invalid_state', 'TEST', details);
    };
    assert.deepEqual(refused(await world.stage('context')), expected);
  }
});

for (const [causeCode, code] of [['status-5xx', 'seller_unavailable'], ['status-4xx', 'peer_expired']]) {
  const unknown = () => new SellerUnavailableError(`TEST seller ${causeCode}`, causeCode, { answerClass: 'unknown', code });

  test(`a signed unknown seller ${causeCode} on presentation answers 202 not finished once the signed presentation is saved, and the next request needs no signature`, async (t) => {
    const world = await stagedWorld(t);
    await world.openStage('presentation');
    // The client saves the signed presentation before it sends it.
    world.points['saved:bundle'] = () => { throw unknown(); };
    const answer = await world.stage('presentation', world.signed.presentation());
    assert.deepEqual(refused(answer), [202, 'context_attempt_pending']);
    assert.match(answer.body.message, /has not finished/);
    assert.ok(world.protocol().buyerBundle);

    delete world.points['saved:bundle'];
    assert.equal((await world.stage('presentation')).status, 200, 'the page asks again without a signature');
    assert.deepEqual(world.sends, ['identity', 'challenge'], 'the saved presentation is sent once');
  });

  test(`a signed unknown seller ${causeCode} on presentation without a saved presentation answers seller_unavailable, which ends the page's polls`, async (t) => {
    const world = await stagedWorld(t);
    await world.openStage('presentation');
    world.fail('agreementIdentityAccept:entry', unknown());
    const answer = await world.stage('presentation', world.signed.presentation());
    assert.deepEqual([...refused(answer), answer.body.cause], [503, 'seller_unavailable', causeCode]);
    assert.equal(world.protocol().buyerBundle, undefined);
  });
}

test('a seller failure that is no signed unknown answer stays unavailable on context and presentation', async (t) => {
  for (const [stage, action, saved] of [['context', 'agreementContextAccept', 'answer'], ['presentation', 'agreementIdentityAccept', 'bundle']]) {
    for (const [causeCode, answerClass] of [['status-5xx', 'definite'], ['status-4xx', 'definite'], ['status-5xx', 'suspended'], ['status-5xx', null], ['network', 'unknown'], ['response-auth', 'unknown'], ['timeout', 'unknown']]) {
      const world = await stagedWorld(t);
      await world.openStage(stage);
      world.saveThrough(saved);
      world.fail(`${action}:entry`, new SellerUnavailableError('TEST seller', causeCode, { answerClass, code: 'seller_unavailable' }));
      const answer = await world.stage(stage);
      assert.deepEqual([...refused(answer), answer.body.cause], [503, 'seller_unavailable', causeCode], `${stage} ${causeCode} ${answerClass}`);
    }
  }
});

test('a signed unknown seller answer on begin, delegation and sign stays unavailable', async (t) => {
  for (const [stage, action] of [['begin', 'agreementBeginAccept'], ['delegation', 'agreementDelegation'], ['sign', 'agreementSubmit']]) {
    for (const causeCode of ['status-5xx', 'status-4xx']) {
      const world = await stagedWorld(t);
      await world.openStage(stage);
      world.fail(`${action}:entry`, new SellerUnavailableError('TEST seller', causeCode, { answerClass: 'unknown', code: 'seller_unavailable' }));
      const answer = await world.stage(stage, world.signed[stage]());
      assert.deepEqual([...refused(answer), answer.body.cause], [503, 'seller_unavailable', causeCode], `${stage} ${causeCode}`);
    }
  }
});

test('a signed seller 503 on context whose saved state is a definite refusal stays unavailable rather than 202', async (t) => {
  const world = await stagedWorld(t);
  await world.openStage('context');
  world.points['agreementContextAccept:entry'] = () => {
    world.write({
      protocol: {
        contextAcceptance: { requestId: 'TEST-context' },
        delegatedCommandHandoffs: { 'TEST-context': { route: DACS_SELLER_HTTP_PATHS.context, stage: 'answered', answerClass: 'definite', refusal: { status: 409, error: 'context_refused', message: 'TEST refused' } } },
      },
    });
    throw new SellerUnavailableError('TEST seller 503', 'status-5xx', { answerClass: 'unknown', code: 'seller_unavailable' });
  };
  const answer = await world.stage('context');
  assert.deepEqual(refused(answer), [503, 'seller_unavailable']);
});
