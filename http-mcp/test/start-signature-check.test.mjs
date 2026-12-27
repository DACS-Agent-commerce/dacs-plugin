import test from 'node:test';
import assert from 'node:assert/strict';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

test('a resumed Start checks the reviewed plan and its expiry before using the Agreement lane', async () => {
  const fixture = await makeStagedFixture({ resumeKind: 'accepted' });
  const { intent, plan, draft } = fixture;
  for (const reason of ['deadline', 'recovery_held', 'writes_suspended', 'invalid_state', 'unreadable', 'lost']) {
    const w = makeStagedWorld(fixture);
    w.onCheck = () => {
      if (reason === 'deadline') { w.time = intent.expiresAt; return; }
      if (reason === 'lost') return new Error('TEST no response');
      if (reason === 'unreadable') return { json: { id: intent.purchase, ready: 1 } };
      return { status: 409, json: { error: reason, message: 'TEST' } };
    };
    const error = await runStart(w.runArgs()).then(() => assert.fail('expected a hold'), cause => cause);
    assert.deepEqual(w.checks, [{ token: 'tok_test', intent: intent.record, agreement: {
      id: intent.purchase, wallet: intent.wallet, termsHash: intent.termsHash, contentHash: intent.listing.contentHash,
      agreementHash: plan.agreementHash, draft,
    } }], reason);
    assert.equal(error.notAsked, true, reason);
    assert.deepEqual([w.signed, w.historyCalls, w.stage5Calls, w.waits, w.posts.map(item => item.stage)], [[], [], [], [], ['start']]);
    if (reason === 'deadline') assert.match(error.message, /expired/);
  }
  const retry = makeStagedWorld(fixture);
  await runStart(retry.runArgs());
  assert.deepEqual(retry.signed.map(item => item.purpose), ['agreement']);
  assert.deepEqual(retry.posts.map(item => item.stage), ['start', 'sign']);
});
