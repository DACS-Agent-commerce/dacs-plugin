// runStart calls gate.beginStart only after the early exits, so an earlier approved Start stays when the page shows recovery or exits early.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

async function withOpenEarlierStart(fx, overrides = {}) {
  const earlierFx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
  const w = makeStagedWorld(fx, overrides);
  let beginCalls = 0, finishCalls = 0;
  const origBegin = w.gate.beginStart, origFinish = w.gate.finish;
  // Open an earlier Start approval on the real gate before running the next Start.
  await w.gate.open(earlierFx.intent, { start: origBegin(earlierFx.input.wallet) });
  assert.equal(w.gate.active, true);
  const gate = {
    ...w.gate,
    beginStart(wallet) { beginCalls += 1; return origBegin(wallet); },
    finish(fence) { finishCalls += 1; return origFinish(fence); },
  };
  return { w, gate, counts: () => ({ beginCalls, finishCalls, active: w.gate.active }) };
}

test('early exit for a failed bootstrap leaves an earlier Start open', async () => {
  for (const freshPurchase of [true, false]) {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    fx.answers.start = {
      status: 200,
      json: {
        ...fx.answers.start.json,
        start: { ...fx.answers.start.json.start, delegation: null, wallet: { plannedNonce: null }, resume: { kind: 'failed', code: 'bootstrap_failed', freshPurchase } },
      },
    };
    const { w, gate, counts } = await withOpenEarlierStart(fx);
    await assert.rejects(runStart({ ...w.runArgs(), gate }), { name: 'IntentMismatch', field: 'bootstrap', freshPurchase });
    assert.deepEqual(counts(), { beginCalls: 0, finishCalls: 0, active: true });
  }
});

test('early exit for create-recovery leaves an earlier Start open unless the recovery dialog is shown', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'create-recovery' });
  // When stage5 cannot show the dialog and throws, beginStart was never called and the earlier approval stays.
  const refusing = await withOpenEarlierStart(fx, {
    stage5: async () => { throw Object.assign(new Error('dialog unavailable'), { field: 'dialog' }); },
  });
  await assert.rejects(runStart({ ...refusing.w.runArgs(), gate: refusing.gate }), /dialog unavailable/);
  assert.deepEqual(refusing.counts(), { beginCalls: 0, finishCalls: 0, active: true });

  // When stage5 returns without calling end(), beginStart was never called and the earlier approval stays.
  const answer = { kind: 'recovery', answer: 'readback_only', code: 'not_read', scope: null, recheck: false };
  const passive = await withOpenEarlierStart(fx, { stage5: async () => answer });
  assert.deepEqual(await runStart({ ...passive.w.runArgs(), gate: passive.gate }), answer);
  assert.deepEqual(passive.counts(), { beginCalls: 0, finishCalls: 0, active: true });

  // Without stage5, recheck runs and the earlier approval stays.
  const refreshed = { ...fx.baseView, status: 'awaiting_approval', delivery: fx.delivery };
  const fallback = await withOpenEarlierStart(fx, { recheck: async () => refreshed });
  assert.deepEqual(await runStart({ ...fallback.w.runArgs(), gate: fallback.gate, stage5: null }), refreshed);
  assert.deepEqual(fallback.counts(), { beginCalls: 0, finishCalls: 0, active: true });
});

test('early exit for resign-delegation or a purchase no longer awaiting an Agreement leaves an earlier Start open', async () => {
  // purchase status is not agreement_pending
  const settledFx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
  settledFx.answers.start = {
    status: 200,
    json: { ...settledFx.answers.start.json, status: 'awaiting_approval' },
  };
  const settled = await withOpenEarlierStart(settledFx);
  await assert.rejects(runStart({ ...settled.w.runArgs(), gate: settled.gate }), { name: 'IntentMismatch', field: 'purchase' });
  assert.deepEqual(settled.counts(), { beginCalls: 0, finishCalls: 0, active: true });

  // resign-delegation is refused before beginStart
  const resignFx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
  resignFx.answers.start = {
    status: 200,
    json: { ...resignFx.answers.start.json, start: { ...resignFx.answers.start.json.start, resume: { kind: 'resign-delegation' } } },
  };
  const resign = await withOpenEarlierStart(resignFx);
  await assert.rejects(runStart({ ...resign.w.runArgs(), gate: resign.gate }));
  assert.deepEqual(resign.counts(), { beginCalls: 0, finishCalls: 0, active: true });
});

test('a purchase that proceeds past the early exits calls beginStart and ends the earlier Start when finished', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
  const { w, gate, counts } = await withOpenEarlierStart(fx);
  const view = await runStart({ ...w.runArgs(), gate });
  assert.equal(view.status, 'awaiting_approval');
  assert.deepEqual(counts(), { beginCalls: 1, finishCalls: 1, active: false });
});
