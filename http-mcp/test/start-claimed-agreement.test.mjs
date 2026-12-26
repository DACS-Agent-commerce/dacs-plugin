import test from 'node:test';
import assert from 'node:assert/strict';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

async function start(resumeKind, read) {
  const fixture = await makeStagedFixture({ resumeKind });
  const w = makeStagedWorld(fixture, { dialog: request => { request.onShown?.(); return true; } });
  const writes = [], reads = [];
  const stage5 = createStage5({
    now: () => w.time, boundedJson: async path => { writes.push(path); assert.fail('unexpected Agreement request'); },
    descriptors: { read: async () => resumeKind === 'create-recovery' ? null : { operationId: fixture.baseView.id } },
  });
  const result = await runStart({ ...w.runArgs(), stage5, api: async path => {
    reads.push(path);
    return read(fixture);
  } });
  assert.deepEqual(writes, []);
  assert.deepEqual(reads, resumeKind === 'create-recovery' ? [] : [`/portal/api/purchase/${fixture.baseView.id}/view`]);
  assert.deepEqual(w.posts.map(p => p.stage), resumeKind === 'create-recovery' ? ['start'] : ['start', 'sign']);
  assert.deepEqual(w.signed.map(s => s.purpose), resumeKind === 'accepted' ? ['agreement'] : []);
  assert.ok(Object.isFrozen(result));
  return { result, warnings: w.logs.filter(entry => entry.cls === 'warn').map(entry => entry.text) };
}

test('a claimed Agreement stays on hold and offers only a status check after Start', async () => {
  for (const [resumeKind, retirement] of [['signed', null], ['accepted', 'pending-retirement']]) {
    let saved;
    const { result, warnings } = await start(resumeKind, ({ baseView, delivery }) => {
      saved = Object.freeze({ ...baseView, evidence: {}, delivery: { ...delivery, state: 'claimed', retirement }, canDecline: true });
      return saved;
    });
    assert.equal(result.code, 'claim_already_made');
    assert.deepEqual(result.view, { ...saved, canDecline: false });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unknown.*on hold.*check/i);
  }
});

test('Start describes the unknown outcome when the final purchase view is unavailable', async () => {
  const { result, warnings } = await start('signed', () => { throw new Error('offline'); });
  assert.deepEqual(result, { kind: 'create', outcome: 'readback_only', code: 'claim_already_made', view: null });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unknown.*on hold.*check/i);
});

for (const [outcome, message] of [
  ['submitted', /submitted and is waiting for confirmation/],
  ['refused', /request was refused/],
  ['rejected', /Your wallet signed the Agreement request but did not send it\./],
  ['signed-held', /signed Agreement request is held/],
  ['pending-retirement', /Withdrawal of the Agreement request is pending/],
  ...['unknown', 'broadcast-unknown', 'readback_only'].map(value => [value, /Agreement outcome is unknown/]),
]) test(`Start describes ${outcome} while the Agreement remains on hold`, async () => {
  const fixture = await makeStagedFixture({ resumeKind: 'signed' });
  for (const view of [null, { ...fixture.baseView, status: 'agreement_pending', delivery: { state: 'claimed' } }]) {
    const w = makeStagedWorld(fixture, { dialog: request => { request.onShown?.(); return true; } });
    const result = await runStart({ ...w.runArgs(), stage5: async () => ({ kind: 'create', outcome, view }) });
    assert.equal(result.outcome, outcome);
    const warnings = w.logs.filter(entry => entry.cls === 'warn');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].text, message);
    assert.equal(warnings[0].text.includes('did not send'), outcome === 'rejected');
    assert.match(warnings[0].text, /stays on hold. Check its status again/);
    assert.deepEqual(w.signed, []);
  }
});

test('recovery without a saved claim says the purchase stays on hold', async () => {
  const { result, warnings } = await start('create-recovery', assert.fail);
  assert.equal(result.code, 'descriptor_missing');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unknown.*on hold.*check/i);
});

test('Start keeps the actions in a refreshed view of an unclaimed Agreement', async () => {
  let saved;
  const { result, warnings } = await start('signed', ({ baseView, delivery }) => {
    saved = Object.freeze({ ...baseView, evidence: {}, delivery, canDecline: true });
    return saved;
  });
  assert.strictEqual(result.view, saved);
  assert.deepEqual(warnings, []);
});

test('Start keeps the server actions for a retired claim or a later stage', async () => {
  for (const [status, retirement] of [['agreement_pending', 'retired'], ['awaiting_approval', null]]) {
    let saved;
    const { result, warnings } = await start('signed', ({ baseView, delivery }) => {
      saved = Object.freeze({ ...baseView, status, evidence: {}, delivery: { ...delivery, state: 'claimed', retirement }, canDecline: true });
      return saved;
    });
    assert.strictEqual(result.view, saved);
    assert.deepEqual(warnings, []);
  }
});

for (const [outcome, message] of [
  ['submitted', /submitted.*confirmation/i],
  ['refused', /refused.*on hold/i],
  ['signed-held', /signed.*held.*broadcast/i],
  ['pending-retirement', /withdrawal.*pending/i],
  ['retired', null],
]) test(`Start describes a ${outcome} Agreement request`, async () => {
  const recovery = !['submitted', 'refused'].includes(outcome);
  const fixture = await makeStagedFixture({ resumeKind: recovery ? 'create-recovery' : 'signed' });
  const w = makeStagedWorld(fixture, { dialog: request => { request.onShown?.(); return true; } });
  const claimed = { ...fixture.baseView, delivery: { state: 'claimed', retirement: 'pending-retirement' } };
  const expected = Object.freeze(recovery ? { kind: 'recovery', answer: outcome } : { kind: 'create', outcome, view: claimed });
  const result = await runStart({ ...w.runArgs(), stage5: async () => expected });
  assert.strictEqual(result, expected);
  const warnings = w.logs.filter(entry => entry.cls === 'warn');
  assert.equal(warnings.length, message ? 1 : 0);
  if (message) {
    assert.match(warnings[0].text, message);
    assert.doesNotMatch(warnings[0].text, /outcome is unknown/i);
  }
});
