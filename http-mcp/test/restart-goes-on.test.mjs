// Tests for paid purchases continuing by readback after a restart or a stop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './helpers/lift-purchase-hold.mjs';

const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { contentHash } = await import('@kynesyslabs/dacs');
const { createRecoveryRows, recoverAtStartup } = await import('../src/sdk/purchase-recovery.mjs');
const { createRestartCheck, startRestartReadback } = await import('../src/sdk/restart-readback.mjs');
const { includedAnswers, paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');
const { storeRequest, fetchRequest } = await import('./helpers/stranded-agreement.mjs');
const { postJson, recoveryRow } = await import('./helpers/switch-on-world.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');

const { chainIdentity: CHAIN, network: NETWORK } = TP1_APPROVED_IDENTITY_RECORD;

function insertDeliveryRow(db, { operationId, accountId, wallet, termsHash, deliveryId, startId }) {
  const request = { network: NETWORK, transaction: { content: { chainIdentity: CHAIN } } };
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO agreement_create_deliveries
    (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, start_record_id, created_at)
    VALUES (?, ?, ?, ?, ?, 'Agreement', ?, ?, '1', 'claimed', ?, ?)`)
    .run(deliveryId, operationId, accountId, wallet, termsHash, Buffer.from(JSON.stringify(request)), 'a'.repeat(64), startId, at);
}

test('one failed journal lane read at startup logs the lane unreadable and still settles and delivers the paid purchase without a second restart', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { db, services } = p.w.h.app;
  const op = services.ops.get(p.accountId, p.operationId);
  const rec = recoveryRow(p.w.h, p.operationId);
  insertDeliveryRow(db, {
    operationId: p.operationId,
    accountId: p.accountId,
    wallet: p.wallet,
    termsHash: op.termsHash,
    deliveryId: rec.delivery_id,
    startId: rec.start_id,
  });

  const logs = [];
  const logger = {
    info: (event, fields) => logs.push({ level: 'info', event, ...fields }),
    warn: (event, fields) => logs.push({ level: 'warn', event, ...fields }),
  };
  const held = new Map();
  const realJournal = services.clientJournal;
  let failedOnce = false;
  const flakyJournal = {
    ...realJournal,
    get(key) {
      if (!failedOnce && key.startsWith('sr2/wallet/')) {
        failedOnce = true;
        throw Object.assign(new Error('transient journal read error'), { code: 'journal-busy' });
      }
      return realJournal.get(key);
    },
  };

  const counts = await recoverAtStartup({
    descriptor: services.switchOn,
    journal: flakyJournal,
    db,
    held,
    logger,
    now: Date.now,
  });
  assert.equal(failedOnce, true);
  assert.deepEqual(counts, { recovered: 1, refused: 0, missingRow: 0 });
  assert.equal(held.get(p.operationId), 'recovery_readback_only');
  assert.equal(recoveryRow(p.w.h, p.operationId).state, 'recovered');
  const logged = logs.find((entry) => entry.event === 'purchase_recovery_readback' && entry.operationId === p.operationId);
  assert.ok(logged, 'recovery readback log emitted');
  assert.equal(logged.outcome.laneStage, 'unreadable');
  assert.equal(logged.outcome.finished, null);
  assert.deepEqual(logs.filter(({ level }) => level === 'warn'), [{ level: 'warn', event: 'purchase_recovery_lane_unreadable', operationId: p.operationId, code: 'journal-busy' }]);
  assert.ok(!JSON.stringify(logs).includes('transient journal read error'), 'the log names the code and never the text');

  // Without a second restart, the paid purchase settles and delivers once.
  const deliveries = [];
  const check = createRestartCheck({
    parts: services.switchOn.restartParts,
    db,
    ops: services.ops,
    coordinates: services.coordinates,
    journal: realJournal,
    held,
    deliver: async ({ operationId }) => { deliveries.push(operationId); },
    now: Date.now,
    paused: () => false,
    stopped: () => false,
  });
  t.after(() => check.close());
  const [due] = check.due();
  assert.equal(due?.operationId, p.operationId);
  assert.equal(await check.check(due, new AbortController().signal), 'verified');
  await check.drain();
  assert.deepEqual([(await p.state()).status, held.has(p.operationId), deliveries], ['settled_verified', false, [p.operationId]]);
  assert.equal(createRecoveryRows({ db }).get(p.operationId).state, 'active');
  assert.deepEqual(p.node.sent, []);
});

test('a changed node address on the same chain settles and delivers a paid purchase once while keeping signing, handoff and cancel closed', async (t) => {
  const settings = { intentApproval: 'on', portalAutoAdvance: 'off' };
  const p = await paidPurchase(t, { settings });
  const { db } = p.w.h.app;
  // Move the purchase to a different startup binding while keeping its own saved terms and chain.
  const rec = recoveryRow(p.w.h, p.operationId), names = Object.keys(rec);
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(p.operationId);
  db.prepare(`INSERT INTO purchase_session_recovery (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...Object.values({ ...rec, startup_binding_digest: '0'.repeat(64) }));

  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.length > 0);
  assert.deepEqual([(await p.state()).status, (await p.state()).verified, p.deliveries], ['settled_verified', true, [p.operationId]]);
  assert.equal(recoveryRow(p.w.h, p.operationId).state, 'active', 'recovery row stays unchanged');
  const status = await p.services().purchases.status(p.accountId, p.operationId);
  assert.equal(status.recoveryHeld, true);
  const chat = (await toolRaw(p.w.h, p.buyer.user, 'get_purchase_status', { operationId: p.operationId })).structuredContent.next;
  assert.match(chat, /only read back, because the server's node or its settings were changed\. Do not pay again\./);
  await assert.rejects(p.services().purchases.cancel({ accountId: p.accountId, operationId: p.operationId }), { code: 'recovery_held', details: { cause: 'recovery_binding_changed' } });
  await assert.rejects(p.services().purchases.prepareHandoff({ accountId: p.accountId, operationId: p.operationId, address: p.wallet }), { code: 'recovery_held', details: { cause: 'recovery_binding_changed' } });
  assert.deepEqual([p.node.sent, p.w.captured.walletRequests], [[], []]);
});

test('a changed node binding stays held when saved terms name another chain or when the current source cannot prove its chain', async (t) => {
  // Case 1: terms name another chain identity.
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { db, services } = p.w.h.app;
  const rec = recoveryRow(p.w.h, p.operationId), names = Object.keys(rec);
  const op = services.ops.get(p.accountId, p.operationId);
  const otherTerms = { ...op.terms, domain: { ...op.terms.domain, chainIdentity: 'f'.repeat(64) } };
  db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(otherTerms), contentHash(otherTerms), p.operationId);
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(p.operationId);
  db.prepare(`INSERT INTO purchase_session_recovery (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...Object.values({ ...rec, startup_binding_digest: '0'.repeat(64) }));
  const heldOther = new Map([[p.operationId, 'recovery_binding_changed']]);
  const checkOther = createRestartCheck({
    parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: heldOther, deliver: async () => { assert.fail('must not deliver'); },
    now: Date.now, paused: () => false, stopped: () => false,
  });
  t.after(() => checkOther.close());
  assert.deepEqual(checkOther.due(), []);
  assert.equal(checkOther.isHeld(p.operationId), false);
  assert.equal((await p.state()).status, 'broadcast_reported');

  // Case 2: same chain, but source cannot prove its chain.
  const sameTerms = { ...op.terms, domain: { ...op.terms.domain, chainIdentity: CHAIN } };
  db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(sameTerms), contentHash(sameTerms), p.operationId);
  const baseParts = services.switchOn.restartParts;
  const heldUnproven = new Map([[p.operationId, 'recovery_binding_changed']]);
  const checkUnproven = createRestartCheck({
    parts: {
      ...baseParts,
      openSource: async () => {
        const opened = await baseParts.openSource();
        return { ...opened, observeBinding: async () => { throw new Error('unproven'); } };
      },
    },
    db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal,
    held: heldUnproven, deliver: async () => { assert.fail('must not deliver'); },
    now: Date.now, paused: () => false, stopped: () => false,
  });
  t.after(() => checkUnproven.close());
  const [due] = checkUnproven.due();
  assert.equal(due?.operationId, p.operationId);
  assert.equal(await checkUnproven.check(due, new AbortController().signal), 'chain_unproven');
  assert.equal((await p.state()).status, 'broadcast_reported');
  assert.equal(heldUnproven.get(p.operationId), 'recovery_binding_changed');
});

test('a start under the stop file runs the readback check once the stop file is removed without another restart, keeping the buyer pause', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const kill = join(p.w.h.config.dataDir, 'KILL');
  const paused = () => p.w.h.app.db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ?').get(p.operationId) !== undefined;
  writeFileSync(kill, '');
  assert.equal(await p.restart(), 'readback_only');
  assert.deepEqual([(await p.state()).status, (await p.state()).verified, paused()], ['broadcast_reported', false, true]);

  unlinkSync(kill);
  await until(() => p.outcomes().at(-1) === 'verified');
  assert.deepEqual([(await p.state()).status, (await p.state()).verified, paused()], ['settled_verified', true, true]);
  assert.equal(p.deliveries.length, 0, 'buyer pause stays until explicit resume');
  const token = p.services().ops.handoffTokenFor(p.operationId);
  assert.equal((await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token, resume: true })).status, 200);
  assert.deepEqual([p.deliveries, paused()], [[p.operationId], false]);
  assert.deepEqual(p.node.sent, []);
});

test('when the stop file returns during a check nothing further is saved, and repeated stop toggles run at most one check at a time', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { db, services } = p.w.h.app;
  const { restartParts } = services.switchOn;
  let stopNow = false;
  const verifyDealOver = (stores) => {
    const verify = restartParts.verifyDealOver(stores);
    return async (req) => {
      const result = await verify(req);
      stopNow = true;
      return result;
    };
  };
  const holds = new Map([[p.operationId, 'recovery_readback_only']]);
  const check = createRestartCheck({
    parts: { ...restartParts, verifyDealOver }, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: holds, deliver: async () => { assert.fail('must not deliver'); },
    now: Date.now, paused: () => false, stopped: () => stopNow,
  });
  t.after(() => check.close());
  assert.equal(await check.check(check.due()[0], new AbortController().signal), 'readback_only');
  assert.deepEqual([(await p.state()).status, holds.get(p.operationId)], ['broadcast_reported', 'recovery_readback_only']);

  // Stop comes and goes twice in startRestartReadback: never more than one check at a time.
  let running = 0, maxRunning = 0, attempts = 0, closed = 0, stoppedFlag = true, resolved = false;
  const seq = [true, false, true, false];
  let idx = 0;
  const stop = startRestartReadback({
    due: () => (resolved ? [] : [{ operationId: 'pur_toggle' }]),
    async check() {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      attempts += 1;
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      running -= 1;
      if (attempts === 1) return 'readback_only';
      if (attempts === 2) { stoppedFlag = true; return 'readback_only'; }
      resolved = true;
      return 'verified';
    },
    close: async () => { closed += 1; },
    drain: async () => {},
    logger: { info() {}, warn() {} },
    now: Date.now,
    stopped: () => stoppedFlag,
    bounds: { purchases: 20, pauseMs: 10, totalMs: 60_000 },
    pause: async (ms) => {
      await new Promise((resolve) => { setTimeout(resolve, ms); });
      if (idx < seq.length) stoppedFlag = seq[idx++];
      else stoppedFlag = false;
    },
  });
  await until(() => closed === 1);
  await stop();
  assert.equal(maxRunning, 1);
  assert.equal(resolved, true);
  assert.equal(closed, 1);
});

test('release re-reads stop_suspensions read-only inside its transaction so a pause saved after paused() stops delivery', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { db, services } = p.w.h.app;
  const holds = new Map([[p.operationId, 'recovery_readback_only']]);
  const deliveries = [];
  const paused = (id) => {
    db.prepare("INSERT OR REPLACE INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'other-server')")
      .run(id, new Date().toISOString());
    return false;
  };
  const check = createRestartCheck({
    parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: holds, deliver: async ({ operationId }) => { deliveries.push(operationId); },
    now: Date.now, paused, stopped: () => false,
  });
  t.after(() => check.close());
  assert.equal(await check.check(check.due()[0], new AbortController().signal), 'verified');
  await check.drain();
  const started = services.ops.history(p.operationId).filter(({ type }) => type === 'restart_delivery_started').length;
  assert.deepEqual([deliveries, started, holds.has(p.operationId)], [[], 0, false]);
});

/** Links the wallet of `p` to its account again, as a new link of the same wallet does. */
function relink(p, challengeId) {
  p.w.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(p.wallet);
  p.services().accounts.linkWallet({ accountId: p.accountId, address: p.wallet, challengeId });
}
const pausesSaved = (p) => p.w.h.app.db.prepare('SELECT operation_id FROM stop_suspensions').all().map((row) => row.operation_id);

test('a plain check saves a proven payment when its wallet is linked again while the node answers', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  let links = 0;
  await p.w.restart();
  p.node.during = () => { if (links++ === 0) relink(p, 'new-link-plain'); };
  await until(() => p.outcomes().length > 0);
  assert.ok(links > 0);
  assert.deepEqual([p.outcomes(), (await p.state()).status, (await p.state()).verified], [['verified'], 'settled_verified', true]);
  assert.deepEqual([(await p.services().purchases.status(p.accountId, p.operationId)).recoveryHeld, p.deliveries, p.node.sent], [false, [], []], 'the hold ends, and the new link refuses the delivery step');
});

test('a resume that joins a running check ends no pause once the wallet is linked again, while the check saves the payment', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } }), gate = Promise.withResolvers();
  t.after(gate.resolve);
  p.w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(p.operationId, new Date().toISOString());
  await p.w.restart();
  let asked = 0;
  p.node.during = () => { asked += 1; return gate.promise; };
  await until(() => asked > 0);
  const click = () => postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token: p.services().ops.handoffTokenFor(p.operationId), resume: true });
  assert.equal((await click()).body.poll.pending, true);
  relink(p, 'new-link-joined');
  gate.resolve();
  await until(() => p.outcomes().length > 0);
  const { status, body } = await click();
  assert.deepEqual([status, body.verification?.outcome], [200, 'link_changed']);
  assert.deepEqual([p.outcomes(), (await p.state()).status, pausesSaved(p), p.deliveries], [['verified'], 'settled_verified', [p.operationId], []]);
});

test('a resume check that sees a new wallet link after the node answers saves nothing and keeps the pause', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { db } = p.w.h.app;
  db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')")
    .run(p.operationId, new Date().toISOString());
  // Finish the automatic read while the payment is pending. Only the resume click sees the included payment.
  p.node.status = { state: 'pending' };
  p.node.tx.status = 'pending';
  assert.equal(await p.restart(), 'awaiting_inclusion');
  Object.assign(p.node, includedAnswers(p.signed));
  let relinked = false;
  p.node.during = () => {
    if (!relinked) {
      relinked = true;
      p.w.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(p.wallet);
      p.w.h.app.services.accounts.linkWallet({ accountId: p.accountId, address: p.wallet, challengeId: 'new-link-mid-read' });
    }
  };
  const token = p.services().ops.handoffTokenFor(p.operationId);
  const res = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token, resume: true });
  assert.equal(relinked, true);
  assert.equal(res.body.verification?.outcome, 'link_changed');
  assert.deepEqual([(await p.state()).status, (await p.state()).verified, p.deliveries], ['broadcast_reported', false, []]);
  assert.ok(p.w.h.app.db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ?').get(p.operationId), 'pause stays saved');
  assert.equal((await p.services().purchases.status(p.accountId, p.operationId)).recoveryHeld, true);
  assert.deepEqual(p.node.sent, []);
});

// The reported transfer has an approval, a handout event and the admissions of its payment grant.
function saveReportedHandout({ w, operationId, accountId, wallet, signed }) {
  const { db, services: { ops, coordinates } } = w.h.app;
  const { termsHash } = ops.get(accountId, operationId);
  const { nonceFence, expectedNonce, payloadHash } = coordinates.get(operationId);
  const at = Date.now(), iso = new Date(at).toISOString(), grant = 'ab'.repeat(32);
  db.prepare("INSERT INTO challenges VALUES ('approval','nonce','approve',null,'{}','approval',?,?,null,null)").run(iso, iso);
  db.prepare("INSERT INTO approvals VALUES ('approved',?,'approval',?,?,'fixture',?)").run(operationId, wallet, termsHash, iso);
  ops.record(operationId, 'payment_handoff', { nonceFence, expectedNonce, payloadHash });
  db.prepare(`INSERT INTO signed_relay_grants
    (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at, lease_hash)
    VALUES (?,?,?,?,'pay',?,'handoff',?,'signed','bind',?,?)`).run(grant, operationId, accountId, wallet, payloadHash, at + 60_000, at, signed.hash);
  const admit = db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)');
  admit.run('bc'.repeat(32), grant, payloadHash, 'bind', at);
  admit.run('cd'.repeat(32), grant, payloadHash, 'signature', at);
}

test('restart hold and paused cancel texts report only what the saved records prove, and ended or completed purchases are untouched', async (t) => {
  const { createRecoveryGate } = await import('../src/sdk/purchase-recovery.mjs');
  const { createRestartCancel } = await import('../src/sdk/restart-readback.mjs');
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { db, services } = p.w.h.app;
  const readers = { readRestartProof: services.switchOn.readRestartProof };
  assert.deepEqual(readers.readRestartProof(p.operationId), { requestFetched: null, paymentHandedOut: null });
  saveReportedHandout(p);
  assert.equal(services.switchOn.signedLane({ operationId: p.operationId, kind: 'pay' }), 'signed');
  assert.deepEqual(readers.readRestartProof(p.operationId), { requestFetched: null, paymentHandedOut: true });

  const heldMap = new Map([[p.operationId, 'recovery_readback_only']]);
  const gate = createRecoveryGate({ descriptor: { ...services.switchOn, ...readers }, held: heldMap, provenUnfetched: () => false });
  let thrown;
  try { gate({ operationId: p.operationId, accountId: p.accountId, wallet: p.wallet, effect: 'protocolRecheck' }); } catch (err) { thrown = err; }
  assert.equal(thrown?.code, 'recovery_held');
  assert.match(thrown.message, /It is not known whether a wallet fetched the Agreement request\. The payment was handed out\./);
  assert.doesNotMatch(thrown.message, /nothing was sent/i);

  // Unknown request state (walletAnchorClaimed without delivery row).
  const op = services.ops.get(p.accountId, p.operationId);
  const claimedState = { ...op.state, protocol: { ...op.state.protocol, walletAnchorClaimed: true } };
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(claimedState), p.operationId);
  assert.deepEqual(readers.readRestartProof(p.operationId), { requestFetched: null, paymentHandedOut: true });

  // Paused cancel on a prepared purchase with a claimed delivery says the wallet fetched the request.
  const buyer = await p.w.linkBuyer();
  const { prepared } = await p.w.openSession(buyer, { idempotencyKey: 'p9-paused-cancel' });
  const rec = recoveryRow(p.w.h, prepared.id);
  db.exec('SAVEPOINT incomplete_delivery');
  insertDeliveryRow(db, {
    operationId: prepared.id, accountId: buyer.accountId, wallet: buyer.wallet,
    termsHash: prepared.termsHash, deliveryId: rec.delivery_id, startId: rec.start_id,
  });
  assert.equal(readers.readRestartProof(prepared.id).requestFetched, null);
  db.exec('ROLLBACK TO incomplete_delivery; RELEASE incomplete_delivery');
  const order = { operationId: prepared.id, jobId: prepared.terms.protocol.jobId };
  db.prepare("UPDATE operations SET state=json_set(state,'$.protocol.stage','agreement-signing') WHERE id=?").run(prepared.id);
  assert.equal((await storeRequest(p.w, buyer, order)).error.code, 'outcome_unknown');
  assert.equal(fetchRequest(p.w, buyer, order).delivery.state, 'claimed');
  db.prepare(`INSERT INTO signed_relay_grants
    (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
    SELECT ?, operation_id, account_id, wallet, 'create', request_hash, 'claim', ? FROM agreement_create_deliveries WHERE operation_id=?`)
    .run('de'.repeat(32), Date.now() + 60_000, prepared.id);
  assert.equal(readers.readRestartProof(prepared.id).requestFetched, true);
  db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(prepared.id, new Date().toISOString());
  await p.w.restart();
  const cancel = createRestartCancel({
    db: p.w.h.app.db, ops: p.services().ops, accounts: p.services().accounts, held: new Map([[prepared.id, 'recovery_readback_only']]),
    starts: null, journalOf: () => p.services().clientJournal, currentBindingDigest: p.services().switchOn.currentBindingDigest,
    readRestartProof: p.services().switchOn.readRestartProof, stopped: () => false, now: Date.now,
  });
  await assert.rejects(cancel({ accountId: buyer.accountId, operationId: prepared.id, wallet: buyer.wallet }), (err) => {
    assert.equal(err.code, 'writes_suspended');
    assert.match(err.message, /A wallet fetched the Agreement request\. No payment was handed out\./);
    assert.doesNotMatch(err.message, /nothing was sent/i);
    return true;
  });

  // Ended and completed purchases are untouched by restart check and recovery.
  const endedBuyer = await p.w.linkBuyer();
  const ended = await p.w.openSession(endedBuyer, { idempotencyKey: 'p9-ended' });
  p.services().ops.transition(ended.prepared.id, 'agreement_pending', 'cancelled', { data: { reason: 'buyer declined' } });
  const doneBuyer = await p.w.linkBuyer();
  const done = await p.w.openSession(doneBuyer, { idempotencyKey: 'p9-completed' });
  const doneState = { ...done.prepared.state, protocol: { ...done.prepared.state.protocol, stage: 'completed', bundle: { buyerCopyReadBack: true } } };
  p.w.h.app.db.prepare("UPDATE operations SET status = 'settled_verified', state = ? WHERE id = ?").run(JSON.stringify(doneState), done.prepared.id);
  await p.w.restart();
  assert.equal(p.w.h.app.db.prepare('SELECT status FROM operations WHERE id = ?').get(ended.prepared.id).status, 'cancelled');
  assert.equal(p.w.h.app.db.prepare('SELECT status FROM operations WHERE id = ?').get(done.prepared.id).status, 'settled_verified');
  assert.equal(recoveryRow(p.w.h, ended.prepared.id).state, 'recovered');
  assert.equal(recoveryRow(p.w.h, done.prepared.id).state, 'terminal');
});
