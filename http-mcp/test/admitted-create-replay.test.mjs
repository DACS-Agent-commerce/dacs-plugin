// The enabled app with its real durable wallet journal and its mounted Agreement CREATE routes, driven through the admitted-session world.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';

const { admittedSessionWorld, measureBodies, postBrowserStage } = await import('./helpers/admitted-session.mjs');
const { claimEvidence, finishedRecord, largeAgreement } = await import('./helpers/create-evidence-world.mjs');
const { AGREEMENT_CREATE_FINISH_HEADROOM_BYTES: headroom, AGREEMENT_CREATE_JOURNAL_MAX_BYTES: maximum } = await import('../public/portal/agreement-create-limits.mjs');

/** A purchase in `world` whose wallet has fetched a CREATE request of the largest supported size, with the wallet's own record of it. */
async function claimedLargest(world) {
  const { switchOn, clientJournal: journal } = world.h.app.services, { request, record, address } = await largeAgreement(false);
  const claimed = await claimEvidence({ h: world.h, clock: { now: Date.now }, ports: switchOn.createSwitchOnEvidencePorts({ journal }) }, { request, record, address });
  return { claimed, record, seed: { operationId: claimed.id, handoffToken: claimed.token, delivery: { journalCapability: claimed.capability } } };
}

test('both browser stages of the largest wallet record are stored once through the mounted journal route, and only with the capability of the claim', async (t) => {
  const world = await admittedSessionWorld(t), { claimed, record, seed } = await claimedLargest(world), { lane } = record, accepted = { ...record, stage: 'broadcast-accepted' };
  // The wallet journal keeps an accepted record as waiting for its readback.
  const waiting = { ...record, stage: 'sr2-readback-pending' };
  const foreign = { ...seed, delivery: { journalCapability: 'x'.repeat(43) } };
  assert.deepEqual(await postBrowserStage(world, foreign, { lane, record }), { status: 404, body: { error: 'not_found', message: 'not_found' } });
  assert.deepEqual([claimed.events(), await claimed.current()], [[], undefined], 'a refused stage is not stored');
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record }), { status: 200, body: { record, stored: true } });
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record: accepted }), { status: 200, body: { record: waiting, stored: true } });
  assert.deepEqual(await postBrowserStage(world, seed, { lane, record: accepted }), { status: 200, body: { record: waiting, stored: false } });
  assert.deepEqual([claimed.events().map(({ stage }) => stage), await claimed.current()], [['broadcast-started', 'broadcast-accepted'], waiting]);
  assert.deepEqual([world.counters.walletRequests, world.counters.writes], [0, {}], 'storing a stage asks no wallet and writes nothing to the node');
});

test('the largest browser record fits the journal limit, and its finished value fits the stored value limit', async (t) => {
  const world = await admittedSessionWorld(t), { claimed, record, seed } = await claimedLargest(world);
  const { issued, finished } = await measureBodies(world, seed);
  assert.equal(finished, null, 'nothing is finished yet');
  assert.deepEqual(issued.map(({ shape }) => shape), ['quotes up to the request limit', 'escaped schemaUrl']);
  assert.equal(Math.max(...issued.map(({ bytes }) => bytes)), maximum, 'the limit is the body of the larger shape');
  await postBrowserStage(world, seed, { lane: record.lane, record });
  await postBrowserStage(world, seed, { lane: record.lane, record: { ...record, stage: 'broadcast-accepted' } });
  assert.equal((await measureBodies(world, seed)).finished, null, 'an accepted record has no receipt yet');
  const value = finishedRecord(record), journal = world.h.app.services.clientJournal;
  await journal.withWalletLock(claimed.key, () => journal.put(claimed.key, value));
  const measured = await measureBodies(world, seed);
  assert.deepEqual(measured, { issued, finished: Buffer.byteLength(canonicalize(value)) });
  assert.ok(measured.finished > maximum - headroom && measured.finished <= maximum + headroom);
});
