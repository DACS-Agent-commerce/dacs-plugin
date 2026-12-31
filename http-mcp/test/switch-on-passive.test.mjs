// What the enabled app reads of a saved purchase without a buyer session, a prepare while one of those readers is missing, and a
// prepare whose first job id is taken. switch-on-sessions.test.mjs has the readers' refusals, their arguments and their snapshots.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';
import { purchasedReportView } from '../public/portal/purchased-report.mjs';
import { savedEvidenceView } from '../src/portal/saved-state-view.mjs';
import { modelPurchaseView } from '../src/mcp/purchase-model-view.mjs';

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

test('a handoff cannot read another purchase or outlive either clock', async (t) => {
  const wall = Date.now, clock = { read: () => wall() }, world = await admittedSessionWorld(t, { appOptions: { now: () => clock.read() } }), { h } = world, { purchases, ops } = h.app.services;
  const buyers = [await world.linkBuyer(), await world.linkBuyer()], [a, b] = buyers.map(({ accountId, wallet }) => ({ accountId, ...seedHandoffPurchase(h, { accountId, wallet }) }));
  const missing = { code: 'not_found' }, state = async () => [await effects(world), opened(world)];
  /** Both readers of a link refuse `id` with `token`, open no session and read, save and send nothing. */
  async function refused(name, id, token) {
    const before = await state();
    assert.throws(() => purchases.portalOperation(id, token), missing, name);
    await assert.rejects(purchases.nativePaymentLaneRead({ operationId: id, token, key: 'lane' }), missing, name);
    assert.deepEqual(await state(), before, name);
  }
  const reads = ({ id, token, accountId }) => { const found = purchases.portalOperation(id, token); assert.deepEqual([found.id, found.accountId], [id, accountId]); };
  for (const own of [a, b]) reads(own);

  await refused("the other purchase's token", a.id, b.token);
  await refused("this purchase's token on the other", b.id, a.token);
  for (const [name, token] of Object.entries({ long: a.token.repeat(4096), 'one letter longer': `${a.token}x`, 'a number': 1, 'a list': [a.token], 'an object': { token: a.token }, nothing: null })) await refused(`token: ${name}`, a.id, token);
  for (const [name, id] of Object.entries({ empty: '', long: a.id.repeat(4096), 'one letter longer': `${a.id}x` })) await refused(`id: ${name}`, id, a.token);

  // The store itself never answers with another row, so it is made to here.
  const mismatch = t.mock.method(ops, 'getByHandoff', () => ops.get(b.accountId, b.id));
  await refused('the store answers with another purchase', a.id, a.token);
  mismatch.mock.restore();

  for (const read of [() => wall() + 7_200_000, () => NaN, () => -1, () => 'later', () => { throw new Error('TEST no time'); }]) {
    clock.read = read;
    await refused(`app clock ${read}`, a.id, a.token);
  }
  clock.read = () => wall();
  const later = t.mock.method(Date, 'now', () => wall() + 7_200_000);
  await refused('the wall clock is past the end', a.id, a.token);
  later.mock.restore();

  for (const [own, other] of [[a, b], [b, a]]) {
    const before = await state();
    assert.throws(() => purchases.status(other.accountId, own.id), missing);
    for (const attachOnly of [undefined, true]) await assert.rejects(purchases.verifyDeal({ accountId: other.accountId, operationId: own.id, attachOnly }), missing);
    assert.deepEqual(await state(), before);
  }
  for (const own of [a, b]) reads(own);
});

test('purchase views use only the authenticated buyer and the current plan', async (t) => {
  const calls = [], paused = { gate: null };
  // Each session's and the process's own service, with what it was asked and what it answered.
  const purchaseClientNamespace = clientWith((options) => {
    const service = installedClient.createPurchaseService(options), recorded = { ...service };
    for (const name of ['status', 'portalEvidence', 'verifyDeal']) recorded[name] = (...args) => {
      const call = { name, args }, { gate } = paused;
      calls.push(call);
      call.result = service[name](...args);
      if (name !== 'verifyDeal' || !gate) return call.result;
      return Promise.resolve(call.result).then(async (answer) => { gate.reached(); await gate.open; return answer; });
    };
    return recorded;
  });
  const world = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } }), { h } = world, { purchases, ops, coordinates } = h.app.services, missing = { code: 'not_found' };
  const owners = [];
  for (const buyer of [await world.linkBuyer(), await world.linkBuyer()]) {
    const { prepared: { id }, approvalUrl } = await world.openSession(buyer);
    owners.push({ buyer, accountId: buyer.accountId, id, token: tokenFrom(approvalUrl) });
  }
  const [a, b] = owners, asked = (work) => { calls.length = 0; return work(); };

  for (const round of [1, 2]) for (const [own, other] of [[a, b], [b, a]]) {
    const { accountId, id, token, buyer } = own, snapshot = purchases.portalOperation(id, token), at = `round ${round}, ${id}`;
    assert.deepEqual([snapshot.accountId, snapshot], [accountId, ops.getByHandoff(id, token)], at);
    const evidence = asked(() => purchases.portalEvidence(snapshot));
    assert.deepEqual(calls.map(({ name, args }) => [name, args]), [['portalEvidence', [id, token]]], at);
    assert.deepEqual(evidence, calls[0].result, at);
    assert.equal(evidence.protocol.stage, 'identity', at);
    const status = asked(() => purchases.status(accountId, id));
    assert.equal(typeof status.then, 'undefined', at);
    assert.deepEqual(calls.map(({ name, args }) => [name, args]), [['status', [accountId, id, token]]], at);
    for (const [field, value] of Object.entries(calls[0].result)) assert.deepEqual(status[field], value, `${at}: ${field}`);
    assert.deepEqual([status.operation.id, status.operation.accountId, status.recoveryHeld], [id, accountId, false], at);
    assert.equal(purchases.planRunning(snapshot), false, at);
    asked(() => {
      for (const copy of [{ ...snapshot }, structuredClone(snapshot), ops.get(accountId, id)]) {
        assert.throws(() => purchases.portalEvidence(copy), missing, at);
        assert.throws(() => purchases.planRunning(copy), missing, at);
      }
      assert.throws(() => purchases.status(other.accountId, id), missing, at);
    });
    assert.deepEqual(calls, [], `${at}: a refused view asks no client`);
    // The same prepare again gives this buyer's saved purchase and its own link.
    const again = await world.openSession(buyer);
    assert.deepEqual([again.prepared.id, tokenFrom(again.approvalUrl)], [id, token], at);
  }
  assert.equal(h.app.db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase'").get().n, 2);

  // The first buyer's check waits while the second buyer reads, and the first wallet is unlinked before it ends.
  const gate = {}, reached = new Promise((resolve) => { gate.reached = resolve; });
  let release;
  gate.open = new Promise((resolve) => { release = resolve; });
  paused.gate = gate;
  const waiting = purchases.verifyDeal({ accountId: a.accountId, operationId: a.id }), ended = assert.rejects(waiting, missing);
  await Promise.race([reached, ended]);
  paused.gate = null;
  const { operation } = await asked(() => purchases.verifyDeal({ accountId: b.accountId, operationId: b.id }));
  assert.deepEqual(calls.map(({ name, args: [{ accountId, operationId, token }] }) => [name, accountId, operationId, token]), [['verifyDeal', b.accountId, b.id, b.token]]);
  assert.deepEqual([operation.id, operation.accountId], [b.id, b.accountId]);
  assert.deepEqual(asked(() => purchases.portalEvidence(operation)), calls[0].result);
  h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(a.buyer.wallet);
  release();
  await ended;
  assert.throws(() => purchases.portalOperation(a.id, a.token), missing);
  assert.equal(purchases.portalOperation(b.id, b.token).id, b.id, 'the second buyer still reads its purchase');
  assert.deepEqual([world.counters.writes, world.counters.walletRequests, world.counters.sellerRequests, owners.map(({ id }) => coordinates.get(id) ?? null)], [{}, 0, 0, [null, null]]);
});

test('cold passive portalEvidence verifies the saved original report before display limits and distinguishes too-long from mismatch', async (t) => {
  const world = await admittedSessionWorld(t), { h } = world, { accountId, wallet } = await world.linkBuyer();
  const { purchases, ops } = h.app.services;
  let seq = 0;
  const seedDelivered = (text, tamper = false) => {
    const n = ++seq, jobId = `job-report-${n}`;
    const { id, token } = seedHandoffPurchase(h, {
      accountId,
      wallet,
      key: `report-${n}`,
      jobId,
      status: 'settled_verified',
      terms: {
        listing: { listingId: 'TEST-list', version: 1, contentHash: 'b'.repeat(64) },
        seller: { payee: wallet, claim: 'TEST-seller' },
        price: { amount: '1', amountOs: '1000000000' },
        network: 'demos-testnet',
        domain: { mode: 'public-chain-read', network: 'demos-testnet' },
      },
    });
    const report = {
      kind: 'dacs-chatgpt-plugin/devnet-purchased-report',
      title: 'TEST delivered report',
      producer: 'TEST seller',
      content: { mediaType: 'text/plain; charset=utf-8', text },
      signature: 'top-level-sig-dropped',
    };
    const hash = contentHash(report);
    const saved = tamper ? { ...report, content: { ...report.content, text: `${text}!` } } : report;
    const protocol = {
      stage: 'delivered',
      revision: 5,
      delivery: {
        status: 'delivered',
        substrate: 'source-native-one-node-delivery',
        deliverableRef: { anchor: { kind: 'storage-program', locator: `dacs4:deliverable:${jobId}:3` }, contentHash: hash },
        anchorReceipt: { nativeAddress: `stor-${'a'.repeat(40)}`, substrate: 'source-native-one-node-delivery' },
        payloadHash: hash,
        evidencePublication: 'native-read-back',
        report: saved,
      },
    };
    h.app.db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?')
      .run('settled_verified', JSON.stringify({ protocol }), id);
    return { id, token, hash };
  };

  const text1500 = 'R'.repeat(1500);
  const ok1500 = seedDelivered(text1500);
  const ev1500 = purchases.portalEvidence(purchases.portalOperation(ok1500.id, ok1500.token));
  assert.equal(ev1500.protocol.delivery.report.content.text, text1500);
  assert.equal(Object.hasOwn(ev1500.protocol.delivery.report, 'signature'), false);
  assert.equal(purchasedReportView(ev1500.protocol).available, true);
  assert.ok(modelPurchaseView({ protocol: ev1500.protocol }).protocol.delivery.report !== null);

  const bad1500 = seedDelivered(text1500, true);
  const evBad = purchases.portalEvidence(purchases.portalOperation(bad1500.id, bad1500.token));
  const badView = purchasedReportView(evBad.protocol);
  assert.equal(badView.available, false);
  assert.equal(badView.hashMismatch, true);
  assert.match(badView.rows.find(([k]) => k === 'Reason')[1], /do not match/);

  const okLong = seedDelivered('L'.repeat(132_000));
  const evLong = purchases.portalEvidence(purchases.portalOperation(okLong.id, okLong.token));
  const projected = savedEvidenceView(evLong, ['protocol']).protocol;
  assert.equal(projected.delivery.reportOmitted, 'preview');
  const longView = purchasedReportView(projected);
  assert.equal(longView.available, false);
  assert.match(longView.rows.find(([k]) => k === 'Reason')[1], /too long/);
  assert.doesNotMatch(longView.rows.find(([k]) => k === 'Reason')[1], /do not match/);
});
