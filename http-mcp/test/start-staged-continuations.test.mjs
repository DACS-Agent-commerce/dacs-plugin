import test from 'node:test';
import assert from 'node:assert/strict';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

test('a replaced Start stops before using a delegation, presentation or submission answer', async () => {
  for (const [resumeKind, cut, poll] of [
    ['draft', 'delegation'], ['reuse-delegation', 'delegation'],
    ['reuse-delegation', 'presentation'], ['pending-presentation', 'presentation'],
    ['pending-presentation', 'presentation', true], ['signed', 'sign'],
  ]) {
    const fx = await makeStagedFixture({ resumeKind });
    let requests = 0, atCut, notes = 0;
    const signedStep = resumeKind === 'draft' || (resumeKind === 'reuse-delegation' && cut === 'presentation');
    const w = makeStagedWorld(fx, { onStage(stage) {
      if (stage !== cut) return fx.answers[stage];
      if (poll && ++requests === 1) return { status: 202, json: { error: 'context_attempt_pending', message: 'Waiting' } };
      atCut = [w.posts.length, w.signed.length, notes];
      if (!signedStep) w.gate.finish();
      const reply = structuredClone(fx.answers[stage]);
      if (stage === 'presentation') reply.json.challengeScope.generatedAt += 1;
      return reply;
    } });
    const gate = { ...w.gate, noteChallengeGeneratedAt(value) {
      notes += 1;
      w.gate.noteChallengeGeneratedAt(value);
    } };
    if (signedStep) {
      const method = cut === 'delegation' ? 'signDelegation' : 'signIdentity';
      gate[method] = async (...args) => {
        const answer = await w.gate[method](...args);
        w.gate.finish();
        return answer;
      };
    }
    const label = [resumeKind, cut, poll].join(' ');
    await assert.rejects(runStart({ ...w.runArgs(), gate }), { field: 'superseded' }, label);
    assert.deepEqual([w.posts.length, w.signed.length, notes], atCut, label);
    assert.equal(w.stage5Calls.length, 0, label);
  }
});

test('the unsigned challenge expiry report belongs to the current Start through its answer', async () => {
  for (const cut of ['before', 'after', 'live']) {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, { onStage(stage) {
      if (stage === 'delegation') w.time = fx.challenge.expiresAt + 1;
      if (stage === 'presentation') {
        if (cut === 'after') w.gate.finish();
        return { status: 409, json: { error: 'context_challenge_expired', message: 'Expired' } };
      }
      return fx.answers[stage];
    } });
    const gate = { ...w.gate, async checkChallenge(...args) {
      try { await w.gate.checkChallenge(...args); }
      finally { if (cut === 'before') w.gate.finish(); }
    } };
    const error = await runStart({ ...w.runArgs(), gate }).catch((e) => e);
    assert.deepEqual(w.posts.map(({ stage }) => stage), cut === 'before'
      ? ['start', 'delegation'] : ['start', 'delegation', 'presentation'], cut);
    assert.equal(error.field, cut === 'live' ? 'expiry' : 'superseded', cut);
    assert.deepEqual(Object.keys(w.posts.at(-1).body).sort(), ['intent', 'token']);
    assert.deepEqual([w.signed.length, w.stage5Calls.length], [0, 0]);
  }
});
