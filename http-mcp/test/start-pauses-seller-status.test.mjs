// A seller refusal always answers HTTP 409 regardless of the seller's error code.
import { refused, stagedWorld } from './helpers/staged-start-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SellerRefusedError } from '@kynesyslabs/dacs-client';

const CODES = ['not_found', 'not_configured', 'invalid_report'];

test('a saved seller refusal code thrown by startPlan always answers HTTP 409 on Start and context routes', async (t) => {
  for (const code of CODES) {
    const world = await stagedWorld(t);
    await world.openStage('context');
    world.write({
      protocol: {
        contextAcceptance: { requestId: 'TEST-context' },
        delegatedCommandHandoffs: {
          'TEST-context': {
            stage: 'answered',
            answerClass: 'definite',
            refusal: { status: 409, error: code, message: 'TEST seller refusal' },
          },
        },
      },
    });
    assert.deepEqual(refused(await world.stage('context')), [409, code], `context ${code}`);
    assert.deepEqual(refused(await world.start()), [409, code], `start ${code}`);
  }
});

test('a SellerRefusedError with a reserved plugin code always answers HTTP 409', async (t) => {
  for (const code of CODES) {
    const world = await stagedWorld(t);
    await world.openStage('context');
    world.fail('agreementContextAccept:entry', new SellerRefusedError(code, 'TEST seller refusal', 404));
    assert.deepEqual(refused(await world.stage('context')), [409, 'seller_refused'], code);
  }
});
