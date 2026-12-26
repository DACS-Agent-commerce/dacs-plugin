// A retired or pending-retirement Agreement CREATE delivery takes no further signed relay write or grant,
// while retire() itself refuses when a result event is saved or the signed relay lane is signed or unreadable,
// except for a lane where only the bind was admitted and no lease can follow, keeps readback open, and leaves
// the wallet held across restarts.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import * as clientNamespace from '@kynesyslabs/dacs-client';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';

const { CREATE_JOURNAL_HEADER, createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { endAgreement, releaseUnsentAgreement } = await import('../src/sdk/unsent-agreement.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../src/wallet/signed-relay-admission.mjs');
const { createLeaseReturn } = await import('../src/wallet/lease-return.mjs');
const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { openStopGuard } = await import('./helpers/create-evidence-world.mjs');
const { finish, issuedCreate, lane, readCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { spentProof } = await import('./helpers/spent-proof.mjs');
const { raceWorker } = await import('./helpers/two-conn-race.mjs');

const count = (db, table, where = '1') => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n;
const deliveryRow = (db, operationId = 'purchase') => db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id = ?').get(operationId);
const laneOf = (db, operationId = 'purchase') => {
  const row = deliveryRow(db, operationId);
  const req = JSON.parse(Buffer.from(row.request_bytes).toString('utf8'));
  return walletLane({ network: req.network, chainIdentity: req.transaction.content.chainIdentity, address: row.wallet });
};
const snapshot = (db, deliveryId) => ({
  row: { ...db.prepare('SELECT * FROM agreement_create_deliveries WHERE delivery_id = ?').get(deliveryId) },
  events: db.prepare('SELECT seq, kind, body, created_at FROM agreement_create_events WHERE delivery_id = ? ORDER BY seq').all(deliveryId).map(r => ({ ...r })),
});

// The purchase as the evidence routes read it, its terms naming the saved job id under which the recorder keeps its reports.
const evidencePurchase = w => (id, token) => {
  const operation = w.purchases.portalOperation(id, token), { job_id: jobId } = w.db.prepare('SELECT job_id FROM operations WHERE id = ?').get(id);
  return { ...operation, kind: 'purchase', terms: { ...operation.terms, protocol: { ...operation.terms.protocol, jobId } } };
};

async function mountEvidence(t, s, { delivery = s.w.delivery, readRequestProof = null,
  recorder = createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal: s.w.journal }) } = {}) {
  const { w } = s;
  const server = http.createServer(express().use(createAgreementCreateEvidenceRouter({
    delivery, journal: w.journal, accounts: w.accounts, now: s.clock.now, readRequestProof, recorder,
    readPurchase: evidencePurchase(w), stopGuard: openStopGuard(),
  })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return async (action, payload, journalCap) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/purchase/agreement-create/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json', [CREATE_JOURNAL_HEADER]: journalCap }, body: canonicalize(payload),
    });
    return { status: res.status, body: await res.json() };
  };
}

async function claimedFlow(s) {
  const { w } = s, { start, content } = await issuedCreate(s);
  const claimed = w.delivery.claim({
    operationId: 'purchase', start, consume() {},
    mintRelay: () => {
      const relay = w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES, expiresAt: start.expiresAt });
      w.admission.grantCreate({ operationId: 'purchase', relay, issuer: 'claim' });
      return relay;
    },
  });
  return {
    deliveryId: claimed.delivery.id, journalCapability: claimed.journalCapability,
    relay: claimed.relayAccess, steps: lane(s, claimed.relayAccess), content, tx: s.signTx(content),
  };
}

test('Condition A: refused retire() changes nothing; result event, signed lane, and unreadable lane refuse; signed record still finishes once; an unsigned lane is retired', async (t) => {
  // A purchase saves a result only after its signature lease. Without the lease the saved record contradicts itself.
  for (const [name, lease, laneState] of [['after its lease', true, 'signed'], ['without a lease', false, 'unknown']]) await t.test(`retire() refuses when an event of kind result is saved ${name}, changing nothing`, async (t) => {
    const s = await signedWorld(t), f = await claimedFlow(s);
    if (lease) f.leaseId = await f.steps.lease();
    s.w.delivery.appendEvent({ deliveryId: f.deliveryId, kind: 'result', body: { state: 'submitted', hash: f.tx.hash } });
    assert.equal(createSignedLaneReader({ db: s.w.db })({ operationId: 'purchase', kind: 'create' }), laneState);
    // The event refuses by itself too, for a delivery whose lane reader answers unsigned.
    const unsigned = createAgreementCreateDelivery({ db: s.w.db, starts: s.w.starts, now: s.clock.now, signedLane: () => 'unsigned', gates: s.w.gates });
    const before = snapshot(s.w.db, f.deliveryId);
    for (const [delivery, code] of [[s.w.delivery, 'signed_relay_recovery_unavailable'], [unsigned, 'readback_only']]) {
      assert.throws(() => delivery.retire({ operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: spentProof(s.w.db) }), { code });
      assert.throws(() => delivery.retire({ operationId: 'purchase', hash: f.tx.hash, history: signedHistory, lane: laneOf(s.w.db), proof: null }), { code });
    }
    assert.deepEqual(snapshot(s.w.db, f.deliveryId), before);
  });

  await t.test('retire() refuses signed_relay_recovery_unavailable when signedLane is signed, changes nothing, and the signed record finishes once', async (t) => {
    const s = await signedWorld(t), f = await claimedFlow(s);
    f.leaseId = await f.steps.lease();
    const before = snapshot(s.w.db, f.deliveryId);
    const evPost = await mountEvidence(t, s, { readRequestProof: async () => spentProof(s.w.db) });
    // Direct retire() and route retire both refuse without changing events or row.
    assert.throws(() => s.w.delivery.retire({ operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: spentProof(s.w.db) }),
      { code: 'signed_relay_recovery_unavailable' });
    assert.throws(() => s.w.delivery.retire({ operationId: 'purchase', hash: f.tx.hash, history: signedHistory, lane: laneOf(s.w.db), proof: null }),
      { code: 'signed_relay_recovery_unavailable' });
    const viaRoute = await evPost('retire', { token: 'purchase', hash: null, history: [] }, f.journalCapability);
    assert.deepEqual([viaRoute.status, viaRoute.body.error], [409, 'signed_relay_recovery_unavailable']);
    assert.deepEqual(snapshot(s.w.db, f.deliveryId), before);
    // That same record still confirms, broadcasts and reads back with one send.
    await finish(f);
    await readCreate(s, f);
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length, s.node.applied.has(f.tx.hash)], [1, 1, true]);
  });

  await t.test('retire() refuses signed_relay_recovery_unavailable when signedLane throws or is unreadable, changing nothing', async (t) => {
    const s = await signedWorld(t), f = await claimedFlow(s);
    const before = snapshot(s.w.db, f.deliveryId);
    for (const badLane of [() => { throw new Error('TEST lane unreadable'); }, () => 'unexpected']) {
      const brokenDelivery = createAgreementCreateDelivery({
        db: s.w.db, starts: s.w.starts, now: s.clock.now, signedLane: badLane,
        gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false },
      });
      assert.throws(() => brokenDelivery.retire({ operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: spentProof(s.w.db) }),
        { code: 'signed_relay_recovery_unavailable' });
      assert.deepEqual(snapshot(s.w.db, f.deliveryId), before);
    }
  });

  await t.test('on an unsigned lane, retire() saves pending-retirement and then retired', async (t) => {
    const s = await signedWorld(t), f = await claimedFlow(s);
    assert.deepEqual(s.w.delivery.retire({ operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: null }),
      { state: 'pending-retirement' });
    assert.deepEqual(s.w.delivery.retire({ operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: spentProof(s.w.db) }),
      { state: 'retired' });
    assert.equal(f.deliveryId, deliveryRow(s.w.db).delivery_id);
  });
});

// A claimed purchase whose lane admitted only the bind, then withdrawn, closed or left open.
const STARTED = [{ seq: 1, kind: 'signing-started', passId: 'TEST-pass' }];
const over = { withdrawn: db => db.prepare("UPDATE operations SET withdrawn_at = '2026-01-01T00:00:00.000Z' WHERE id = 'purchase'").run(), closed: db => db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = 'purchase'").run(), open: () => {} };
async function boundFlow(t, state, lease = false) {
  const s = await signedWorld(t), f = await claimedFlow(s);
  if (lease) f.leaseId = await f.steps.lease(); else assert.equal((await f.steps.bind()).status, 200);
  over[state](s.w.db);
  assert.equal(s.w.delivery.onlyBound('purchase'), !lease);
  return { s, f };
}
const unread = () => { throw new Error('TEST the node read fails'); };
const otherNumber = () => ({ nonce: { planned: 2, transaction: { hash: 'b1'.repeat(32), blockNumber: 11 } }, absence: { storageAddress: 'stor-' + 'a'.repeat(40), blockNumber: 12 } });
const retireRoute = async (t, { s, f }, { hash = null, history = [], read = () => spentProof(s.w.db), ...more } = {}) => (await mountEvidence(t, s, {
  readRequestProof: async () => read(), ...more,
}))('retire', { token: 'purchase', hash, history }, f.journalCapability);

test('a lane where only the bind was admitted is retired once its purchase is withdrawn or closed and its request is proven spent, and its record then says retired', async (t) => {
  for (const state of ['withdrawn', 'closed']) for (const [name, history] of [['an empty history', []], ['a history of one started signing', STARTED]]) await t.test(`${state}, ${name}`, async (t) => {
    const w = await boundFlow(t, state), { s, f } = w;
    assert.deepEqual(await retireRoute(t, w, { history }), { status: 200, body: { retirement: { state: 'retired' } } });
    const { events } = snapshot(s.w.db, f.deliveryId);
    assert.deepEqual(events.map(event => [event.kind, JSON.parse(event.body).state]), [['retirement', 'pending'], ['retirement', 'retired']]);
    assert.deepEqual(JSON.parse(events[1].body), { state: 'retired', hash: null, proofs: { lane: { browserStages: 0 }, ...spentProof(s.w.db) } });
    // The relay still takes no step of it, a repeat reads nothing more, and the record that frees a wallet says retired.
    for (const step of [() => f.steps.signature({}), () => f.steps.bind(), () => f.steps.confirm(f.tx)]) assert.equal((await step()).status, 403);
    assert.deepEqual((await retireRoute(t, w, { history, read: unread })).body, { retirement: { state: 'retired' } });
    assert.equal(snapshot(s.w.db, f.deliveryId).events.length, 2);
    assert.equal(s.w.delivery.releaseRecord({ accountId: s.w.load().accountId, operationId: 'purchase' }).delivery.state, 'retired');
    assert.equal(s.w.delivery.provenUnfetched('purchase'), true);
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [0, 0]);
  });
});

test('a lane whose lease came back unused is retired like one without a lease, once both times of the return are saved', async (t) => {
  const s = await signedWorld(t), f = await claimedFlow(s), { accountId } = s.w.load(), ask = { accountId, operationId: 'purchase', kind: 'create' };
  const returns = createLeaseReturn({ db: s.w.db, giveBackLease: async () => ({ ended: true }), now: s.clock.now });
  f.leaseId = await f.steps.lease();
  over.withdrawn(s.w.db);
  const stays = async (note, unused = false, given = {}) => {
    const before = snapshot(s.w.db, f.deliveryId);
    assert.deepEqual([s.w.delivery.onlyBound('purchase'), s.w.delivery.neverLeased('purchase')], [unused, unused], note);
    const { status, body } = await retireRoute(t, { s, f }, given);
    assert.deepEqual([status, body.error, snapshot(s.w.db, f.deliveryId)], [409, 'signed_relay_recovery_unavailable', before], note);
    assert.equal(s.w.delivery.provenUnfetched('purchase'), false, note);
  };
  await stays('a lease in the wallet');
  assert.deepEqual(returns.giveBack(ask), { givenBack: true });
  await stays('the first time alone');
  assert.deepEqual(await returns.endLease(ask), { ended: true });
  await stays('no proof that the request is spent', true, { read: () => null });
  await stays('the proof of another account number', true, { read: otherNumber });
  assert.deepEqual((await retireRoute(t, { s, f })).body, { retirement: { state: 'retired' } });
  assert.equal(s.w.delivery.releaseRecord({ accountId, operationId: 'purchase' }).delivery.state, 'retired');
  assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [0, 0]);
});

test('any other signed lane is not retired, and nothing is saved', async (t) => {
  const RECOVERY = 'signed_relay_recovery_unavailable', signed = f => ({ hash: f.tx.hash, history: signedHistory });
  for (const [name, state, lease, given, code] of [
    ['the purchase is open', 'open', false, () => ({}), RECOVERY],
    ['the purchase is open and its signing started', 'open', false, () => ({ history: STARTED }), RECOVERY],
    ['a lease was given before the withdrawal', 'withdrawn', true, () => ({}), RECOVERY],
    ['a lease was given before the purchase closed', 'closed', true, () => ({ history: STARTED }), RECOVERY],
    ['the proof names another account number', 'withdrawn', false, () => ({ read: otherNumber }), RECOVERY],
    ['the proof names another account number and signing started', 'closed', false, () => ({ read: otherNumber, history: STARTED }), RECOVERY],
    ['the chain cannot be read', 'withdrawn', false, () => ({ read: unread }), RECOVERY],
    ['the wallet names a signed transaction', 'withdrawn', false, signed, RECOVERY],
    ['a wallet result is stored', 'withdrawn', false, () => ({ recorder: { resultHistory: async () => [{}] } }), 'readback_only'],
  ]) await t.test(name, async (t) => {
    const w = await boundFlow(t, state, lease), { s, f } = w, before = snapshot(s.w.db, f.deliveryId);
    const answer = await retireRoute(t, w, given(f));
    assert.deepEqual([answer.status, answer.body.error], [409, code]);
    assert.deepEqual(snapshot(s.w.db, f.deliveryId), before);
  });
  await t.test('a signed history comes without its hash', async (t) => {
    const { s, f } = await boundFlow(t, 'withdrawn'), before = snapshot(s.w.db, f.deliveryId);
    assert.throws(() => s.w.delivery.retire({ operationId: 'purchase', hash: null, history: signedHistory, lane: laneOf(s.w.db), proof: spentProof(s.w.db) }), { code: RECOVERY });
    assert.deepEqual(snapshot(s.w.db, f.deliveryId), before);
  });
  await t.test('the lane cannot be read', async (t) => {
    const { s, f } = await boundFlow(t, 'withdrawn'), before = snapshot(s.w.db, f.deliveryId);
    const unreadable = createAgreementCreateDelivery({ db: s.w.db, starts: s.w.starts, now: s.clock.now, signedLane: () => { throw new Error('TEST lane unreadable'); }, gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false } });
    assert.throws(() => unreadable.retire({ operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: spentProof(s.w.db) }), { code: RECOVERY });
    assert.deepEqual(snapshot(s.w.db, f.deliveryId), before);
  });
  await t.test('a lease is saved on another connection while the retirement waits for the write lock', async (t) => {
    const { s, f } = await boundFlow(t, 'withdrawn'), before = snapshot(s.w.db, f.deliveryId);
    const race = raceWorker(t, { databasePath: s.w.db.location(), action: 'retire-wait', nowMs: s.clock.now(),
      retireArgs: { operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: spentProof(s.w.db) } });
    await race.ready;
    s.w.db.exec('BEGIN IMMEDIATE');
    s.w.db.prepare("UPDATE signed_relay_grants SET lease_hash = ? WHERE kind = 'create'").run('a'.repeat(64));
    race.holdWhileItWaits();
    s.w.db.exec('COMMIT');
    const { ok, code, waited } = await race.result;
    assert.deepEqual([ok, code, waited], [false, RECOVERY, true]);
    assert.deepEqual(snapshot(s.w.db, f.deliveryId), before);
  });
});

test('a delivery is made only with a lane reader', async (t) => {
  const s = await signedWorld(t), gates = { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false };
  const make = (more) => createAgreementCreateDelivery({ db: s.w.db, starts: s.w.starts, now: s.clock.now, gates, ...more });
  for (const more of [{}, { signedLane: undefined }, { signedLane: null }, { signedLane: 'unsigned' }, { signedLane: {} }]) {
    assert.throws(() => make(more), { name: 'TypeError', message: 'signed_lane_reader_missing' });
  }
  assert.equal(typeof make({ signedLane: () => 'unsigned' }).retire, 'function');
});

test('Condition B: two-connection races between relay admission and retire() execute check and write in one transaction in both orders', async (t) => {
  await t.test('Order 1: relay admission holds write lock while retire() starts on a second connection: admission wins, retire() refuses', async (t) => {
    const s = await signedWorld(t), f = await claimedFlow(s);
    const race = raceWorker(t, {
      databasePath: s.w.db.location(), action: 'retire-wait', nowMs: s.clock.now(),
      retireArgs: { operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: spentProof(s.w.db) },
    });
    await race.ready;
    let held = false;
    const heldAdmission = createSignedRelayAdmission({
      db: s.w.db, relayAccess: s.w.relayAccess, accounts: s.w.accounts, delivery: s.w.delivery,
      signedLane: ({ operationId, kind }) => (s.w.db.prepare("SELECT 1 FROM signed_relay_grants WHERE operation_id=? AND kind=? AND lane_stage='signed'").get(operationId, kind) ? 'signed' : 'unsigned'),
      registeredNativeTransport: s.w.nativeTransport, journalOf: () => s.w.journal,
      currentBinding: () => ({ current: true, binding: s.w.binding }), stopped: () => false,
      clientNamespace, feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS,
      now: () => {
        // reserve() holds BEGIN IMMEDIATE here until retire() has begun on the second connection and met the write lock.
        if (s.w.db.isTransaction && !held) {
          held = true;
          race.holdWhileItWaits();
        }
        return s.clock.now();
      },
    });
    const access = s.w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase: 'bind' });
    const bindBody = { phase: 'bind', address: s.wallet.address };
    const admitted = heldAdmission.admitBinding({ access, rawBody: Buffer.from(canonicalize(bindBody)), body: bindBody, headers: s.header() });
    assert.equal(admitted.phase, 'bind');
    assert.equal(held, true);
    const workerResult = await race.result;
    assert.equal(workerResult.ok, false);
    assert.equal(workerResult.code, 'signed_relay_recovery_unavailable');
    assert.equal(workerResult.waited, true, 'retire() waited for the admission');
    assert.equal(s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, 'signed');
    assert.equal(count(s.w.db, 'agreement_create_events', "kind='retirement'"), 0);
  });

  await t.test('Order 2: retire() holds write lock on a second connection while relay admission starts: retire() wins, admission refuses and saves nothing as signed', async (t) => {
    const s = await signedWorld(t), f = await claimedFlow(s);
    const race = raceWorker(t, {
      databasePath: s.w.db.location(), action: 'retire-hold', nowMs: s.clock.now(),
      retireArgs: { operationId: 'purchase', hash: null, history: [], lane: laneOf(s.w.db), proof: spentProof(s.w.db) },
    });
    // Wait until retire() is inside its BEGIN IMMEDIATE transaction (uncommitted under WAL).
    await race.lockTaken();
    const access = s.w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase: 'bind' });
    const bindBody = { phase: 'bind', address: s.wallet.address };
    // Pre-transaction live() sees the pre-commit WAL snapshot; reserve()'s in-transaction live() blocks on the write lock and refuses.
    assert.throws(() => s.w.admission.admitBinding({ access, rawBody: Buffer.from(canonicalize(bindBody)), body: bindBody, headers: s.header() }),
      RelayAccessError);
    assert.deepEqual(await race.result, { ok: true, result: { state: 'retired' } });
    assert.equal(s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, 'unsigned');
    assert.equal(count(s.w.db, 'signed_relay_auth'), 0);
  });
});

test('Conditions C & D: after pending and after retired, no relay write or grant is allowed, readback stays open, and only a retired request asks the client for the wallet, before and after reopen', async (t) => {
  for (const targetState of ['pending', 'retired']) {
    await t.test(`state ${targetState}`, async (t) => {
      const s = await signedWorld(t), f = await claimedFlow(s);
      const lane = laneOf(s.w.db);
      // Pre-seed a journal record before retirement to verify evidence route readback stays open.
      const savedJournal = { stage: 'sr2-readback-pending', hash: f.tx.hash, lane, nonce: 1 };
      await s.w.journal.put('sr2/wallet/' + lane, savedJournal);
      const retiredAnswer = s.w.delivery.retire({
        operationId: 'purchase', hash: null, history: [], lane,
        proof: targetState === 'retired' ? spentProof(s.w.db) : null,
      });
      const expectedViewState = targetState === 'retired' ? 'retired' : 'pending-retirement';
      assert.deepEqual(retiredAnswer, { state: expectedViewState });
      // No purchase saves a payment before its Agreement is recorded. This signed payment row is added only for its own checks below.
      const payHash = 'c'.repeat(64);
      const seedPayment = () => s.w.db.prepare(`INSERT INTO signed_relay_grants
        (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at, confirmed_hash)
        VALUES ('pay-cap', 'purchase', ?, ?, 'pay', ?, 'handoff', ?, 'signed', 'bind', ?, ?)`).run(
        s.w.load().accountId, s.wallet.address, payHash, s.clock.now() + 600000, s.clock.now(), payHash);

      const verifyAll = async (world, withPayment = false) => {
        const { w } = world, accountId = w.load().accountId;
        // C: effectAuthority refuses; no relay bind, signature, confirm, broadcast, broadcastTx, recordLease, or new grant.
        assert.deepEqual(w.delivery.effectAuthority('purchase'), { ok: false, reason: 'evidence_conflict' });
        const steps = laneOf(w.db) && (await import('./helpers/signed-relay-world.mjs')).lane(world, f.relay);
        assert.equal((await steps.bind()).status, 403);
        assert.equal((await steps.signature({ bindingId: 'b' })).status, 403);
        assert.equal((await steps.confirm(f.tx)).status, 403);
        assert.equal((await steps.claim('a'.repeat(32), f.tx.hash)).status, 403);
        assert.equal((await steps.broadcast({ result: 200, response: { data: { valid: true, message: 'accepted', gas_operation: null, transaction: f.tx } } })).status, 403);
        const sigAccess = w.relayAccess.admit({ presented: f.relay.capability, wallet: world.wallet.address, phase: 'signature' });
        assert.throws(() => w.admission.recordLease({ access: sigAccess, leaseId: 'b'.repeat(32) }), RelayAccessError);
        const extraRelay = w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
        assert.throws(() => w.admission.grantCreate({ operationId: 'purchase', relay: extraRelay, issuer: 'claim' }), RelayAccessError);
        assert.equal(count(w.db, 'signed_relay_grants', "kind='create'"), 1);
        assert.equal(w.db.prepare("SELECT lane_stage FROM signed_relay_grants WHERE kind='create'").get().lane_stage, 'unsigned');
        assert.deepEqual([world.node.confirms.length, world.node.broadcasts.length], [0, 0]);

        // C: readback stays allowed.
        const view = w.delivery.forOperation('purchase');
        assert.equal(view?.state, 'claimed');
        assert.equal(view?.retirement, expectedViewState);
        const rec = w.delivery.releaseRecord({ accountId, operationId: 'purchase' });
        const isRetired = targetState === 'retired';
        assert.equal(w.delivery.admitJournal({ operationId: 'purchase', presented: f.journalCapability }).state, 'claimed');
        assert.equal(await w.delivery.hasReadbackHash({ operationId: 'purchase', wallet: world.wallet.address, hash: f.tx.hash }), false);
        assert.equal(Array.isArray(w.ops.history('purchase')), true);
        const evPost = await mountEvidence(t, world);
        const got = await evPost('journal', { token: 'purchase', op: 'get', lane }, f.journalCapability);
        assert.deepEqual(got, { status: 200, body: { record: savedJournal } });

        // D: a pending one keeps the wallet held (releaseRecord claimed, provenUnfetched false, endAgreement already-started,
        // releaseUnsentAgreement locked). A retired one is over, and the client is asked once.
        assert.equal(w.delivery.provenUnfetched('purchase'), isRetired);
        const ended = endAgreement({ db: w.db, ops: w.ops, delivery: w.delivery, signedLane: createSignedLaneReader({ db: w.db }), accountId, operationId: 'purchase', why: 'agreement', now: world.clock.now });
        // Set up an ended anchor intent so releaseUnsentAgreement walks this purchase; a pending one stays locked without calling act().
        const fakeOps = {
          listPurchasesOfWallet: () => [{ id: 'purchase', kind: 'purchase', status: 'cancelled', expiresAt: new Date(world.clock.now() - 1000).toISOString(),
            terms: { buyer: { wallet: world.wallet.address } }, state: { protocol: {} } }],
          history: () => [{ seq: 1, at: new Date(world.clock.now()).toISOString(), type: 'protocol_wallet_anchor_intent', data: {} }],
        };
        let actCalls = 0;
        const releaseNow = () => releaseUnsentAgreement({
          act: async () => { actCalls += 1; return { retired: true }; },
          end: () => ({ state: 'ended' }), delivery: w.delivery, signedLane: createSignedLaneReader({ db: w.db }), ops: fakeOps,
          accountId, wallet: world.wallet.address, now: world.clock.now, pathHeld: () => false,
        });
        if (withPayment) {
          // The saved payment hash is read back, and a record that cannot be told ends nothing and frees nothing.
          assert.equal(await w.delivery.hasReadbackHash({ operationId: 'purchase', wallet: world.wallet.address, hash: payHash }), true);
          assert.equal(createSignedLaneReader({ db: w.db })({ operationId: 'purchase', kind: 'pay' }), 'unknown');
          assert.deepEqual(rec, isRetired ? { operationId: 'purchase', complete: false, delivery: null }
            : { operationId: 'purchase', complete: true, delivery: { state: 'claimed', requestHash: deliveryRow(w.db).request_hash } });
          assert.equal(ended.state, 'record-unreadable');
          assert.deepEqual(await releaseNow(), { state: 'record-unreadable', purchaseId: 'purchase' });
          assert.equal(actCalls, 0);
          return;
        }
        assert.equal(await w.delivery.hasReadbackHash({ operationId: 'purchase', wallet: world.wallet.address, hash: payHash }), false);
        assert.equal(rec.complete, true);
        assert.equal(rec.delivery?.state, isRetired ? 'retired' : 'claimed');
        assert.equal(ended.state, isRetired ? 'ended' : 'already-started');
        assert.deepEqual(await releaseNow(), { state: isRetired ? 'free' : 'may-have-been-sent', purchaseId: 'purchase' });
        assert.equal(actCalls, isRetired ? 1 : 0);
      };

      await verifyAll(s);
      await s.restart();
      await verifyAll(s);
      seedPayment();
      await verifyAll(s, true);
      await s.restart();
      await verifyAll(s, true);
    });
  }
});

test('a leased lane takes no signature, lease, confirmation, claim or broadcast while a retirement event is saved, and takes each one without it', async (t) => {
  const s = await signedWorld(t), f = await claimedFlow(s), { w } = s;
  const event = { deliveryId: f.deliveryId, kind: 'retirement', body: { state: 'pending', hash: null, lane: laneOf(w.db), nonce: 1, historyDigest: '0'.repeat(64) } };
  const grant = () => ({ ...w.db.prepare("SELECT * FROM signed_relay_grants WHERE kind='create'").get() });
  const saved = () => [grant(), count(w.db, 'signed_relay_auth'), s.node.confirms.length, s.node.broadcasts.length];
  async function refusedOnlyByTheEvent(name, step) {
    w.delivery.appendEvent(event);
    const before = saved();
    assert.equal((await step()).status, 403, `${name} with the event`);
    assert.deepEqual(saved(), before, `${name} changes nothing`);
    assert.equal(w.db.prepare("DELETE FROM agreement_create_events WHERE kind='retirement'").run().changes, 1);
    const done = await step();
    assert.equal(done.status, 200, `${name} without the event`);
    return done.body;
  }
  const { binding } = (await f.steps.bind()).body;
  const { leaseId } = await refusedOnlyByTheEvent('signature', () => f.steps.signature(binding));
  // The route saved the lease with that answer. Take it off the row, so that recordLease() itself is what saves it.
  const { lease_hash: leaseHash } = grant();
  w.db.prepare("UPDATE signed_relay_grants SET lease_hash=NULL WHERE kind='create'").run();
  const access = w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase: 'signature' });
  await refusedOnlyByTheEvent('recordLease', async () => {
    try { w.admission.recordLease({ access, leaseId }); return { status: 200 }; } catch (error) { assert.ok(error instanceof RelayAccessError, error); return { status: 403 }; }
  });
  assert.equal(grant().lease_hash, leaseHash);
  const confirmation = await refusedOnlyByTheEvent('confirmation', () => f.steps.confirm(f.tx));
  await refusedOnlyByTheEvent('claim', () => f.steps.claim(leaseId, f.tx.hash));
  await refusedOnlyByTheEvent('broadcast', () => f.steps.broadcast(confirmation));
  assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [1, 1]);
});

test('final send check (currentAuthorization) refuses if a retirement event is present', async (t) => {
  const s = await signedWorld(t), f = await claimedFlow(s);
  f.leaseId = await f.steps.lease();
  const confirmed = await f.steps.confirm(f.tx);
  assert.equal(confirmed.status, 200);
  // Obtain a final send check closure before appending a retirement event directly, then verify the check refuses once retired.
  const broadcastBody = { method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed.body }] };
  const claimed = await f.steps.claim(f.leaseId, f.tx.hash);
  assert.equal(claimed.status, 200);
  const access = s.w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase: 'rpc' });
  const admitted = s.w.admission.admitExecute({ access, rawBody: Buffer.from(JSON.stringify(broadcastBody)), body: broadcastBody, headers: s.header() });
  const check = s.w.admission.currentAuthorization({ access, requestHash: admitted.requestHash, nativeTransport: s.w.nativeTransport });
  assert.equal(check(), true);
  // Once a retirement event is recorded, the final send check refuses inside its transaction.
  s.w.delivery.appendEvent({ deliveryId: f.deliveryId, kind: 'retirement', body: { state: 'pending', hash: null, lane: laneOf(s.w.db), nonce: 1, historyDigest: '0'.repeat(64) } });
  assert.throws(() => check(), RelayAccessError);
});
