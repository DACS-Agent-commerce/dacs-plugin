// A buyer's approval withdrawal also covers the Agreement CREATE delivery record: nothing new is stored, bound, claimed,
// passed, granted or admitted after withdrawal, while a record claimed before withdrawal stays readable and held, and an
// unfetched withdrawn purchase still ends and frees its wallet.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';

const { OperationError } = await import('../src/operations.mjs');
const { signedGrantRefusal } = await import('../src/portal/signed-grant-refusal.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { createApprovalWithdrawal } = await import('../src/sdk/approval-withdrawal.mjs');
const { CREATE_JOURNAL_HEADER } = await import('../src/portal/agreement-create-delivery.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { endAgreement } = await import('../src/sdk/unsent-agreement.mjs');
const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { signedClaim, signedHistory, SIGNED_HASH } = await import('./helpers/create-delivery-world.mjs');
const { openStopGuard } = await import('./helpers/create-evidence-world.mjs');
const { createRequest, issuedCreate, issue, lane, routes, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { releaseWorld, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');
const { raceWorker } = await import('./helpers/two-conn-race.mjs');

const count = (db, table, where = '1') => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n;
const deliveryRow = (db, operationId = 'purchase') => db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id = ?').get(operationId);
const withdrawDirect = (db, now, operationId = 'purchase') => {
  const { account_id: accountId } = db.prepare('SELECT account_id FROM operations WHERE id = ?').get(operationId);
  return createApprovalWithdrawal({ db, now })(operationId, accountId);
};
// The purchase as the evidence routes read it, its terms naming the saved job id under which the recorder keeps its reports.
const evidencePurchase = w => (id, token) => {
  const operation = w.purchases.portalOperation(id, token), { job_id: jobId } = w.db.prepare('SELECT job_id FROM operations WHERE id = ?').get(id);
  return { ...operation, kind: 'purchase', terms: { ...operation.terms, protocol: { ...operation.terms.protocol, jobId } } };
};
const passBody = (w) => {
  const start = { ...w.start(), recovery: true }, get = w.starts.get;
  w.starts.get = id => (id === start.id ? start : get(id));
  w.starts.current = () => start;
  return { token: 'purchase', start: start.id, hash: SIGNED_HASH, history: signedHistory };
};

test('withdrawal before request, bind, claim, pass and grant refuses with approval_withdrawn, also after a restart', async (t) => {
  await t.test('before request()', async (t) => {
    const s = await signedWorld(t);
    const { w } = s;
    const { request } = createRequest(s);
    w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...w.load().terms, network: request.network }), request.jobId);
    assert.equal(withdrawDirect(w.db, s.clock.now), true);
    assert.deepEqual(await w.send(request), { success: false, error: { code: 'approval_withdrawn' } });
    assert.equal(count(w.db, 'agreement_create_deliveries'), 0);
    await s.restart();
    assert.deepEqual(await s.w.send(request), { success: false, error: { code: 'approval_withdrawn' } });
    assert.equal(count(s.w.db, 'agreement_create_deliveries'), 0);
  });

  await t.test('before bindStart() and challenge route', async (t) => {
    const s = await signedWorld(t);
    const { w } = s;
    const { request } = createRequest(s);
    w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...w.load().terms, network: request.network }), request.jobId);
    await w.send(request);
    assert.equal(withdrawDirect(w.db, s.clock.now), true);
    const start = w.start();
    assert.throws(() => w.delivery.bindStart({ operationId: 'purchase', start }), { code: 'approval_withdrawn' });
    assert.equal(deliveryRow(w.db).start_record_id, null);
    const post = await routes(t, s);
    const ch = await post('challenge', { token: 'purchase', start: start.id });
    assert.deepEqual([ch.status, ch.body.error], [409, 'approval_withdrawn']);
    assert.equal(deliveryRow(w.db).start_record_id, null);
    await s.restart();
    const afterStart = s.w.start();
    assert.throws(() => s.w.delivery.bindStart({ operationId: 'purchase', start: afterStart }), { code: 'approval_withdrawn' });
  });

  await t.test('before claim() and claim route', async (t) => {
    const s = await signedWorld(t);
    const { start } = await issuedCreate(s);
    const post = await routes(t, s);
    const claimBody = await signedClaim(post, s.w);
    assert.equal(withdrawDirect(s.w.db, s.clock.now), true);
    let consumed = 0, minted = 0;
    assert.throws(() => s.w.delivery.claim({ operationId: 'purchase', start, consume: () => { consumed++; }, mintRelay: () => { minted++; return null; } }), { code: 'approval_withdrawn' });
    assert.deepEqual([consumed, minted, deliveryRow(s.w.db).state, count(s.w.db, 'relay_capabilities'), count(s.w.db, 'signed_relay_grants')], [0, 0, 'issued', 0, 0]);
    const claimed = await post('claim', claimBody);
    assert.deepEqual([claimed.status, claimed.body.error, claimed.body.request, claimed.body.journalCapability, claimed.body.relayAccess], [409, 'approval_withdrawn', undefined, undefined, undefined]);
    assert.deepEqual([deliveryRow(s.w.db).state, count(s.w.db, 'relay_capabilities'), count(s.w.db, 'signed_relay_grants')], ['issued', 0, 0]);
    await s.restart();
    assert.throws(() => s.w.delivery.claim({ operationId: 'purchase', start: s.w.start(), consume() {}, mintRelay() { return null; } }), { code: 'approval_withdrawn' });
    assert.equal(deliveryRow(s.w.db).state, 'issued');
  });

  await t.test('after claim (unsigned): refuses pass, grant, effectAuthority and createRows, while keeping reads and hold', async (t) => {
    const s = await signedWorld(t);
    await issuedCreate(s);
    const post = await routes(t, s);
    const claimed = await post('claim', await signedClaim(post, s.w));
    assert.equal(claimed.status, 200);
    const { journalCapability, relayAccess } = claimed.body;
    assert.equal(withdrawDirect(s.w.db, s.clock.now), true);

    const checkRefusedAndReadable = async (world) => {
      const { w } = world;
      assert.deepEqual(w.delivery.effectAuthority('purchase'), { ok: false, reason: 'approval_withdrawn' });
      const body = passBody(w);
      assert.throws(() => w.delivery.appendPass({ operationId: 'purchase', start: w.starts.current('purchase'), hash: body.hash, history: body.history, mintRelay: () => null }), { code: 'approval_withdrawn' });
      const passRoute = await (await routes(t, world))('pass', body, journalCapability);
      assert.deepEqual([passRoute.status, passRoute.body.error], [409, 'approval_withdrawn']);
      assert.equal(count(w.db, 'agreement_create_events', "kind='pass'"), 0);
      const extraRelay = w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
      assert.throws(() => w.admission.grantCreate({ operationId: 'purchase', relay: extraRelay, issuer: 'claim' }),
        error => error instanceof RelayAccessError && error.causeCode === 'approval_withdrawn');
      assert.equal(count(w.db, 'signed_relay_grants'), 1);
      // Signed relay createRows refuses bind for a claimed, unsigned record after withdrawal.
      const bound = await lane(world, relayAccess).bind();
      assert.equal(bound.status, 403);
      assert.equal(w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, 'unsigned');
      // Claimed row remains readable and held.
      const accountId = w.load().accountId;
      assert.equal(w.delivery.forOperation('purchase')?.state, 'claimed');
      assert.deepEqual(w.delivery.releaseRecord({ accountId, operationId: 'purchase' }).delivery?.state, 'claimed');
      assert.equal(w.delivery.admitJournal({ operationId: 'purchase', presented: journalCapability }).state, 'claimed');
      assert.equal(w.delivery.provenUnfetched('purchase'), false);
      assert.deepEqual(w.delivery.retire({ operationId: 'purchase', hash: null, history: [], lane: 'lane', proof: null }), { state: 'pending-retirement' });
      assert.equal(await w.delivery.hasReadbackHash({ operationId: 'purchase', wallet: w.wallet.address, hash: SIGNED_HASH }), false);
      assert.equal(Array.isArray(w.ops.history('purchase')), true);
      // Evidence routes (journal get and retire) stay open for a delivery claimed before withdrawal.
      const evServer = http.createServer(express().use(createAgreementCreateEvidenceRouter({
        delivery: w.delivery, journal: world.w.journal, readPurchase: evidencePurchase(w), stopGuard: openStopGuard(),
        accounts: w.accounts, now: world.clock.now, recorder: createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal: w.journal }),
      })));
      await new Promise(resolve => evServer.listen(0, '127.0.0.1', resolve));
      t.after(() => new Promise(resolve => { evServer.close(resolve); evServer.closeAllConnections(); }));
      const reqRow = JSON.parse(Buffer.from(deliveryRow(w.db).request_bytes).toString('utf8'));
      const evLane = walletLane({ network: reqRow.network, chainIdentity: reqRow.transaction.content.chainIdentity, address: w.wallet.address });
      const evPost = async (action, payload) => {
        const res = await fetch(`http://127.0.0.1:${evServer.address().port}/portal/api/purchase/purchase/agreement-create/${action}`, {
          method: 'POST', headers: { 'content-type': 'application/json', [CREATE_JOURNAL_HEADER]: journalCapability }, body: canonicalize(payload),
        });
        return { status: res.status, body: await res.json() };
      };
      assert.deepEqual(await evPost('journal', { token: 'purchase', op: 'get', lane: evLane }), { status: 200, body: { record: null } });
      assert.deepEqual(await evPost('retire', { token: 'purchase', hash: null, history: [] }), { status: 200, body: { retirement: { state: 'pending-retirement' } } });
      assert.equal(endAgreement({ db: w.db, ops: w.ops, delivery: w.delivery, signedLane: createSignedLaneReader({ db: w.db }), accountId, operationId: 'purchase', why: 'agreement', now: world.clock.now }).state, 'already-started');
    };
    await checkRefusedAndReadable(s);
    await s.restart();
    await checkRefusedAndReadable(s);
  });
});

test('a grant refused for a withdrawal or a signed lane becomes a purchase refusal, and any other error stays as it is', () => {
  const refusedFor = (causeCode) => Object.assign(new RelayAccessError(), { causeCode });
  const withdrawn = refusedFor('approval_withdrawn'), answer = signedGrantRefusal(withdrawn);
  assert.ok(answer instanceof OperationError);
  assert.deepEqual([answer.code, answer.cause], ['approval_withdrawn', withdrawn]);
  const signed = signedGrantRefusal(refusedFor('signed_relay_recovery_unavailable'));
  assert.ok(signed instanceof OperationError);
  assert.deepEqual([signed.code, signed.message], ['signed_relay_recovery_unavailable', 'This purchase may already have signed, so it gets no new relay access. Do not pay again. Check its status.']);
  for (const other of [refusedFor('recovery_held'), new RelayAccessError(), Object.create({ causeCode: 'approval_withdrawn' }), new Error('approval_withdrawn'), null, undefined]) {
    assert.equal(signedGrantRefusal(other), other);
  }
});

test('two-connection race of withdrawal and claim: exactly one wins in both orders', async (t) => {
  await t.test('withdrawal holds write lock on a second connection while claim starts: withdrawal wins and claim is refused', async (t) => {
    const s = await signedWorld(t), { start } = await issuedCreate(s);
    const race = raceWorker(t, {
      databasePath: s.w.db.location(), action: 'withdraw-hold', operationId: 'purchase',
      accountId: s.w.load().accountId, nowMs: s.clock.now(),
    });
    // Wait until the second connection is inside withdrawApproval's BEGIN IMMEDIATE transaction.
    await race.lockTaken();
    let minted = 0;
    // claim() enters BEGIN IMMEDIATE and blocks on SQLite's write lock until the worker commits.
    assert.throws(() => s.w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay: () => { minted++; return issue(s.w, 'create', start.expiresAt); } }), { code: 'approval_withdrawn' });
    assert.deepEqual(await race.result, { ok: true, result: true });
    assert.deepEqual([minted, deliveryRow(s.w.db).state, count(s.w.db, 'relay_capabilities'), count(s.w.db, 'signed_relay_grants')], [0, 'issued', 0, 0]);
  });

  await t.test('claim holds write lock while withdrawal starts on a second connection: claim wins, withdrawal commits after, row stays claimed and held', async (t) => {
    const s = await signedWorld(t), { start } = await issuedCreate(s);
    const race = raceWorker(t, {
      databasePath: s.w.db.location(), action: 'withdraw-wait', operationId: 'purchase',
      accountId: s.w.load().accountId, nowMs: s.clock.now(),
    });
    await race.ready;
    const claimed = s.w.delivery.claim({
      operationId: 'purchase', start,
      // claim() holds BEGIN IMMEDIATE here until withdrawApproval has begun on the second connection and met the write lock.
      consume: race.holdWhileItWaits,
      mintRelay: () => issue(s.w, 'create', start.expiresAt),
    });
    assert.equal(claimed.delivery.state, 'claimed');
    assert.equal(typeof claimed.request, 'string');
    assert.deepEqual(await race.result, { ok: true, result: true, waited: true }, 'the withdrawal waited for the claim');
    assert.equal(deliveryRow(s.w.db).state, 'claimed');
    assert.equal(s.w.delivery.forOperation('purchase')?.state, 'claimed');
    assert.equal(s.w.delivery.admitJournal({ operationId: 'purchase', presented: claimed.journalCapability }).state, 'claimed');
    assert.deepEqual(s.w.delivery.effectAuthority('purchase'), { ok: false, reason: 'approval_withdrawn' });
    assert.equal((await lane(s, claimed.relayAccess).bind()).status, 403);
    assert.equal(endAgreement({ db: s.w.db, ops: s.w.ops, delivery: s.w.delivery, signedLane: createSignedLaneReader({ db: s.w.db }), accountId: s.w.load().accountId, operationId: 'purchase', why: 'agreement', now: s.clock.now }).state, 'already-started');
  });
});

test('a withdrawn purchase that nobody fetched still ends and frees its wallet', async (t) => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer();
  const stranded = await strandedAgreement(w, buyer, { read: null });
  const withdrawRes = await fetch(`${w.h.origin}/portal/api/purchase/${stranded.operationId}/withdraw-approval`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: stranded.token }),
  });
  assert.deepEqual([withdrawRes.status, await withdrawRes.json()], [200, { withdrawn: true }]);
  const declinedRes = await fetch(`${w.h.origin}/portal/api/purchase/${stranded.operationId}/decline`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: stranded.token, page: 'agreement' }),
  });
  const declined = await declinedRes.json();
  assert.deepEqual([declinedRes.status, declined.status, declined.ended?.state, declined.walletRelease],
    [200, 'cancelled', 'ended', { state: 'free', purchaseId: stranded.operationId }]);
  assert.equal((await stranded.plan())?.stage, 'denied-unsigned');
  // Next purchase can now plan its Agreement (would fail wallet-fenced if the wallet were still held).
  const next = await strandedAgreement(w, buyer, { read: null });
  assert.equal((await next.plan())?.stage, 'handoff-issued');
});

test('database triggers alone refuse delivery insert and issued->claimed update for a withdrawn purchase, while allowing other updates', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'withdraw-triggers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const db = openDatabase(path);
  t.after(() => { if (db.isOpen) db.close(); });
  const now = () => Date.now();
  const at = new Date(now()).toISOString();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-1', 'iss', 'sub', ?)").run(at);
  for (const id of ['pur-1', 'pur-2', 'pur-3']) {
    db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, created_at, updated_at, expires_at, handoff_expires_at, job_id)
      VALUES (?, 'acct-1', 'purchase', ?, 'req', 'agreement_pending', 'sub', '{}', 'th', '{}', ?, ?, ?, ?, ?, ?)`).run(id, id, `tok-${id}`, at, at, at, at, `job-${id}`);
  }
  const insertRow = (delId, opId, state = 'issued') => db.prepare(`INSERT INTO agreement_create_deliveries
    (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
    VALUES (?, ?, 'acct-1', '0x1', 'th', 'k', X'7B7D', 'rh', '100', ?, ?)`).run(delId, opId, state, at);

  // Trigger 1: INSERT refused when withdrawn_at is set.
  db.prepare("UPDATE operations SET withdrawn_at = ? WHERE id = 'pur-1'").run(at);
  assert.throws(() => insertRow('del-1', 'pur-1'), /dacs_approval_withdrawn/);
  assert.equal(count(db, 'agreement_create_deliveries', "operation_id='pur-1'"), 0);

  // Trigger 2: UPDATE issued -> claimed refused when withdrawn_at is set, while other updates stay allowed.
  insertRow('del-2', 'pur-2', 'issued');
  db.prepare("UPDATE operations SET withdrawn_at = ? WHERE id = 'pur-2'").run(at);
  assert.throws(() => db.prepare("UPDATE agreement_create_deliveries SET state = 'claimed', claimed_at = ? WHERE operation_id = 'pur-2'").run(at), /dacs_approval_withdrawn/);
  assert.equal(db.prepare("SELECT state FROM agreement_create_deliveries WHERE operation_id = 'pur-2'").get().state, 'issued');
  // An update that does not move issued -> claimed stays allowed.
  assert.equal(db.prepare("UPDATE agreement_create_deliveries SET start_record_id = 'st-1' WHERE operation_id = 'pur-2'").run().changes, 1);

  // An update on an already-claimed row after withdrawal stays allowed.
  insertRow('del-3', 'pur-3', 'issued');
  assert.equal(db.prepare("UPDATE agreement_create_deliveries SET state = 'claimed', claimed_at = ? WHERE operation_id = 'pur-3'").run(at).changes, 1);
  db.prepare("UPDATE operations SET withdrawn_at = ? WHERE id = 'pur-3'").run(at);
  assert.equal(db.prepare("UPDATE agreement_create_deliveries SET claim_expires_at = '999' WHERE operation_id = 'pur-3'").run().changes, 1);

  // An existing database file missing either new trigger is refused at startup.
  for (const trigger of ['withdrawn_before_delivery', 'withdrawn_before_claim']) {
    const copyPath = join(dir, `missing-${trigger}.sqlite`);
    const copy = openDatabase(copyPath);
    copy.exec(`DROP TRIGGER ${trigger}`);
    copy.close();
    assert.throws(() => openDatabase(copyPath), err => err.code === 'purchase_state_schema_mismatch' && err.message.includes(`${trigger} is missing`));
  }
});
