// A seller refusal always answers HTTP 409 with this server's fixed sentence. The seller's code stands beside it as `cause`
// when it is a plain code, and the seller's message is not repeated, whether the refusal was just answered or is saved.
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { refused, stagedWorld } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { OperationError, SellerRefusedError } from '@kynesyslabs/dacs-client';
import { startPlan } from '../src/portal/start-disposition.mjs';

// Codes that this server also uses itself, with other statuses or meanings.
const CODES = ['not_found', 'not_configured', 'invalid_report', 'bootstrap_disposition_invalid', 'session_gone_reapprove', 'plan_in_progress', 'agreement_context_held', 'No plain code'];
const plain = (code) => (/^[a-z0-9_]+$/.test(code) ? code : undefined);
const REFUSED = 'the seller refused this request', NOT_ACCEPTED = 'the seller did not accept this request';
const told = ({ status, body }) => [status, body.error, body.message, body.cause];

const PLACES = [
  ['begin', ({ sessionBegin }, refusal) => ({ sessionBegin: { ...sessionBegin, refusal } })],
  ['delegation', ({ sessionDelegation }, refusal) => ({ sessionDelegation: { ...sessionDelegation, bootstrapRefusal: refusal } })],
  ['presentation', ({ sessionDelegation }, refusal) => ({ sessionDelegation: { ...sessionDelegation, identityRefusal: refusal } })],
  ['context', (_p, refusal) => ({ contextAcceptance: { requestId: 'TEST-context' }, delegatedCommandHandoffs: { 'TEST-context': { route: DACS_SELLER_HTTP_PATHS.context, stage: 'answered', answerClass: 'definite', refusal } } })],
];
const ACTIONS = { begin: 'agreementBeginAccept', delegation: 'agreementDelegation', presentation: 'agreementIdentityAccept', context: 'agreementContextAccept' };

for (const [stage, patch] of PLACES) {
  test(`a seller refusal saved with the ${stage} step is told with the fixed sentence on that step and on a new Start`, async (t) => {
    for (const code of CODES) {
      const world = await stagedWorld(t);
      await world.openStage(stage);
      world.write({ protocol: patch(world.protocol(), { status: 409, error: code, message: 'TEST seller words' }) });
      assert.throws(() => startPlan(world.protocol()), { name: 'SellerRefusedError', code, message: REFUSED, status: 409 });
      world.forget();
      assert.deepEqual(told(await world.stage(stage)),[409, 'seller_refused', REFUSED, plain(code)], `${stage} ${code}`);
      assert.deepEqual(told(await world.start()), [409, 'seller_refused', REFUSED, plain(code)], `start ${code}`);
      assert.deepEqual([world.actions(), world.sends], [[], []], `${code}: no client step and no seller message`);
    }
  });

  test(`a seller refusal that the client saved and throws from the ${stage} step is told with a fixed sentence`, async (t) => {
    for (const code of CODES) {
      const world = await stagedWorld(t);
      await world.openStage(stage);
      world.fail(`${ACTIONS[stage]}:entry`, new OperationError(code, 'TEST seller words', { status: 403 }));
      const answer = await world.stage(stage, world.signed[stage]());
      assert.deepEqual(told(answer), [409, 'seller_refused', NOT_ACCEPTED, plain(code)], code);
      assert.doesNotMatch(answer.text, /TEST seller words/);
    }
  });
}

test('a SellerRefusedError with a reserved plugin code always answers HTTP 409', async (t) => {
  for (const code of CODES) {
    const world = await stagedWorld(t);
    await world.openStage('context');
    world.fail('agreementContextAccept:entry', new SellerRefusedError(code, 'TEST seller refusal', 404));
    assert.deepEqual(refused(await world.stage('context')), [409, 'seller_refused'], code);
  }
});

test('an error of the client itself whose details name a purchase status keeps its own code and message', async (t) => {
  const world = await stagedWorld(t);
  await world.openStage('context');
  world.fail('agreementContextAccept:entry', new OperationError('invalid_state', 'TEST client words', { status: 'cancelled' }));
  assert.deepEqual(told(await world.stage('context')), [409, 'invalid_state', 'TEST client words', undefined]);
});
