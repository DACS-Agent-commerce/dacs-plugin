import test from 'node:test';
import assert from 'node:assert/strict';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

async function refusedStart(resumeKind, change) {
  const fx = await makeStagedFixture({ resumeKind });
  change(fx.answers.start.json);
  const w = makeStagedWorld(fx);
  await assert.rejects(runStart(w.runArgs()), { code: 'bounded_shape' });
  assert.deepEqual(w.posts.map(({ stage }) => stage), ['start']);
  assert.deepEqual([w.dialogs.length, w.signed.length, w.stage5Calls.length], [0, 0, 0]);
}

test('the planned wallet nonce is present and positive before the proof decision', async () => {
  for (const wallet of [{}, { plannedNonce: 0 }, { plannedNonce: 1.5 }]) {
    await refusedStart('begin', ({ start }) => { start.wallet = wallet; });
  }
});

test('only claimed deliveries enter recovery and only issued or absent deliveries resume submission', async () => {
  for (const [kind, state] of [['create-recovery', 'issued'], ['signed', 'claimed']]) {
    await refusedStart(kind, ({ start }) => { start.resume.delivery.state = state; });
    await refusedStart(kind, ({ start }) => { start.resume.delivery.extra = true; });
  }
  await refusedStart('signed', ({ start }) => {
    Object.assign(start.resume.delivery, { requestHash: 'ab'.repeat(32), feeCeilingOs: '1', retirement: null });
  });
  const fx = await makeStagedFixture({ resumeKind: 'signed' });
  fx.answers.start.json.start.resume.delivery = null;
  const w = makeStagedWorld(fx);
  await runStart(w.runArgs());
  assert.deepEqual(w.posts.map(({ stage }) => stage), ['start', 'sign']);
  assert.deepEqual(Object.keys(w.posts[1].body).sort(), ['intent', 'token']);
  assert.equal(w.signed.length, 0);
});

test('the Start and submission answers keep the purchase page fields separate', async () => {
  for (const key of ['canDecline', 'linkExpiresAt']) {
    await refusedStart('begin', (view) => { view[key] = null; });
    const fx = await makeStagedFixture({ resumeKind: 'signed' });
    fx.answers.sign.json[key] = null;
    const w = makeStagedWorld(fx);
    await assert.rejects(runStart(w.runArgs()), { code: 'bounded_shape' });
    assert.deepEqual([w.signed.length, w.stage5Calls.length], [0, 0]);
  }
});

test('the reader counts the complete Start and context answers in UTF-8 bytes', async () => {
  for (const stage of ['start', 'context']) {
    for (const size of [65536, 65537]) {
      const fx = await makeStagedFixture({ resumeKind: 'begin' });
      const json = JSON.stringify(fx.answers[stage].json);
      assert.ok(Buffer.byteLength(json) < 65536);
      const raw = json.padEnd(json.length + size - Buffer.byteLength(json));
      assert.equal(Buffer.byteLength(raw), size);
      const w = makeStagedWorld(fx, { onStage: (name) => name === stage ? { raw } : fx.answers[name] });
      if (size === 65536) {
        await runStart(w.runArgs());
        assert.equal(w.stage5Calls.length, 1);
      } else {
        await assert.rejects(runStart(w.runArgs()), { code: 'bounded_too_large' });
        assert.equal(w.posts.at(-1).stage, stage);
        assert.equal(w.stage5Calls.length, 0);
      }
    }
  }
});
