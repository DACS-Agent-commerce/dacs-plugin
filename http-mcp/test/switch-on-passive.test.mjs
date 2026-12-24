// What the enabled app reads of a saved purchase without a buyer session, a prepare while one of those readers is missing, and a
// prepare whose first job id is taken. switch-on-sessions.test.mjs has the readers' refusals, their arguments and their snapshots.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';

const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { tokenFrom } = await import('./helpers/flows.mjs');
const { purchaseArgs, recoveryRow, seedHandoffPurchase } = await import('./helpers/switch-on-world.mjs');
const { PURCHASE_SERVICE_PASSIVE } = await import('../src/sdk/activation-seams.mjs');

/** The client of the installed package whose purchase service is `change(service, options)`. */
const clientWith = (change) => ({ ...installedClient, createPurchaseService: (options) => change(options) });
/** What is saved and sent: the rows, as one hash, the journal, and what the node was given and a wallet and a seller were asked. */
const effects = async ({ h, node, counters }) => ({ rows: sha256Hex(databaseRows(h.app.db)), journal: await h.app.services.clientJournal.entries(), writes: node.writes.length, wallet: counters.walletRequests, seller: counters.sellerRequests });
/** The sessions opened and what the node was asked. */
const opened = ({ node, captured }) => ({ services: captured.serviceOptions.filter(({ passiveOnly }) => !passiveOnly).length, sources: captured.sources.length, bridges: captured.bridges.length, reads: node.reads.length });

test('a live handoff reads the current purchase before a session opens', async (t) => {
  const world = await admittedSessionWorld(t), { h } = world, { accountId, wallet } = await world.linkBuyer(), { id, token } = seedHandoffPurchase(h, { accountId, wallet });
  /** Reads the purchase by its link: exactly the stored one, answered at once, with nothing opened, asked or saved. */
  async function read(name) {
    const before = [await effects(world), opened(world)], { purchases, ops } = h.app.services, operation = purchases.portalOperation(id, token);
    assert.equal(typeof operation.then, 'undefined', name);
    assert.deepEqual(operation, ops.getByHandoff(id, token), name);
    assert.deepEqual([await effects(world), opened(world)], before, name);
    return operation;
  }
  const change = (columns, ...values) => h.app.db.prepare(`UPDATE operations SET ${columns} WHERE id = ?`).run(...values, id);
  const first = await read('as saved'), sellerSuspension = { reason: 'seller_unavailable' };
  assert.deepEqual([first.status, first.state.protocol?.sellerSuspension], ['awaiting_approval', undefined]);
  change('state = ?', JSON.stringify({ protocol: { sellerSuspension } }));
  assert.deepEqual((await read('with a later state')).state.protocol.sellerSuspension, sellerSuspension);
  const killPath = join(h.dataDir, 'KILL');
  writeFileSync(killPath, '');
  await read('with the stop file present');
  rmSync(killPath);
  change('expires_at = ?', new Date(Date.now() - 1000).toISOString());
  assert.equal((await read('past its time to approve, with a live link')).status, 'awaiting_approval');
  await h.restart();
  const { status, state } = await read('after a restart');
  assert.deepEqual([status, state.protocol.sellerSuspension], ['awaiting_approval', sellerSuspension]);
});

test('a missing purchase reader cannot fall through to a buyer action', async (t) => {
  assert.deepEqual([...PURCHASE_SERVICE_PASSIVE].sort(), ['nativePaymentLaneRead', 'planRunning', 'portalEvidence', 'portalOperation', 'status', 'verifyDeal']);
  for (const name of PURCHASE_SERVICE_PASSIVE) for (const [how, value] of [['absent', undefined], ['not callable', {}]]) {
    const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace: clientWith((options) => {
      const service = { ...installedClient.createPurchaseService(options), [name]: value };
      if (how === 'absent') delete service[name];
      return service;
    }) } }), { h } = world, buyer = await world.linkBuyer(), before = await effects(world), { purchases, ops } = h.app.services;
    const refusal = { code: 'not_configured', message: 'sdk_part_missing: P19' };
    await assert.rejects(purchases.prepare(world.prepareArgs(buyer)), refusal, `${name} ${how}`);
    assert.deepEqual(await effects(world), before, `${name} ${how}: no purchase and no recovery row is saved, and nothing is sent or asked`);
    const { id, token } = seedHandoffPurchase(h, { accountId: buyer.accountId, wallet: buyer.wallet });
    assert.deepEqual(purchases.portalOperation(id, token), ops.getByHandoff(id, token), 'the reader of the store still answers');
  }
});

test('a used job id is retried once and the new purchase keeps its own link expiry and job id', async (t) => {
  const drawn = [], attempts = [], fresh = { queue: [] };
  const purchaseClientNamespace = clientWith((options) => installedClient.createPurchaseService(options.passiveOnly ? options : { ...options, generateJobId() {
    // Each draw is at least two milliseconds after the last, so the two attempts have different times.
    for (const until = Date.now() + 2; Date.now() < until;);
    const jobId = fresh.queue.shift();
    drawn.push({ jobId, at: Date.now() });
    return jobId;
  } }));
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } }), { h } = world, { ops } = h.app.services, insert = ops.createIdempotent;
  const [used, next] = ['01MAN4RTPT4DSJWQZYETN0AC4E', '01MAN4RTPT4DSJWQZYETN0AC4F'], first = await world.linkBuyer(), second = await world.linkBuyer();
  fresh.queue.push(used);
  const { prepared: { id: taken } } = await world.openSession(first);
  t.mock.method(ops, 'createIdempotent', (input) => {
    const attempt = { input };
    attempts.push(attempt);
    try { return attempt.saved = insert(input); } catch (error) { attempt.code = error.code; throw error; }
  });
  fresh.queue.push(used, next);
  drawn.length = 0;
  const { prepared: { id }, approvalUrl } = await world.openSession(second);
  assert.deepEqual(attempts.map(({ input: { jobId }, code, saved }) => [jobId, code, saved?.created]), [[used, 'job_id_collision', undefined], [next, undefined, true]]);
  const rows = h.app.db.prepare("SELECT id, job_id, account_id, handoff_expires_at, created_at FROM operations WHERE kind = 'purchase' ORDER BY created_at").all(), row = rows[1];
  assert.deepEqual(rows.map((saved) => [saved.id, saved.job_id, saved.account_id]), [[taken, used, first.accountId], [id, next, second.accountId]]);
  assert.ok(Date.parse(row.created_at) >= drawn[1].at && drawn[1].at > drawn[0].at, 'the saved times are those of the second attempt');
  assert.equal(Date.parse(row.handoff_expires_at) - Date.parse(row.created_at), Date.parse(rows[0].handoff_expires_at) - Date.parse(rows[0].created_at));
  const { terms, state, handoffExpiresAt } = ops.getByHandoff(id, tokenFrom(approvalUrl));
  assert.deepEqual([terms.protocol.jobId, state.protocol.anchorWrite.jobId, handoffExpiresAt], [next, next, row.handoff_expires_at]);
  assert.deepEqual([recoveryRow(h, id).account_id, recoveryRow(h, taken).account_id], [second.accountId, first.accountId]);
  assert.deepEqual(Object.keys(attempts[1].input).sort(), Object.keys(purchaseArgs(h, second.user, { jobId: next })).sort(), 'the arguments the fixtures of the store tests use');
});
