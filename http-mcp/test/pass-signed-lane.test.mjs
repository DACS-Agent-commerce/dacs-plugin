import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { openDatabase } from '../src/store/database.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createAgreementCreateDelivery, CREATE_PASS_LIMIT } from '../src/portal/agreement-create-delivery.mjs';
import { createStartIntents } from '../src/portal/start-intent.mjs';
import { createSignedLaneReader, hasPayGrant } from '../src/wallet/signed-relay-admission.mjs';
import { relayRecord } from '../src/wallet/relay-record.mjs';
import { createRecoveryReaders } from '../src/sdk/purchase-recovery.mjs';
import { endAgreement, releaseUnsentAgreement, shownPurchase } from '../src/sdk/unsent-agreement.mjs';
import { createApprovalWithdrawal } from '../src/sdk/approval-withdrawal.mjs';
import { recordCreateSigning } from './fixtures/purchase-record.mjs';
import { deliveryWorld, serveDelivery, signedClaim, signedHistory, SIGNED_HASH, HOUR } from './helpers/create-delivery-world.mjs';
import { testCreateAdmission } from './helpers/create-grant.mjs';

const OTHER_HASH = 'f'.repeat(64);
const ACCOUNT_ID = 'acct-relay';
const OPERATION_ID = 'purchase';

function makeWorld(t, options = {}) {
  const world = deliveryWorld(options);
  const created = testCreateAdmission({ ...world, now: world.clock.now });
  world.signedAdmission = created.admission;
  world.mintRelay = created.mintRelay;
  t.after(() => world.close());
  return world;
}

async function claimed(t, options = {}) {
  const w = makeWorld(t, options);
  await w.send();
  const post = await serveDelivery(t, w);
  const answer = await post('claim', await signedClaim(post, w));
  assert.equal(answer.status, 200);
  return { w, post, answer: answer.body, deliveryId: answer.body.delivery.id };
}

function passBody(w, hash = SIGNED_HASH, history = signedHistory) {
  const start = { ...w.start(), recovery: true };
  const get = w.starts.get;
  w.starts.get = id => (id === start.id ? start : get(id));
  w.starts.current = () => start;
  return { token: OPERATION_ID, start: start.id, hash, history };
}

function insertEvent(w, deliveryId, seq, kind, body) {
  w.db.prepare('INSERT INTO agreement_create_events (delivery_id, seq, kind, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(deliveryId, seq, kind, canonicalize(body), new Date(w.clock.now()).toISOString());
}

test('matching hashed passes on an unleased CREATE grant report passSigned up to the limit of eight, and a ninth pass is refused', async t => {
  const { w, post, answer, deliveryId } = await claimed(t);
  const options = { journal: answer.journalCapability };

  const first = await post('pass', passBody(w, SIGNED_HASH), options);
  assert.equal(first.status, 200);
  const afterFirst = relayRecord(w.db, OPERATION_ID, 'create', { at: w.clock.now() });
  assert.equal(afterFirst.lane, 'signed');
  assert.equal(afterFirst.passSigned, true);
  assert.equal(w.delivery.events(deliveryId).at(-1).body.hash, SIGNED_HASH);
  assert.equal(afterFirst.grant.lane_stage, 'unsigned');
  assert.equal(afterFirst.grant.lease_hash, null);

  const second = await post('pass', passBody(w, SIGNED_HASH), options);
  assert.equal(second.status, 200);
  assert.equal(second.body.pass.seq, first.body.pass.seq + 1);

  for (let i = 2; i < CREATE_PASS_LIMIT; i++) {
    const next = await post('pass', passBody(w, SIGNED_HASH), options);
    assert.equal(next.status, 200, `pass ${i + 1}`);
  }
  const ninth = await post('pass', passBody(w, SIGNED_HASH), options);
  assert.equal(ninth.status, 409);
  assert.equal(ninth.body.error, 'pass_limit');
  assert.equal(w.delivery.events(deliveryId).filter(event => event.kind === 'pass').length, CREATE_PASS_LIMIT);
});

test('a pass with another hash, a bound or leased grant, a browser-stage event, or a broken row is refused without appending', async t => {
  const signAt = lease => w => {
    recordCreateSigning(w.db, OPERATION_ID, lease);
    const at = w.clock.now();
    w.db.prepare('UPDATE signed_relay_grants SET signed_at = ? WHERE operation_id = ?').run(at, OPERATION_ID);
    w.db.prepare('UPDATE signed_relay_auth SET admitted_at = ?').run(at);
  };
  {
    const { w, post, answer, deliveryId } = await claimed(t);
    const options = { journal: answer.journalCapability };
    assert.equal((await post('pass', passBody(w, SIGNED_HASH), options)).status, 200);
    const before = w.delivery.events(deliveryId);
    const refused = await post('pass', passBody(w, OTHER_HASH), options);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'history_invalid');
    assert.deepEqual(w.delivery.events(deliveryId), before);
  }

  for (const [label, corrupt] of [
    ['two passes with different hashes', (w, id) => insertEvent(w, id, 2, 'pass', { startRecordId: 's', expiresAt: 1, hash: OTHER_HASH })],
    ['hashless pass mixed with hashed pass', (w, id) => insertEvent(w, id, 2, 'pass', { startRecordId: 's', expiresAt: 1, hash: null })],
    ['malformed pass hash', (w, id) => insertEvent(w, id, 2, 'pass', { startRecordId: 's', expiresAt: 1, hash: 'not-a-hash' })],
    ['browser-stage alongside hashed pass', (w, id) => insertEvent(w, id, 2, 'browser-stage', { stage: 'broadcast-started', hash: SIGNED_HASH })],
    ['retirement alongside hashed pass', (w, id) => insertEvent(w, id, 2, 'retirement', { state: 'pending', hash: null })],
    ['broken delivery request bytes', w => w.db.prepare("UPDATE agreement_create_deliveries SET request_bytes = X'7b7d'").run()],
    ['bound grant without a lease alongside hashed pass', signAt(null)],
    ['leased grant alongside hashed pass', signAt()],
  ]) {
    const { w, post, answer, deliveryId } = await claimed(t);
    const options = { journal: answer.journalCapability };
    assert.equal((await post('pass', passBody(w, SIGNED_HASH), options)).status, 200, label);
    corrupt(w, deliveryId);
    const record = relayRecord(w.db, OPERATION_ID, 'create', { at: w.clock.now() });
    if (label === 'leased grant alongside hashed pass') {
      assert.equal(record.lane, 'signed', label);
      assert.equal(record.passSigned, undefined, label);
    } else {
      assert.equal(record.lane, 'unknown', label);
    }
    const before = w.delivery.events(deliveryId);
    const refused = await post('pass', passBody(w, SIGNED_HASH), options);
    assert.equal(refused.status, 409, label);
    assert.equal(refused.body.error, 'signed_relay_recovery_unavailable', label);
    assert.equal(w.delivery.events(deliveryId).length, before.length, label);
  }
});

test('a hashed pass on an unleased CREATE grant keeps the purchase locked across cancel, expiry, withdrawal, retire, claim, and restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pass-signed-restart-'));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'app.db');
  const w = makeWorld(t, { path: dbPath });
  await w.send({ ...w.request, transaction: { content: { chainIdentity: 'c'.repeat(64), nonce: 7, to: 'stor-' + 'a'.repeat(40) } } });
  const post = await serveDelivery(t, w);
  const answer = await post('claim', await signedClaim(post, w));
  assert.equal(answer.status, 200);
  const pass = await post('pass', passBody(w, SIGNED_HASH), { journal: answer.body.journalCapability });
  assert.equal(pass.status, 200);
  w.db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, 1, ?, ?, ?)')
    .run(OPERATION_ID, new Date(w.clock.now()).toISOString(), 'protocol_wallet_anchor_intent', canonicalize({ logicalAddress: 'agreement', agreementHash: 'agreement-hash' }));

  const signedLane = createSignedLaneReader({ db: w.db, now: w.clock.now });
  assert.equal(signedLane({ operationId: OPERATION_ID, kind: 'create' }), 'signed');
  assert.deepEqual(w.delivery.signedCreate(OPERATION_ID), { provenSigned: false, mayBeSigned: true });
  assert.equal(w.delivery.onlyBound(OPERATION_ID), false);
  assert.equal(w.delivery.neverLeased(OPERATION_ID), false);
  assert.equal(w.delivery.unsignedRequest(OPERATION_ID), null);
  assert.deepEqual(w.delivery.releaseRecord({ accountId: ACCOUNT_ID, operationId: OPERATION_ID }), {
    operationId: OPERATION_ID,
    complete: true,
    delivery: { state: 'claimed', requestHash: answer.body.delivery.requestHash },
  });
  assert.throws(() => w.delivery.retire({
    operationId: OPERATION_ID,
    hash: null,
    history: [],
    lane: 'lane',
    proof: null,
  }), { code: 'signed_relay_recovery_unavailable' });

  // A signed-relay bind using the claimed grant is refused because signedLane reports 'signed' while lane_stage is 'unsigned'.
  const bindBody = { address: w.wallet.address, phase: 'bind' };
  assert.throws(() => w.signedAdmission.admitBinding({
    access: { capabilityHash: w.db.prepare('SELECT capability_hash FROM signed_relay_grants WHERE operation_id = ?').get(OPERATION_ID).capability_hash,
      operationId: OPERATION_ID, recheck: () => true },
    rawBody: Buffer.from(canonicalize(bindBody)),
    body: bindBody,
    headers: {},
  }), { code: 'relay_access_denied' });

  // Approval withdrawal still refuses effect authority and never treats the pass as relay-proven.
  const withdraw = createApprovalWithdrawal({ db: w.db, now: w.clock.now });
  withdraw(OPERATION_ID, ACCOUNT_ID);
  assert.deepEqual(w.delivery.effectAuthority(OPERATION_ID), { ok: false, reason: 'approval_withdrawn' });

  // Advance past expiry: shownPurchase, endAgreement, and releaseUnsentAgreement all hold the wallet.
  w.clock.at += 3 * HOUR;
  const shown = shownPurchase({ ops: w.ops, delivery: w.delivery, signedLane, accountId: ACCOUNT_ID, operationId: OPERATION_ID, status: 'agreement_pending', now: w.clock.now });
  assert.deepEqual(shown, { status: 'agreement_pending', outcomeUnknown: true, request: 'fetched', timeOver: true });

  const ended = endAgreement({ db: w.db, ops: w.ops, delivery: w.delivery, signedLane, accountId: ACCOUNT_ID, operationId: OPERATION_ID, why: 'agreement', now: w.clock.now });
  assert.deepEqual(ended, { state: 'already-started', page: 'agreement', provable: false });
  assert.equal(w.load().status, 'agreement_pending');

  const release = await releaseUnsentAgreement({
    act: async () => assert.fail('must not release'),
    end: args => endAgreement({ ...args, db: w.db, ops: w.ops, delivery: w.delivery, signedLane, now: w.clock.now }),
    retireFetched: async () => false,
    delivery: w.delivery,
    signedLane,
    ops: w.ops,
    accountId: ACCOUNT_ID,
    wallet: w.wallet.address,
    now: w.clock.now,
    pathHeld: () => false,
    stopped: () => false,
  });
  assert.deepEqual(release, { state: 'stays-locked', purchaseId: OPERATION_ID });

  // A cancelled purchase in this state still frees nothing.
  w.db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(OPERATION_ID);
  assert.equal(w.delivery.provenUnfetched(OPERATION_ID), false);
  const cancelRelease = await releaseUnsentAgreement({
    act: async () => assert.fail('must not release'),
    end: () => assert.fail('already cancelled'),
    retireFetched: async () => false,
    delivery: w.delivery,
    signedLane,
    ops: w.ops,
    accountId: ACCOUNT_ID,
    wallet: w.wallet.address,
    now: w.clock.now,
    pathHeld: () => false,
    stopped: () => false,
  });
  assert.deepEqual(cancelRelease, { state: 'stays-locked', purchaseId: OPERATION_ID });

  // Simulate a restart by closing and reopening the database file.
  const nowAt = w.clock.now;
  w.close();
  const db2 = openDatabase(dbPath);
  t.after(() => db2.close());
  const ops2 = createOperationStore({ db: db2, handoffSecret: 'TEST-only-delivery'.repeat(2), now: nowAt });
  const signedLane2 = createSignedLaneReader({ db: db2, now: nowAt });
  const delivery2 = createAgreementCreateDelivery({
    db: db2,
    starts: createStartIntents({ purchases: { status: () => ({ operation: ops2.get(ACCOUNT_ID, OPERATION_ID), history: [] }) }, accounts: { walletOwner: () => ACCOUNT_ID }, now: nowAt }),
    gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false },
    signedLane: signedLane2,
    now: nowAt,
  });
  const restarted = relayRecord(db2, OPERATION_ID, 'create', { at: nowAt() });
  assert.equal(restarted.lane, 'signed');
  assert.equal(restarted.passSigned, true);
  assert.equal(delivery2.events(answer.body.delivery.id).at(-1).body.hash, SIGNED_HASH);
  assert.equal(delivery2.provenUnfetched(OPERATION_ID), false);
  assert.equal(delivery2.onlyBound(OPERATION_ID), false);
  assert.equal(delivery2.neverLeased(OPERATION_ID), false);
  assert.equal(delivery2.unsignedRequest(OPERATION_ID), null);
  const readers = createRecoveryReaders({
    db: db2,
    accounts: { walletOwner: () => ACCOUNT_ID },
    releaseRecord: delivery2.releaseRecord,
    signedLane: signedLane2,
    hasPayGrant,
  });
  assert.deepEqual(readers.readRestartProof(OPERATION_ID), { requestFetched: true, paymentHandedOut: false });
});
