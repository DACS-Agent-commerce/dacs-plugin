// Buyer sessions across a restart in the shipped server, where the purchase hold stands: startup recovery opens no
// session, a failed startup binding still binds the journal for the evidence ports, a held purchase's lane read opens
// a session that only reads, and its status says it is held. Nothing here lifts the hold.
import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseRows } from './helpers/database-rows.mjs';
import { toolRaw } from './helpers/flows.mjs';
import { FIXTURE_CHAIN, postJson, purchaseArgs, recordingClient, recoveryRow } from './helpers/switch-on-world.mjs';
import { admittedSessionWorld, sessionProtocolClient } from './helpers/admitted-session.mjs';
import * as installedClient from '@kynesyslabs/dacs-client';

const HELD_SENTENCE = 'This purchase is on hold after a restart. A payment may still be open. Do not pay again.';
const events = (world) => world.h.logs.map((line) => JSON.parse(line));
const builds = (world) => [world.captured.sources.length, world.captured.protocols.length];

/** Every purchase record and the wallet journal, with the bridge, wallet, seller and node write counts. */
async function snapshot(world) {
  const rows = JSON.parse(databaseRows(world.h.app.db)).filter(([name]) => name !== 'oidc_models');
  return { rows: JSON.stringify(rows), journal: JSON.stringify(await world.h.app.services.clientJournal.entries()),
    effects: [world.captured.bridges.length, world.counters.walletRequests, world.counters.sellerRequests, world.node.writes.length] };
}

/** Saves an unfinished Agreement purchase of `buyer` with full terms; `retained` also reserves its row and a lane record. */
async function savedPurchase(world, buyer, key, { retained = false, status } = {}) {
  const args = purchaseArgs(world.h, buyer.user, { key, jobId: `job-${key}` });
  const { operation, handoffToken } = world.h.app.services.ops.createIdempotent(status ? { ...args, status } : args);
  const saved = { operationId: operation.id, handoffToken };
  return retained ? world.retainedPurchase(buyer, { seeded: saved }) : saved;
}

const statusTool = async (world, buyer, operationId) => (await toolRaw(world.h, buyer.user, 'get_purchase_status', { operationId })).structuredContent;

test('restart recovery reads the retained rows and the journal without building a session source, a protocol or a wallet request', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const { operationId } = await savedPurchase(world, buyer, 'retained', { retained: true });
  const journal = JSON.stringify(await world.h.app.services.clientJournal.entries());
  await world.restart();
  assert.equal(recoveryRow(world.h, operationId).state, 'recovered');
  assert.deepEqual(events(world).filter((entry) => entry.event === 'purchase_recovery_readback').map((entry) => entry.operationId), [operationId]);
  assert.deepEqual(builds(world), [0, 0], 'no session source or protocol');
  assert.deepEqual((await snapshot(world)).effects, [0, 0, 0, 0]);
  assert.equal(JSON.stringify(await world.h.app.services.clientJournal.entries()), journal, 'the journal bytes are unchanged');
  assert.equal(world.h.app.services.purchases.status(buyer.accountId, operationId).recoveryHeld, true);
});

test('a restart after a failed startup binding builds no session source and keeps the journal bound for the evidence ports', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const { operationId } = await savedPurchase(world, buyer, 'retained', { retained: true });
  const row = recoveryRow(world.h, operationId);
  const recorders = world.captured.recorders.length, logged = world.h.logs.length;
  world.node.chainIdentity = FIXTURE_CHAIN;
  await world.restart();
  const { switchOn, clientJournal, purchases } = world.h.app.services;
  const code = switchOn.startupResult.failureCode;
  assert.equal(switchOn.startupResult.ok, false);
  assert.match(code, /^tp1_/);
  const restartLog = events(world).slice(logged);
  assert.deepEqual(restartLog.filter((entry) => entry.operationId === operationId).map((entry) => entry.event), [code], 'held with the binding\'s own code');
  assert.equal(restartLog.filter((entry) => entry.event === 'purchase_recovery_readback').length, 0, 'nothing recovered');
  assert.deepEqual(recoveryRow(world.h, operationId), row, 'the recovery row is unchanged');
  assert.equal(switchOn.createSwitchOnEvidencePorts({ journal: clientJournal }).journal, clientJournal);
  assert.equal(world.captured.recorders.length, recorders + 1, 'the recorder was built over the reopened journal');
  assert.equal(world.captured.recorders.at(-1).journal, clientJournal);
  await assert.rejects(purchases.agreementSubmit({ operationId, accountId: buyer.accountId }), { code });
  // With no startup binding there is no reader for a saved purchase: status refuses, so it never answers without the hold.
  await assert.rejects(async () => purchases.status(buyer.accountId, operationId), { code: 'not_configured' });
  const tool = await toolRaw(world.h, buyer.user, 'get_purchase_status', { operationId });
  assert.equal(tool.isError, true);
  assert.equal(tool.structuredContent?.status, undefined);
  assert.deepEqual(builds(world), [0, 0]);
  assert.deepEqual((await snapshot(world)).effects, [0, 0, 0, 0]);
});

/** A held purchase's page and lane reads in the order `laneFirst` names, with the snapshot compared after them. */
async function heldReads(world, buyer, held, calls, { laneFirst }) {
  const { purchases } = world.h.app.services;
  const before = await snapshot(world);
  const sources = world.captured.sources.length, readerCalls = calls.length;
  const lane = { operationId: held.operationId, token: held.handoffToken, key: 'lane' };
  await assert.rejects(purchases.nativePaymentLaneRead({ ...lane, token: 'x'.repeat(held.handoffToken.length) }), { code: 'not_found' });
  assert.equal(world.captured.sources.length, sources, 'a wrong token binds nothing');
  const cold = purchases.status(buyer.accountId, held.operationId);
  assert.equal(cold.recoveryHeld, true);
  const laneReads = async () => {
    const reads = world.node.reads.length;
    await assert.rejects(purchases.nativePaymentLaneRead(lane), { code: 'native_payment_lane_held' });
    const cold = world.node.reads.length - reads;
    const again = world.node.reads.length;
    await assert.rejects(purchases.nativePaymentLaneRead(lane), { code: 'native_payment_lane_held' });
    return [cold, world.node.reads.length - again];
  };
  const page = async () => {
    await assert.rejects(purchases.verifyDeal({ accountId: buyer.accountId, operationId: held.operationId, txHash: 'cd'.repeat(32), attachOnly: true }), { code: 'invalid_state' });
    for (const attachOnly of [true, undefined]) {
      const result = await purchases.verifyDeal({ accountId: buyer.accountId, operationId: held.operationId, attachOnly });
      assert.equal(result.verification.outcome, 'readback_only');
    }
  };
  let reads;
  if (laneFirst) { reads = await laneReads(); await page(); } else { await page(); reads = await laneReads(); }
  return { before, reads, sources, readerCalls };
}

test('a held purchase can open a lane reader after restart without attaching a hash or changing the journal', async (t) => {
  const recorder = recordingClient();
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: recorder.purchaseClientNamespace } });
  const buyer = await world.linkBuyer();
  const held = await savedPurchase(world, buyer, 'retained', { retained: true });
  for (const laneFirst of [false, true]) {
    await world.restart();
    const { purchases, clientJournal } = world.h.app.services;
    const { before, reads, sources, readerCalls } = await heldReads(world, buyer, held, recorder.calls, { laneFirst });
    assert.equal(world.captured.sources.length, sources + 1, 'the first lane read opened one session');
    assert.deepEqual(reads, [5, 0], 'one binding read, one authority read of each of the two sources and one read of each of the two admissions when cold, none on repeat');
    assert.equal(world.captured.sources.at(-1).sourceCapability.journal, clientJournal, 'the source runs over the reopened journal');
    const warm = purchases.status(buyer.accountId, held.operationId);
    assert.equal(warm.recoveryHeld, true);
    assert.equal(warm.approval, null);
    assert.equal(purchases.planRunning(warm.operation), false, 'no plan');
    await assert.rejects(purchases.agreementSubmit({ operationId: held.operationId, accountId: buyer.accountId }), { code: 'purchase_path_held' });
    assert.deepEqual(await snapshot(world), before, 'no record, journal entry, bridge, wallet, seller or node write changed');
    const sessionCalls = recorder.calls.slice(readerCalls).filter((call) => !call.reader).map((call) => call.name);
    assert.deepEqual([...new Set(sessionCalls)], ['nativePaymentLaneRead'], 'the session only read the lane');
  }
});

test('the status of a purchase held after a restart says so while the purchase path is held, and the read writes nothing', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const held = await savedPurchase(world, buyer, 'retained', { retained: true });
  const rowless = await savedPurchase(world, buyer, 'rowless');
  await world.restart();
  const fresh = await savedPurchase(world, buyer, 'after-restart');
  const before = await snapshot(world);
  const read = async () => Object.fromEntries(await Promise.all([['held', held], ['rowless', rowless], ['fresh', fresh]]
    .map(async ([name, { operationId }]) => [name, await statusTool(world, buyer, operationId)])));
  const check = (answers) => {
    for (const name of ['held', 'rowless']) {
      assert.equal(answers[name].recoveryHeld, true, name);
      assert.ok(answers[name].next.endsWith(HELD_SENTENCE), name);
    }
    assert.equal(answers.fresh.recoveryHeld, false);
    assert.equal(answers.fresh.next.includes(HELD_SENTENCE), false);
  };
  check(await read());
  await assert.rejects(world.h.app.services.purchases.agreementSubmit({ operationId: held.operationId, accountId: buyer.accountId }), { code: 'purchase_path_held' });
  check(await read());
  assert.deepEqual(await snapshot(world), before, 'no row, journal entry or counter changed');
  assert.deepEqual(builds(world), [0, 0]);
});

test('a status read during a held payment leaves every record and every wallet state byte-for-byte the same', async (t) => {
  const world = await admittedSessionWorld(t);
  const buyer = await world.linkBuyer();
  const payment = await savedPurchase(world, buyer, 'payment', { retained: true, status: 'payment_handoff' });
  await world.restart();
  const before = await snapshot(world);
  for (let read = 0; read < 2; read += 1) {
    const answer = await statusTool(world, buyer, payment.operationId);
    assert.deepEqual([answer.status, answer.recoveryHeld], ['payment_handoff', true], 'the payment is neither failed nor unpaid');
    assert.equal(world.h.app.services.purchases.status(buyer.accountId, payment.operationId).operation.status, 'payment_handoff');
  }
  assert.deepEqual(await snapshot(world), before);
  assert.deepEqual(builds(world), [0, 0], 'a status read opens no session');
});

test("while the purchase path is held the page's automatic recheck only reads, even with its setting on", async (t) => {
  let rechecks = 0;
  const recheck = async (operation) => { rechecks += 1; return operation; };
  const world = await admittedSessionWorld(t, { settings: { portalAutoAdvance: 'on', intentApproval: 'off' },
    appOptions: { purchaseClientNamespace: sessionProtocolClient(installedClient, { listingInputs: true, recheck }) } });
  const buyer = await world.linkBuyer();
  const { operationId, handoffToken: token } = await savedPurchase(world, buyer, 'auto');
  const before = await snapshot(world);
  const post = (body = {}) => postJson(world.h, `/portal/api/purchase/${operationId}/auto/recheck`, { token, ...body });
  const cold = await post();
  assert.deepEqual([cold.status, cold.body.verification?.outcome], [200, 'readback_only']);
  assert.equal(world.captured.sources.length, 0, 'the cold recheck opened no session');
  await world.h.app.services.purchases.nativePaymentLaneRead({ operationId, token, key: 'lane' }).catch(() => {});
  assert.equal(world.captured.sources.length, 1, 'the lane read warmed one session');
  const warm = await post();
  assert.deepEqual([warm.status, warm.body.verification?.outcome], [200, 'readback_only']);
  const hashed = await post({ txHash: 'cd'.repeat(32) });
  assert.equal(hashed.body.error, 'invalid_state');
  assert.equal(rechecks, 0, 'recheck calls');
  assert.equal(world.captured.sources.length, 1, 'no second session source');
  assert.equal(recoveryRow(world.h, operationId), undefined, 'nothing was reserved');
  assert.deepEqual(await snapshot(world), before);
});
