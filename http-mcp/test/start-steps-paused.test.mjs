// The server's own steps of a Start, the context and the Agreement signature, while the seller's side of the purchase is paused: the code
// and the sentence are those of a Start, no client call follows, the Start keeps its place, and the purchase goes on after the pause.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { stagedWorld } = await import('./helpers/staged-start-world.mjs');

const SUSPENSION = { id: '5d1f0f5e-0000-4000-8000-000000000001', cause: 'writes_stopped', path: '/dacs/v1/agreements/proposals', at: '2026-01-01T00:00:00.000Z' };
// `point` is where the pause is saved while the step runs, and `calls` what the step asked the client before it met the pause.
const STEPS = {
  'the context step, paused before it': { stage: 'context', calls: [] },
  'the context step, paused while the client answers': { stage: 'context', point: 'saved:planned', calls: ['agreementContextAccept', 'agreementPlan'] },
  'the sign step, paused before it': { stage: 'sign', calls: [] },
};

for (const [name, { stage, point, calls }] of Object.entries(STEPS)) {
  test(`${name}, is refused as a Start is, and the purchase goes on after the pause`, async t => {
    const world = await stagedWorld(t), pause = () => world.write({ protocol: { sellerSuspension: SUSPENSION } });
    await world.openStage(stage);
    const record = structuredClone(world.record());
    if (point) world.points[point] = pause; else pause();
    const step = await world.stage(stage, world.signed[stage]()), asked = world.actions();
    delete world.points[point];
    assert.deepEqual([step.status, step.body.error, asked, world.protocol().signatures], [409, 'seller_suspended', calls, undefined]);
    assert.deepEqual(structuredClone(world.record()), record, 'the refused step moves no Start');
    const start = await world.start();
    assert.deepEqual([start.status, start.body], [step.status, step.body], 'a Start is refused in the same words');
    world.write({ protocol: { sellerSuspension: undefined } });
    assert.equal((await world.start()).status, 200);
    if (stage === 'context' && !point) assert.equal((await world.stage('context')).status, 200);
    assert.equal((await world.stage('sign', world.signed.sign())).status, 200);
    assert.equal(world.actions().filter(action => action === 'agreementSubmit').length, 1);
  });
}
